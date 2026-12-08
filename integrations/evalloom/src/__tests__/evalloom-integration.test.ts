import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TelemetryEvent } from '@arbitergate/core';
import { describe, expect, it } from 'vitest';
import {
  EvalLoomProfileLoader,
  EvalLoomTelemetrySink,
  type EvalLoomSpanPayload,
} from '../index.js';

function makeEvent(i: number): TelemetryEvent {
  return {
    requestId: `req_${i}`,
    projectId: 'proj_eval',
    status: 'ok',
    totalLatencyMs: 240,
    gatewayOverheadMs: 1.4,
    upstreamLatencyMs: 238.6,
    ttftMs: 42,
    executedModelId: 'deepseek/deepseek-chat',
    executedProvider: 'deepseek',
    attempts: 1,
    fallbackUsed: false,
    stream: true,
    promptTokens: 32,
    completionTokens: 18,
    estimatedCostUsd: 0.00003,
    trace: {
      decisionId: `dec_${i}`,
      requestId: `req_${i}`,
      timestamp: '2026-12-08T18:00:00.000Z',
      strategy: 'evaluation_driven',
      taskCategory: 'classification',
      sensitivity: 'internal',
      selected: {
        modelId: 'deepseek/deepseek-chat',
        provider: 'deepseek',
        execution: 'cloud',
        estimatedCostUsd: 0.00003,
        score: 0.94,
      },
      fallbackOrder: ['ollama/qwen2.5:7b'],
      appliedPolicies: [{ id: 'triage-eval', tier: 'soft_preference', effect: 'eval_ranked' }],
      eliminatedCandidates: [],
      evaluationProfileVersion: 'evalloom-exp-99',
      decisionLatencyMs: 0.35,
    },
  };
}

describe('@arbitergate/evalloom (Optional Fail-Open Integration)', () => {
  it('exports gen_ai.* and arbitergate.routing.* spans in batches and redacts secrets', async () => {
    const receivedBatches: EvalLoomSpanPayload[][] = [];
    const sink = new EvalLoomTelemetrySink({
      endpoint: 'https://evalloom.example.com',
      apiKey: 'el_test_key',
      projectId: 'proj_eval',
      batchSize: 2,
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { spans: EvalLoomSpanPayload[] };
        receivedBatches.push(body.spans);
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      },
    });

    sink.emit(makeEvent(1));
    sink.emit({ ...makeEvent(2), errorCode: 'failed for Bearer sk-secret1234567890' });
    await sink.flush();

    expect(receivedBatches).toHaveLength(1);
    expect(receivedBatches[0]).toHaveLength(2);
    expect(receivedBatches[0]?.[0]?.attributes).toMatchObject({
      'gen_ai.system': 'deepseek',
      'gen_ai.response.model': 'deepseek/deepseek-chat',
      'arbitergate.routing.decision_id': 'dec_1',
      'arbitergate.gateway_overhead_ms': 1.4,
      'arbitergate.upstream_latency_ms': 238.6,
      'arbitergate.ttft_ms': 42,
    });
    expect(String(receivedBatches[0]?.[1]?.attributes['error.type'])).not.toContain('sk-secret1234567890');
    expect(sink.getStats().exported).toBe(2);
  });

  it('fails open with bounded queue when EvalLoom endpoint is completely unreachable (0 thrown errors)', async () => {
    const sink = new EvalLoomTelemetrySink({
      endpoint: 'http://127.0.0.1:1', // Dead port
      maxQueueSize: 3,
      batchSize: 10,
      flushTimeoutMs: 200,
      fetchFn: async () => {
        throw new Error('ECONNREFUSED');
      },
    });

    for (let i = 0; i < 6; i++) {
      expect(() => sink.emit(makeEvent(i))).not.toThrow();
    }
    expect(sink.getStats().pendingQueueSize).toBe(3);
    expect(sink.getStats().dropped).toBe(3);

    await expect(sink.flush()).resolves.toBeUndefined();
    expect(sink.getStats().failedFlushes).toBe(1);
    expect(sink.getStats().exported).toBe(0);
  });

  it('loads standalone EvaluationProfile JSON and falls back to stale cache when EvalLoom API fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arbiter-eval-'));
    const filePath = join(dir, 'profile.json');
    try {
      await writeFile(
        filePath,
        JSON.stringify({
          version: 'standalone-v1',
          generatedAt: '2026-12-08T12:00:00.000Z',
          source: 'local-file',
          metrics: [
            {
              modelId: 'ollama/qwen2.5:7b',
              taskCategory: 'classification',
              passRate: 0.94,
              avgScore: 0.92,
              p95LatencyMs: 320,
              avgCostPer1kTokensUsd: 0.00001,
              sampleSize: 25,
              measuredAt: '2026-12-08T12:00:00.000Z',
              source: 'local-file',
            },
          ],
        }),
        'utf8'
      );

      let remoteDown = false;
      const loader = new EvalLoomProfileLoader({
        filePath,
        endpoint: 'https://evalloom.example.com',
        projectId: 'proj_eval',
        fetchFn: async () => {
          if (remoteDown) {
            throw new Error('EvalLoom 503 outage');
          }
          return new Response(
            JSON.stringify({
              version: 'evalloom-exp-105',
              experiments: [
                {
                  id: 'exp_105',
                  taskCategory: 'classification',
                  results: [
                    {
                      modelId: 'deepseek/deepseek-chat',
                      passRate: 0.97,
                      avgScore: 0.96,
                      p95LatencyMs: 600,
                      avgCostPer1kTokensUsd: 0.0005,
                      sampleSize: 40,
                    },
                  ],
                },
              ],
            }),
            { status: 200 }
          );
        },
      });

      const localProfile = await loader.loadFromFile();
      expect(localProfile.version).toBe('standalone-v1');
      expect(loader.getMetric('ollama/qwen2.5:7b', 'classification')?.passRate).toBe(0.94);

      const synced = await loader.syncFromRemote();
      expect(synced?.version).toBe('evalloom-exp-105');
      expect(loader.getMetric('deepseek/deepseek-chat', 'classification')?.passRate).toBe(0.97);

      // Remote EvalLoom goes down -> stale cache remains intact!
      remoteDown = true;
      const stale = await loader.syncFromRemote();
      expect(stale?.version).toBe('evalloom-exp-105');
      expect(loader.getLastSyncError()).toContain('EvalLoom 503 outage');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
