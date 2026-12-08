import type { ModelDescriptor } from '@arbitergate/contracts';
import { InMemoryBudgetStore, InMemoryResponseCache } from '@arbitergate/core';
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
    inputPer1MUsd: 100, // Deliberately high unit price in test for deterministic $0.001+ cost accounting
    outputPer1MUsd: 100,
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

function stubAdapter(
  provider: 'ollama' | 'deepseek',
  onComplete?: (requestId?: string) => string
): ProviderAdapter {
  let seq = 0;
  return {
    provider,
    name: `${provider}-stub`,
    execution: provider === 'ollama' ? 'local' : 'cloud',
    async complete(_req, opts) {
      seq++;
      const content = onComplete ? onComplete(opts?.requestId) : `ok-${seq}`;
      return {
        id: `cmpl_crud_${seq}`,
        object: 'chat.completion',
        created: 1_700_000_000,
        model: opts?.responseModelId ?? provider,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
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

describe('Phase 7 Control Plane RBAC, Atomic CRUD & Multi-Tenant Concurrency Isolation', () => {
  it('blocks project keys from global policy/circuit mutations (403 admin_required) and allows admin keys with 409 conflict rollback', async () => {
    const catalog = new ModelCatalog();
    catalog.register(LOCAL_MODEL, stubAdapter('ollama'));
    catalog.register(CLOUD_MODEL, stubAdapter('deepseek'));

    const app = await buildGatewayApp({
      catalog,
      apiKeys: [
        { id: 'k_proj', projectId: 'proj_a', secret: 'ag_project_secret', role: 'project' },
        { id: 'k_admin', projectId: 'default', secret: 'ag_admin_secret', role: 'admin' },
      ],
      logLevel: 'silent',
    });

    // 1. Standard project key MUST get 403 admin_required on global policy & circuit mutations
    const deniedPost = await app.inject({
      method: 'POST',
      url: '/v1/policies',
      headers: { authorization: 'Bearer ag_project_secret' },
      payload: {
        id: 'unauthorized-policy',
        tier: 'default_strategy',
        enabled: true,
        priority: 10,
        when: {},
        strategy: 'lowest-cost',
      },
    });
    expect(deniedPost.statusCode).toBe(403);
    expect((deniedPost.json() as { error: { code: string } }).error.code).toBe('admin_required');

    const deniedDelete = await app.inject({
      method: 'DELETE',
      url: '/v1/policies/restricted-local-only',
      headers: { authorization: 'Bearer ag_project_secret' },
    });
    expect(deniedDelete.statusCode).toBe(403);

    const deniedCircuit = await app.inject({
      method: 'POST',
      url: '/v1/circuits/action',
      headers: { authorization: 'Bearer ag_project_secret' },
      payload: { action: 'open', target: 'ollama/qwen2.5:7b' },
    });
    expect(deniedCircuit.statusCode).toBe(403);

    // 2. Admin key upserts valid policy
    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/policies',
      headers: { authorization: 'Bearer ag_admin_secret' },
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
    expect(
      (createRes.json() as { data: Array<{ id: string }> }).data.some(
        (p) => p.id === 'confidential-local-only'
      )
    ).toBe(true);

    // 3. Conflicting policy -> 409 policy_conflict without corrupting active policies
    const conflictRes = await app.inject({
      method: 'POST',
      url: '/v1/policies',
      headers: { authorization: 'Bearer ag_admin_secret' },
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

    const listRes = await app.inject({
      method: 'GET',
      url: '/v1/policies',
      headers: { authorization: 'Bearer ag_admin_secret' },
    });
    const activeIds = (listRes.json() as { data: Array<{ id: string }> }).data.map((p) => p.id);
    expect(activeIds).toContain('restricted-local-only');
    expect(activeIds).toContain('confidential-local-only');
    expect(activeIds).not.toContain('bad-restricted-cloud');

    // 4. Delete custom policy & 404 on unknown
    const delRes = await app.inject({
      method: 'DELETE',
      url: '/v1/policies/confidential-local-only',
      headers: { authorization: 'Bearer ag_admin_secret' },
    });
    expect(delRes.statusCode).toBe(200);
    const notFound = await app.inject({
      method: 'DELETE',
      url: '/v1/policies/does-not-exist',
      headers: { authorization: 'Bearer ag_admin_secret' },
    });
    expect(notFound.statusCode).toBe(404);

    await app.close();
  });

  it('enforces tenant isolation on budgets, circuit controls, semantic cache, and overview under 30 concurrent multi-tenant requests', async () => {
    const catalog = new ModelCatalog();
    catalog.register(
      LOCAL_MODEL,
      stubAdapter('ollama', (reqId) => `reply-for-${reqId ?? 'unknown'}`)
    );
    catalog.register(CLOUD_MODEL, stubAdapter('deepseek'));

    const budgetStore = new InMemoryBudgetStore([
      { projectId: 'proj_a', limitUsd: 10 },
      { projectId: 'proj_b', limitUsd: 10 },
      { projectId: 'proj_c', limitUsd: 10 },
    ]);
    const cache = new InMemoryResponseCache({ mode: 'semantic', similarityThreshold: 0.9 });

    const app = await buildGatewayApp({
      catalog,
      apiKeys: [
        { id: 'ka', projectId: 'proj_a', secret: 'ag_secret_a', role: 'project' },
        { id: 'kb', projectId: 'proj_b', secret: 'ag_secret_b', role: 'project' },
        { id: 'kc', projectId: 'proj_c', secret: 'ag_secret_c', role: 'project' },
        { id: 'kadm', projectId: 'default', secret: 'ag_admin_secret', role: 'admin' },
      ],
      budgetStore,
      responseCache: cache,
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

    // 2. Own project PUT budget -> 200
    const ownPut = await app.inject({
      method: 'PUT',
      url: '/v1/projects/proj_a/budget',
      headers: { authorization: 'Bearer ag_secret_a' },
      payload: { limitUsd: 12.5 },
    });
    expect(ownPut.statusCode).toBe(200);
    expect((ownPut.json() as { limitUsd: number }).limitUsd).toBe(12.5);

    // 3. Fire 30 concurrent requests across 3 tenants with the EXACT SAME prompt!
    // Each tenant MUST get only its own cached reply (zero cross-tenant cache bleed!)
    const tenants = [
      { id: 'proj_a', secret: 'ag_secret_a' },
      { id: 'proj_b', secret: 'ag_secret_b' },
      { id: 'proj_c', secret: 'ag_secret_c' },
    ];
    const sharedPrompt = 'What is our enterprise SLA response time for P1 incidents?';

    // Prime 1st request per tenant sequentially, then fire 27 concurrent requests across all 3 tenants
    for (const t of tenants) {
      const prime = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: {
          authorization: `Bearer ${t.secret}`,
          'x-request-id': `${t.id}_prime`,
        },
        payload: {
          model: LOCAL_MODEL.id,
          messages: [{ role: 'user', content: sharedPrompt }],
          temperature: 0,
        },
      });
      expect(prime.statusCode).toBe(200);
      expect(prime.headers['x-arbiter-cache']).toBe('MISS');
    }

    const concurrent = await Promise.all(
      Array.from({ length: 27 }, (_, idx) => {
        const tenant = tenants[idx % 3]!;
        return app
          .inject({
            method: 'POST',
            url: '/v1/chat/completions',
            headers: {
              authorization: `Bearer ${tenant.secret}`,
              'x-request-id': `${tenant.id}_req_${idx}`,
            },
            payload: {
              model: LOCAL_MODEL.id,
              messages: [{ role: 'user', content: sharedPrompt }],
              temperature: 0,
            },
          })
          .then((res) => ({ tenant: tenant.id, res }));
      })
    );

    for (const { tenant, res } of concurrent) {
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-arbiter-cache']).toBe('HIT');
      const body = res.json() as { choices: Array<{ message: { content: string } }> };
      // Proves tenant A ONLY ever receives tenant A's cached reply (never B or C)!
      expect(body.choices[0]?.message.content).toBe(`reply-for-${tenant}_prime`);
    }

    // 4. Overview endpoints strictly isolate recentDecisions per project (10 each, 0 leaked)
    for (const t of tenants) {
      const ov = await app.inject({
        method: 'GET',
        url: '/v1/gateway/overview',
        headers: { authorization: `Bearer ${t.secret}` },
      });
      expect(ov.statusCode).toBe(200);
      const ovBody = ov.json() as {
        projectId: string;
        recentDecisions: Array<{ requestId: string }>;
      };
      expect(ovBody.projectId).toBe(t.id);
      expect(ovBody.recentDecisions).toHaveLength(10);
      expect(ovBody.recentDecisions.every((d) => d.requestId.startsWith(`${t.id}_`))).toBe(true);
    }

    // 5. Admin circuit trip/reset verified
    const tripRes = await app.inject({
      method: 'POST',
      url: '/v1/circuits/action',
      headers: { authorization: 'Bearer ag_admin_secret' },
      payload: { action: 'open', target: LOCAL_MODEL.id },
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
    expect((simDown.json() as { ok: boolean; httpStatus: number }).ok).toBe(false);
    expect((simDown.json() as { httpStatus: number }).httpStatus).toBe(503);

    await app.inject({
      method: 'POST',
      url: '/v1/circuits/action',
      headers: { authorization: 'Bearer ag_admin_secret' },
      payload: { action: 'reset', target: LOCAL_MODEL.id },
    });
    const simUp = await app.inject({
      method: 'POST',
      url: '/v1/routing/simulate',
      headers: { authorization: 'Bearer ag_secret_a' },
      payload: {
        request: { model: 'auto', messages: [{ role: 'user', content: 'Restricted data' }] },
        context: { strategy: 'local-first', sensitivity: 'restricted' },
      },
    });
    expect((simUp.json() as { ok: boolean }).ok).toBe(true);

    await app.close();
  });
});
