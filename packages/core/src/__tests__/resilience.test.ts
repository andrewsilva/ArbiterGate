import type { ModelDescriptor } from '@arbitergate/contracts';
import { describe, expect, it } from 'vitest';
import {
  InMemoryBudgetStore,
  InMemoryRateLimiter,
  ProviderCircuitBreaker,
  ResilientExecutor,
} from '../index.js';

function makeModel(id: string, provider: ModelDescriptor['provider'], execution: 'local' | 'cloud'): ModelDescriptor {
  return {
    id,
    provider,
    providerModelId: id.slice(id.indexOf('/') + 1),
    displayName: id,
    capabilities: {
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      vision: false,
      reasoning: false,
      contextWindow: 32_768,
      execution,
    },
    pricing: {
      version: '2026-12',
      effectiveFrom: '2026-12-01T00:00:00.000Z',
      inputPer1MUsd: 0.5,
      outputPer1MUsd: 1.0,
      currency: 'USD',
    },
    enabled: true,
    priority: 50,
    tags: [execution],
  };
}

describe('ProviderCircuitBreaker', () => {
  it('transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED deterministically', () => {
    let now = 1_000;
    const cb = new ProviderCircuitBreaker({
      failureThreshold: 3,
      resetTimeoutMs: 10_000,
      successThreshold: 2,
      nowMs: () => now,
    });

    expect(cb.getState('deepseek')).toBe('CLOSED');
    cb.recordFailure('deepseek');
    cb.recordFailure('deepseek');
    expect(cb.getState('deepseek')).toBe('CLOSED');
    cb.recordFailure('deepseek');
    expect(cb.getState('deepseek')).toBe('OPEN');
    expect(cb.tryAcquire('deepseek')).toBe(false);

    // Advance past reset timeout -> HALF_OPEN allows 1 probe
    now += 10_000;
    expect(cb.getState('deepseek')).toBe('HALF_OPEN');
    expect(cb.tryAcquire('deepseek')).toBe(true);
    expect(cb.tryAcquire('deepseek')).toBe(false); // halfOpenMaxProbes = 1

    cb.recordSuccess('deepseek', 180);
    expect(cb.getState('deepseek')).toBe('HALF_OPEN');
    expect(cb.tryAcquire('deepseek')).toBe(true);
    cb.recordSuccess('deepseek', 220);
    expect(cb.getState('deepseek')).toBe('CLOSED');
    expect(cb.getSnapshot('deepseek').p95LatencyMs).toBe(220);
  });

  it('re-opens immediately if a HALF_OPEN probe fails', () => {
    let now = 1_000;
    const cb = new ProviderCircuitBreaker({
      failureThreshold: 1,
      resetTimeoutMs: 5_000,
      nowMs: () => now,
    });

    cb.recordFailure('anthropic');
    expect(cb.getState('anthropic')).toBe('OPEN');

    now += 5_000;
    expect(cb.tryAcquire('anthropic')).toBe(true);
    cb.recordFailure('anthropic');
    expect(cb.getState('anthropic')).toBe('OPEN');
  });
});

describe('ResilientExecutor', () => {
  it('caps total retry amplification under persistent outage and trips circuit breaker (T-06)', async () => {
    const cb = new ProviderCircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 30_000 });
    const executor = new ResilientExecutor(cb, {
      maxRetriesPerCandidate: 2,
      maxTotalAttempts: 3,
      baseBackoffMs: 10,
      maxBackoffMs: 20,
      random: () => 0.5,
      sleepFn: async () => undefined,
    });

    const primary = makeModel('deepseek/deepseek-chat', 'deepseek', 'cloud');
    const fallback = makeModel('anthropic/claude-sonnet-4-5', 'anthropic', 'cloud');
    let upstreamCalls = 0;

    await expect(
      executor.executeBuffered([primary, fallback], async () => {
        upstreamCalls++;
        throw Object.assign(new Error('500 upstream outage'), {
          code: 'upstream_5xx',
          retryable: true,
          httpStatus: 502,
        });
      })
    ).rejects.toThrow('500 upstream outage');

    expect(upstreamCalls).toBeLessThanOrEqual(3);
    expect(cb.getState('deepseek')).toBe('OPEN');
  });

  it('performs policy-safe pre-first-chunk fallback on streaming errors and recovers on healthy fallback', async () => {
    const cb = new ProviderCircuitBreaker({ failureThreshold: 3 });
    const executor = new ResilientExecutor(cb, {
      maxRetriesPerCandidate: 0,
      maxTotalAttempts: 3,
      sleepFn: async () => undefined,
    });

    const localA = makeModel('ollama/qwen2.5:7b', 'ollama', 'local');
    const localB = makeModel('ollama/llama3.2', 'ollama', 'local');

    const streamResult = await executor.openStreamPreFirstChunk<string>(
      [localA, localB],
      (model) => ({
        [Symbol.asyncIterator]() {
          if (model.id === localA.id) {
            return {
              async next() {
                throw Object.assign(new Error('primary failed before first chunk'), {
                  code: 'upstream_5xx',
                  retryable: true,
                  httpStatus: 502,
                });
              },
            };
          }
          let done = false;
          return {
            async next() {
              if (!done) {
                done = true;
                return { value: 'hello-from-fallback', done: false };
              }
              return { value: undefined, done: true };
            },
          };
        },
      })
    );

    expect(streamResult.fallbackUsed).toBe(true);
    expect(streamResult.executedModel.id).toBe(localB.id);
    expect(streamResult.firstChunk.value).toBe('hello-from-fallback');
    streamResult.cleanup();
  });
});

describe('InMemoryBudgetStore & InMemoryRateLimiter', () => {
  it('prevents concurrent TOCTOU budget overrun: 20 concurrent requests cannot exceed a 5-request budget (T-04)', async () => {
    const store = new InMemoryBudgetStore([{ projectId: 'proj_race', limitUsd: 0.05 }]);

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.reserve({
          projectId: 'proj_race',
          reservationId: `res_${i}`,
          estimatedCostUsd: 0.01,
        })
      )
    );

    const allowed = results.filter((r) => r.allowed);
    const rejected = results.filter((r) => !r.allowed);
    expect(allowed).toHaveLength(5);
    expect(rejected).toHaveLength(15);

    const state = await store.getBudgetState('proj_race');
    expect(state?.reservedUsd).toBeCloseTo(0.05, 6);
    expect(state?.remainingUsd).toBe(0);
  });

  it('enforces fixed-window rate limits per key', async () => {
    let now = 10_000;
    const limiter = new InMemoryRateLimiter({ nowMs: () => now });

    for (let i = 0; i < 3; i++) {
      const r = await limiter.checkAndConsume({ key: 'key_1', limit: 3, windowMs: 1_000 });
      expect(r.allowed).toBe(true);
    }
    const fourth = await limiter.checkAndConsume({ key: 'key_1', limit: 3, windowMs: 1_000 });
    expect(fourth.allowed).toBe(false);

    now += 1_001;
    const afterWindow = await limiter.checkAndConsume({ key: 'key_1', limit: 3, windowMs: 1_000 });
    expect(afterWindow.allowed).toBe(true);
  });
});
