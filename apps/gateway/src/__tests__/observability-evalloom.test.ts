import type { ChatCompletionChunk, ModelDescriptor } from '@arbitergate/contracts';
import { EvalLoomProfileLoader, EvalLoomTelemetrySink } from '@arbitergate/evalloom';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { describe, expect, it } from 'vitest';
import { buildGatewayApp } from '../app.js';
import { ModelCatalog } from '../services/model-catalog.js';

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
      inputPer1MUsd: 0.1,
      outputPer1MUsd: 0.2,
      currency: 'USD',
    },
    enabled: true,
    priority: 50,
    tags: [execution],
  };
}

describe('Phase 4 Observability (OpenTelemetry) & Fail-Open EvalLoom Acceptance', () => {
  it('separates gateway overhead, upstream inference latency, and streaming TTFT in OpenTelemetry spans', async () => {
    const spanExporter = new InMemorySpanExporter();
    const catalog = new ModelCatalog();

    catalog.register(makeModel('ollama/qwen2.5:7b', 'ollama', 'local'), {
      provider: 'ollama',
      name: 'ollama',
      execution: 'local',
      async complete() {
        await new Promise((r) => setTimeout(r, 15));
        return {
          id: 'chatcmpl-otel-1',
          object: 'chat.completion',
          created: 1733680000,
          model: 'ollama/qwen2.5:7b',
          choices: [{ index: 0, message: { role: 'assistant', content: 'traced!' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        };
      },
      async *stream(): AsyncIterable<ChatCompletionChunk> {
        await new Promise((r) => setTimeout(r, 15));
        yield {
          id: 'chatcmpl-otel-s1',
          object: 'chat.completion.chunk',
          created: 1733680000,
          model: 'ollama/qwen2.5:7b',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'first ' }, finish_reason: null }],
        };
        await new Promise((r) => setTimeout(r, 10));
        yield {
          id: 'chatcmpl-otel-s1',
          object: 'chat.completion.chunk',
          created: 1733680000,
          model: 'ollama/qwen2.5:7b',
          choices: [{ index: 0, delta: { content: 'second' }, finish_reason: 'stop' }],
        };
      },
    });

    const app = await buildGatewayApp({
      catalog,
      apiKeys: [{ id: 'k1', projectId: 'proj_otel', secret: 'ag_otel_key' }],
      otelSpanExporter: spanExporter,
      logLevel: 'silent',
    });

    // 1. Buffered request produces root + upstream spans with separate overhead & upstream latency
    const bufRes = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer ag_otel_key' },
      payload: { model: 'ollama/qwen2.5:7b', messages: [{ role: 'user', content: 'trace buffered' }] },
    });
    expect(bufRes.statusCode).toBe(200);
    expect(Number(bufRes.headers['x-arbiter-upstream-ms'])).toBeGreaterThanOrEqual(10);

    const bufferedSpans = spanExporter.getFinishedSpans();
    const rootBuffered = bufferedSpans.find((s) => s.name === 'arbitergate.chat_completions');
    const upstreamBuffered = bufferedSpans.find((s) => s.name === 'gen_ai.chat');
    expect(rootBuffered).toBeDefined();
    expect(upstreamBuffered).toBeDefined();
    expect(rootBuffered?.attributes['gen_ai.system']).toBe('ollama');
    expect(rootBuffered?.attributes['gen_ai.usage.input_tokens']).toBe(10);
    expect(typeof rootBuffered?.attributes['arbitergate.gateway_overhead_ms']).toBe('number');
    expect(Number(rootBuffered?.attributes['arbitergate.upstream_latency_ms'])).toBeGreaterThanOrEqual(10);

    // 2. Streaming request records TTFT event + arbitergate.ttft_ms attribute & header
    spanExporter.reset();
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const streamRes = await fetch(`${address}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ag_otel_key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'ollama/qwen2.5:7b',
          messages: [{ role: 'user', content: 'trace streaming' }],
          stream: true,
        }),
      });
      expect(streamRes.status).toBe(200);
      expect(Number(streamRes.headers.get('x-arbiter-ttft-ms'))).toBeGreaterThanOrEqual(10);
      await streamRes.text();

      const streamSpans = spanExporter.getFinishedSpans();
      const rootStream = streamSpans.find((s) => s.name === 'arbitergate.chat_completions');
      const upstreamStream = streamSpans.find((s) => s.name === 'gen_ai.chat');
      expect(Number(rootStream?.attributes['arbitergate.ttft_ms'])).toBeGreaterThanOrEqual(10);
      expect(upstreamStream?.events.some((e) => e.name === 'gen_ai.stream.first_token')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('causes 0 failed inference calls when EvalLoom endpoint is completely down (ADR-0006)', async () => {
    const deadEvalSink = new EvalLoomTelemetrySink({
      endpoint: 'http://127.0.0.1:1',
      apiKey: 'el_dead_key',
      projectId: 'proj_dead',
      batchSize: 1,
      flushTimeoutMs: 150,
      fetchFn: async () => {
        throw new Error('ECONNREFUSED EvalLoom down');
      },
    });

    const profileLoader = new EvalLoomProfileLoader({
      endpoint: 'http://127.0.0.1:1',
      projectId: 'proj_dead',
      fetchFn: async () => {
        throw new Error('ECONNREFUSED EvalLoom down');
      },
    });
    profileLoader.setProfile({
      version: 'cached-evalloom-v1',
      generatedAt: '2026-12-08T12:00:00.000Z',
      source: 'evalloom',
      metrics: [
        {
          modelId: 'ollama/qwen2.5:7b',
          taskCategory: 'classification',
          passRate: 0.96,
          avgScore: 0.95,
          p95LatencyMs: 280,
          avgCostPer1kTokensUsd: 0.00001,
          sampleSize: 20,
          measuredAt: '2026-12-08T12:00:00.000Z',
          source: 'evalloom:exp:1',
        },
      ],
    });

    // Attempt failing remote refresh — cached profile must survive
    await profileLoader.syncFromRemote();
    expect(profileLoader.getProfile()?.version).toBe('cached-evalloom-v1');

    const catalog = new ModelCatalog();
    catalog.register(makeModel('ollama/qwen2.5:7b', 'ollama', 'local'), {
      provider: 'ollama',
      name: 'ollama',
      execution: 'local',
      async complete() {
        return {
          id: 'chatcmpl-eval-down',
          object: 'chat.completion',
          created: 1733680000,
          model: 'ollama/qwen2.5:7b',
          choices: [{ index: 0, message: { role: 'assistant', content: 'zero impact' }, finish_reason: 'stop' }],
        };
      },
      async *stream() {
        yield* [];
      },
    });

    const app = await buildGatewayApp({
      catalog,
      apiKeys: [{ id: 'k1', projectId: 'proj_dead', secret: 'ag_eval_key' }],
      telemetrySink: deadEvalSink,
      evaluationProfilePort: profileLoader,
      logLevel: 'silent',
    });

    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: {
          authorization: 'Bearer ag_eval_key',
          'x-arbiter-task': 'classification',
          'x-arbiter-strategy': 'evaluation_driven',
          'x-arbiter-explain': 'true',
        },
        payload: { model: 'auto', messages: [{ role: 'user', content: `ticket ${i}` }] },
      });
      expect(res.statusCode).toBe(200);
    }

    await deadEvalSink.shutdown();
    expect(deadEvalSink.getStats().enqueued).toBe(5);
    expect(deadEvalSink.getStats().failedFlushes).toBeGreaterThan(0);

    await app.close();
  });
});
