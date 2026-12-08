import type { ModelDescriptor } from '@arbitergate/contracts';
import type { ProviderAdapter } from '@arbitergate/providers';
import { describe, expect, it } from 'vitest';
import { buildGatewayApp } from '../app.js';
import { ModelCatalog } from '../services/model-catalog.js';

const LOCAL_MODEL: ModelDescriptor = {
  id: 'ollama/qwen2.5:7b',
  provider: 'ollama',
  providerModelId: 'qwen2.5:7b',
  displayName: 'Qwen Local',
  capabilities: {
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    vision: false,
    reasoning: false,
    contextWindow: 32_768,
    execution: 'local',
  },
  pricing: {
    version: '2026-12',
    effectiveFrom: '2026-12-01T00:00:00.000Z',
    inputPer1MUsd: 0.01,
    outputPer1MUsd: 0.02,
    currency: 'USD',
  },
  enabled: true,
  priority: 40,
  tags: ['local'],
};

const CLOUD_MODEL: ModelDescriptor = {
  id: 'deepseek/deepseek-chat',
  provider: 'deepseek',
  providerModelId: 'deepseek-chat',
  displayName: 'DeepSeek Chat',
  capabilities: {
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    vision: false,
    reasoning: false,
    contextWindow: 128_000,
    execution: 'cloud',
  },
  pricing: {
    version: '2026-12',
    effectiveFrom: '2026-12-01T00:00:00.000Z',
    inputPer1MUsd: 0.27,
    outputPer1MUsd: 1.1,
    currency: 'USD',
  },
  enabled: true,
  priority: 70,
  tags: ['cloud'],
};

function stubAdapter(provider: 'ollama' | 'deepseek'): ProviderAdapter {
  return {
    provider,
    name: `${provider}-stub`,
    execution: provider === 'ollama' ? 'local' : 'cloud',
    async complete(_req, opts) {
      return {
        id: 'cmpl_crud',
        object: 'chat.completion',
        created: 1_700_000_000,
        model: opts?.responseModelId ?? provider,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      };
    },
    async *stream() {
      yield {
        id: 'c1',
        object: 'chat.completion.chunk',
        created: 1_700_000_000,
        model: provider,
        choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
      };
    },
  };
}

