import type { ChatCompletionRequest, ChatCompletionResponse, ModelDescriptor } from '@arbitergate/contracts';
import {
  InMemoryBudgetStore,
  InMemoryEvaluationProfileStore,
  InMemoryResponseCache,
} from '@arbitergate/core';
import type { ProviderAdapter, ProviderExecutionOptions } from '@arbitergate/providers';
import { describe, expect, it } from 'vitest';
import { buildGatewayApp } from '../app.js';
import { ModelCatalog } from '../services/model-catalog.js';

const LOCAL_MODEL: ModelDescriptor = {
  id: 'ollama/qwen2.5:7b',
  provider: 'ollama',
  providerModelId: 'qwen2.5:7b',
  displayName: 'Qwen 2.5 7B Local',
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

const PREMIUM_MODEL: ModelDescriptor = {
  id: 'anthropic/claude-sonnet-4-5',
  provider: 'anthropic',
  providerModelId: 'claude-sonnet-4-5',
  displayName: 'Claude Sonnet 4.5',
  capabilities: {
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    vision: true,
    reasoning: true,
    contextWindow: 200_000,
    execution: 'cloud',
  },
  pricing: {
    version: '2026-12',
    effectiveFrom: '2026-12-01T00:00:00.000Z',
    inputPer1MUsd: 3.0,
    outputPer1MUsd: 15.0,
    currency: 'USD',
  },
  enabled: true,
  priority: 100,
  tags: ['cloud', 'premium'],
};

function makeFakeAdapter(
  provider: 'ollama' | 'anthropic',
  handler: (req: ChatCompletionRequest, opts?: ProviderExecutionOptions) => Promise<ChatCompletionResponse>
): ProviderAdapter {
  return {
    provider,
    name: `${provider}-mock`,
    execution: provider === 'ollama' ? 'local' : 'cloud',
    complete: handler,
    async *stream() {
      yield {
        id: 'chunk_1',
        object: 'chat.completion.chunk',
        created: 1_700_000_000,
        model: `${provider}/mock`,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      };
    },
  };
}

describe('Phase 5 Gateway Integration: Safe Escalation, Project-Scoped Cache & Control Plane Overview', () => {
  it('escalates invalid JSON from local model to compliant cloud model, and refuses cloud escalation under sensitivity=restricted', async () => {
    let localCalls = 0;
    let cloudCalls = 0;

    const catalog = new ModelCatalog();
    catalog.register(
      LOCAL_MODEL,
      makeFakeAdapter('ollama', async (_req, opts) => {
        localCalls++;
        return {
          id: 'cmpl_local',
          object: 'chat.completion',
          created: 1_700_000_000,
          model: opts?.responseModelId ?? LOCAL_MODEL.id,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'NOT VALID JSON {{' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
        };
      })
    );
    catalog.register(
      PREMIUM_MODEL,
      makeFakeAdapter('anthropic', async (_req, opts) => {
        cloudCalls++;
        return {
          id: 'cmpl_cloud',
          object: 'chat.completion',
          created: 1_700_000_000,
          model: opts?.responseModelId ?? PREMIUM_MODEL.id,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: '{"vendor":"Acme","total":199.5}' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        };
      })
    );

    const budgetStore = new InMemoryBudgetStore();
    budgetStore.configureProject({ projectId: 'proj_esc', limitUsd: 5.0 });

    const evalStore = new InMemoryEvaluationProfileStore({
      version: 'evalloom-phase5-v1',
      generatedAt: '2026-12-08T18:00:00.000Z',
      source: 'evalloom',
      metrics: [
        {
          modelId: LOCAL_MODEL.id,
          taskCategory: 'extraction',
          passRate: 0.9,
          avgScore: 0.89,
          p95LatencyMs: 250,
          avgCostPer1kTokensUsd: 0.000015,
          sampleSize: 30,
          measuredAt: '2026-12-08T18:00:00.000Z',
          source: 'evalloom',
        },
        {
          modelId: PREMIUM_MODEL.id,
          taskCategory: 'extraction',
          passRate: 0.99,
          avgScore: 0.98,
          p95LatencyMs: 950,
          avgCostPer1kTokensUsd: 0.009,
          sampleSize: 30,
          measuredAt: '2026-12-08T18:00:00.000Z',
          source: 'evalloom',
        },
      ],
    });

    const app = await buildGatewayApp({
      catalog,
      apiKeys: [{ id: 'k1', projectId: 'proj_esc', secret: 'ag_esc_secret' }],
      budgetStore,
      evaluationProfilePort: evalStore,
      escalationPolicy: { enabled: true, maxHops: 1 },
      logLevel: 'silent',
    });

    // 1. Public JSON extraction: evaluation_driven selects cheap local model first -> invalid JSON triggers safe escalation to Claude!
    const publicRes = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        authorization: 'Bearer ag_esc_secret',
        'x-arbiter-strategy': 'evaluation_driven',
        'x-arbiter-sensitivity': 'public',
        'x-arbiter-explain': 'true',
      },
      payload: {
        model: 'auto',
        messages: [{ role: 'user', content: 'Extract invoice vendor and total as JSON.' }],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'invoice',
            schema: { type: 'object', required: ['vendor', 'total'] },
          },
        },
      },
    });

    expect(publicRes.statusCode).toBe(200);
    expect(publicRes.headers['x-arbiter-escalated']).toBe('true');
    expect(publicRes.headers['x-arbiter-escalation-trigger']).toBe('invalid_json');
    expect(publicRes.headers['x-arbiter-model']).toBe(PREMIUM_MODEL.id);
    expect(localCalls).toBe(1);
    expect(cloudCalls).toBe(1);

    const parsedBody = publicRes.json() as ChatCompletionResponse & {
      x_arbiter: { taskCategory: string; evaluationProfileVersion: string };
    };
    expect(JSON.parse(parsedBody.choices[0]!.message.content!)).toEqual({
      vendor: 'Acme',
      total: 199.5,
    });
    expect(parsedBody.x_arbiter.taskCategory).toBe('extraction');
    expect(parsedBody.x_arbiter.evaluationProfileVersion).toBe('evalloom-phase5-v1');

    // 2. Restricted JSON extraction: local returns invalid JSON, ZERO cloud escalation allowed (T-01 + ADR-0005)
    cloudCalls = 0;
    const restrictedRes = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        authorization: 'Bearer ag_esc_secret',
        'x-arbiter-strategy': 'local-first',
        'x-arbiter-sensitivity': 'restricted',
      },
      payload: {
        model: 'auto',
        messages: [{ role: 'user', content: 'Extract patient fields as JSON.' }],
        response_format: { type: 'json_object' },
      },
    });
    expect(restrictedRes.statusCode).toBe(200);
    expect(restrictedRes.headers['x-arbiter-escalated']).toBe('false');
    expect(restrictedRes.headers['x-arbiter-model']).toBe(LOCAL_MODEL.id);
    expect(cloudCalls).toBe(0);

    await app.close();
  });

  it('isolates response cache & /v1/gateway/overview strictly per project and bypasses restricted requests', async () => {
    let upstreamCalls = 0;
    const catalog = new ModelCatalog();
    catalog.register(
      LOCAL_MODEL,
      makeFakeAdapter('ollama', async (_req, opts) => {
        upstreamCalls++;
        return {
          id: `cmpl_${upstreamCalls}`,
          object: 'chat.completion',
          created: 1_700_000_000,
          model: opts?.responseModelId ?? LOCAL_MODEL.id,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `Answer #${upstreamCalls}` },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        };
      })
    );

    const cache = new InMemoryResponseCache({ mode: 'semantic', similarityThreshold: 0.88 });
    const budgetStore = new InMemoryBudgetStore();
    budgetStore.configureProject({ projectId: 'proj_a', limitUsd: 10 });

    const app = await buildGatewayApp({
      catalog,
      apiKeys: [
        { id: 'ka', projectId: 'proj_a', secret: 'ag_key_a' },
        { id: 'kb', projectId: 'proj_b', secret: 'ag_key_b' },
      ],
      budgetStore,
      responseCache: cache,
      logLevel: 'silent',
    });

    const payload = {
      model: LOCAL_MODEL.id,
      messages: [{ role: 'user', content: 'What are the supported SLA hours for enterprise support?' }],
      temperature: 0,
    };

    // Proj A #1 -> MISS
    const a1 = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer ag_key_a' },
      payload,
    });
    expect(a1.statusCode).toBe(200);
    expect(a1.headers['x-arbiter-cache']).toBe('MISS');
    expect(upstreamCalls).toBe(1);

    // Proj A #2 -> exact HIT (0 new upstream calls)
    const a2 = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer ag_key_a' },
      payload,
    });
    expect(a2.statusCode).toBe(200);
    expect(a2.headers['x-arbiter-cache']).toBe('HIT');
    expect(a2.headers['x-arbiter-cache-match']).toBe('exact');
    expect(upstreamCalls).toBe(1);

    // Proj B with identical prompt -> MUST MISS (tenant isolation!)
    const b1 = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer ag_key_b' },
      payload,
    });
    expect(b1.statusCode).toBe(200);
    expect(b1.headers['x-arbiter-cache']).toBe('MISS');
    expect(upstreamCalls).toBe(2);

    // Restricted request -> BYPASS
    const restricted = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        authorization: 'Bearer ag_key_a',
        'x-arbiter-sensitivity': 'restricted',
      },
      payload,
    });
    expect(restricted.statusCode).toBe(200);
    expect(restricted.headers['x-arbiter-cache']).toBe('BYPASS');
    expect(upstreamCalls).toBe(3);

    // Control plane overview is strictly project-scoped
    const overviewA = await app.inject({
      method: 'GET',
      url: '/v1/gateway/overview',
      headers: { authorization: 'Bearer ag_key_a' },
    });
    expect(overviewA.statusCode).toBe(200);
    const overviewBodyA = overviewA.json() as {
      projectId: string;
      models: Array<{ id: string; circuitState: string }>;
      cache: { enabled: boolean; hits: number };
      budget: { projectId: string; limitUsd: number } | null;
      recentDecisions: Array<{ requestId: string }>;
    };
    expect(overviewBodyA.projectId).toBe('proj_a');
    expect(overviewBodyA.models).toHaveLength(1);
    expect(overviewBodyA.cache.enabled).toBe(true);
    expect(overviewBodyA.cache.hits).toBe(1);
    expect(overviewBodyA.budget?.limitUsd).toBe(10);
    expect(overviewBodyA.recentDecisions).toHaveLength(3); // a1, a2, restricted (NOT b1!)

    const overviewB = await app.inject({
      method: 'GET',
      url: '/v1/gateway/overview',
      headers: { authorization: 'Bearer ag_key_b' },
    });
    expect(overviewB.statusCode).toBe(200);
    expect((overviewB.json() as { recentDecisions: unknown[] }).recentDecisions).toHaveLength(1);

    const policiesRes = await app.inject({
      method: 'GET',
      url: '/v1/policies',
      headers: { authorization: 'Bearer ag_key_a' },
    });
    expect(policiesRes.statusCode).toBe(200);
    expect((policiesRes.json() as { data: unknown[] }).data.length).toBeGreaterThanOrEqual(1);

    await app.close();
  });
});
