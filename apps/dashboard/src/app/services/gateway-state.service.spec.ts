import { describe, expect, it } from 'vitest';
import { GatewayStateService } from './gateway-state.service.js';

describe('GatewayStateService (Angular 22 Signals Store)', () => {
  it('connects to gateway, loads overview and policies, and computes model counts', async () => {
    const svc = new GatewayStateService();
    svc.setFetchForTesting(async (url) => {
      const u = String(url);
      if (u.endsWith('/health')) {
        return new Response(
          JSON.stringify({ status: 'ok', version: '0.1.0', uptimeSeconds: 12, modelsCount: 2 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.endsWith('/v1/gateway/overview')) {
        return new Response(
          JSON.stringify({
            projectId: 'default',
            environment: 'development',
            models: [
              {
                id: 'ollama/qwen2.5:7b',
                provider: 'ollama',
                providerModelId: 'qwen2.5:7b',
                displayName: 'Qwen',
                capabilities: {
                  streaming: true,
                  toolCalling: true,
                  structuredOutput: true,
                  vision: false,
                  reasoning: false,
                  contextWindow: 32768,
                  execution: 'local',
                },
                pricing: {
                  version: '2026-12',
                  effectiveFrom: '2026-12-01T00:00:00.000Z',
                  inputPer1MUsd: 0,
                  outputPer1MUsd: 0,
                  currency: 'USD',
                },
                enabled: true,
                priority: 40,
                tags: ['local'],
                circuitState: 'CLOSED',
                available: true,
              },
              {
                id: 'deepseek/deepseek-chat',
                provider: 'deepseek',
                providerModelId: 'deepseek-chat',
                displayName: 'DeepSeek',
                capabilities: {
                  streaming: true,
                  toolCalling: true,
                  structuredOutput: true,
                  vision: false,
                  reasoning: false,
                  contextWindow: 128000,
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
                circuitState: 'OPEN',
                available: false,
              },
            ],
            policiesCount: 1,
            evaluationProfileVersion: 'evalloom-v1',
            cache: { enabled: true, mode: 'exact', hits: 4, misses: 6, hitRate: 0.4, entries: 6 },
            budget: {
              projectId: 'default',
              limitUsd: 25,
              spentUsd: 1.25,
              reservedUsd: 0,
              remainingUsd: 23.75,
            },
            recentDecisions: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.endsWith('/v1/policies')) {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'restricted-local-only',
                tier: 'hard_constraint',
                enabled: true,
                priority: 1000,
                when: { sensitivity: ['restricted'] },
                require: { execution: 'local' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 });
    });

    const ok = await svc.connect('/api', 'ag_test_secret');
    expect(ok).toBe(true);
    expect(svc.connected()).toBe(true);
    expect(svc.localModelsCount()).toBe(1);
    expect(svc.cloudModelsCount()).toBe(1);
    expect(svc.openCircuitsCount()).toBe(1);
    expect(svc.policies()).toHaveLength(1);

    svc.disconnect();
    expect(svc.connected()).toBe(false);
    expect(svc.overview()).toBeNull();
  });
});