describe('Phase 7 Control Plane Live CRUD (Policies, Budgets, Circuit Breakers)', () => {
  it('supports atomic policy upsert, 409 conflict rejection without corrupting live policies, and delete', async () => {
    const catalog = new ModelCatalog();
    catalog.register(LOCAL_MODEL, stubAdapter('ollama'));
    catalog.register(CLOUD_MODEL, stubAdapter('deepseek'));

    const app = await buildGatewayApp({
      catalog,
      apiKeys: [{ id: 'k1', projectId: 'proj_a', secret: 'ag_secret_a' }],
      logLevel: 'silent',
    });

    // 1. Upsert valid hard_constraint for confidential data
    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/policies',
      headers: { authorization: 'Bearer ag_secret_a' },
      payload: {
        id: 'confidential-local-only',
        tier: 'hard_constraint',
        enabled: true,
        priority: 900,
        when: { sensitivity: 'confidential' },
        require: { execution: 'local' },
      },
    });
    expect(createRes.statusCode).toBe(200);
    expect((createRes.json() as { data: Array<{ id: string }> }).data.some((p) => p.id === 'confidential-local-only')).toBe(true);

    // 2. Conflicting policy (requires execution=cloud on restricted, contradicting restricted-local-only) -> 409!
    const conflictRes = await app.inject({
      method: 'POST',
      url: '/v1/policies',
      headers: { authorization: 'Bearer ag_secret_a' },
      payload: {
        id: 'bad-restricted-cloud',
        tier: 'hard_constraint',
        enabled: true,
        priority: 800,
        when: { sensitivity: 'restricted' },
        require: { execution: 'cloud' },
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect((conflictRes.json() as { error: { code: string } }).error.code).toBe('policy_conflict');

    // Existing live policies remain intact!
    const listRes = await app.inject({
      method: 'GET',
      url: '/v1/policies',
      headers: { authorization: 'Bearer ag_secret_a' },
    });
    const activeIds = (listRes.json() as { data: Array<{ id: string }> }).data.map((p) => p.id);
    expect(activeIds).toContain('restricted-local-only');
    expect(activeIds).toContain('confidential-local-only');
    expect(activeIds).not.toContain('bad-restricted-cloud');

    // 3. Delete custom policy
    const delRes = await app.inject({
      method: 'DELETE',
      url: '/v1/policies/confidential-local-only',
      headers: { authorization: 'Bearer ag_secret_a' },
    });
    expect(delRes.statusCode).toBe(200);
    expect((delRes.json() as { data: Array<{ id: string }> }).data.some((p) => p.id === 'confidential-local-only')).toBe(false);

    // 4. Delete unknown policy -> 404
    const notFound = await app.inject({
      method: 'DELETE',
      url: '/v1/policies/does-not-exist',
      headers: { authorization: 'Bearer ag_secret_a' },
    });
    expect(notFound.statusCode).toBe(404);

    await app.close();
  });

  it('enforces tenant isolation on PUT /v1/projects/:projectId/budget and live circuit trip/reset', async () => {
    const catalog = new ModelCatalog();
    catalog.register(LOCAL_MODEL, stubAdapter('ollama'));
    catalog.register(CLOUD_MODEL, stubAdapter('deepseek'));

    const app = await buildGatewayApp({
      catalog,
      apiKeys: [
        { id: 'ka', projectId: 'proj_a', secret: 'ag_secret_a' },
        { id: 'kb', projectId: 'proj_b', secret: 'ag_secret_b' },
      ],
      logLevel: 'silent',
    });

    // 1. Cross-project PUT budget -> 403 Forbidden (T-07)
    const crossPut = await app.inject({
      method: 'PUT',
      url: '/v1/projects/proj_b/budget',
      headers: { authorization: 'Bearer ag_secret_a' },
      payload: { limitUsd: 999 },
    });
    expect(crossPut.statusCode).toBe(403);

    // 2. Own project PUT budget -> 200 and immediately reflected in GET
    const ownPut = await app.inject({
      method: 'PUT',
      url: '/v1/projects/proj_a/budget',
      headers: { authorization: 'Bearer ag_secret_a' },
      payload: { limitUsd: 12.5 },
    });
    expect(ownPut.statusCode).toBe(200);
    expect((ownPut.json() as { limitUsd: number; remainingUsd: number }).limitUsd).toBe(12.5);

    // 3. Trip local model circuit live -> routing simulator immediately sees it OPEN & blocks restricted request!
    const tripRes = await app.inject({
      method: 'POST',
      url: '/v1/circuits/action',
      headers: { authorization: 'Bearer ag_secret_a' },
      payload: { action: 'open', target: 'ollama/qwen2.5:7b' },
    });
    expect(tripRes.statusCode).toBe(200);

    const simDown = await app.inject({
      method: 'POST',
      url: '/v1/routing/simulate',
      headers: { authorization: 'Bearer ag_secret_a' },
      payload: {
        request: { model: 'auto', messages: [{ role: 'user', content: 'Restricted data' }] },
        context: { strategy: 'local-first', sensitivity: 'restricted' },
      },
    });
    expect(simDown.statusCode).toBe(200);
    expect((simDown.json() as { ok: boolean; httpStatus: number }).ok).toBe(false);
    expect((simDown.json() as { ok: boolean; httpStatus: number }).httpStatus).toBe(503);

    // 4. Reset circuit -> routing immediately recovers!
    const resetRes = await app.inject({
      method: 'POST',
      url: '/v1/circuits/action',
      headers: { authorization: 'Bearer ag_secret_a' },
      payload: { action: 'reset', target: 'ollama/qwen2.5:7b' },
    });
    expect(resetRes.statusCode).toBe(200);

    const simRecovered = await app.inject({
      method: 'POST',
      url: '/v1/routing/simulate',
      headers: { authorization: 'Bearer ag_secret_a' },
      payload: {
        request: { model: 'auto', messages: [{ role: 'user', content: 'Restricted data' }] },
        context: { strategy: 'local-first', sensitivity: 'restricted' },
      },
    });
    expect((simRecovered.json() as { ok: boolean; trace: { selected: { modelId: string } } }).ok).toBe(true);
    expect(
      (simRecovered.json() as { trace: { selected: { modelId: string } } }).trace.selected.modelId
    ).toBe('ollama/qwen2.5:7b');

    await app.close();
  });
});
