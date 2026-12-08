import type { ChatCompletionChunk, ModelDescriptor } from '@arbitergate/contracts';
import { ProviderError, type ProviderAdapter } from '@arbitergate/providers';
import { describe, expect, it } from 'vitest';
import { buildGatewayApp } from '../app.js';
import { ModelCatalog } from '../services/model-catalog.js';

function makeDescriptor(id: string, provider: ModelDescriptor['provider'], execution: 'local' | 'cloud'): ModelDescriptor {
  const providerModelId = id.includes('/') ? id.slice(id.indexOf('/') + 1) : id;
  return {
    id,
    provider,
    providerModelId,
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
      inputPer1MUsd: 0,
      outputPer1MUsd: 0,
      currency: 'USD',
    },
    enabled: true,
    priority: 10,
    tags: [execution],
  };
}

describe('@arbitergate/gateway HTTP surface', () => {
  it('serves /health, /ready, and OpenAPI 3.1 /docs/json without auth', async () => {
    const emptyCatalog = new ModelCatalog();
    const emptyApp = await buildGatewayApp({
      catalog: emptyCatalog,
      apiKeys: [{ id: 'k1', projectId: 'proj_1', secret: 'ag_test_secret_123' }],
      logLevel: 'silent',
    });

    const health = await emptyApp.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ status: 'ok', service: 'arbitergate' });

    const notReady = await emptyApp.inject({ method: 'GET', url: '/ready' });
    expect(notReady.statusCode).toBe(503);
    expect(notReady.json()).toMatchObject({ status: 'not_ready', configuredModels: 0 });

    const openApiRes = await emptyApp.inject({ method: 'GET', url: '/docs/json' });
    expect(openApiRes.statusCode).toBe(200);
    const spec = openApiRes.json() as { openapi: string; paths: Record<string, unknown> };
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.paths['/v1/chat/completions']).toBeDefined();
    expect(spec.paths['/v1/models']).toBeDefined();
    expect(spec.paths['/health']).toBeDefined();
    expect(spec.paths['/ready']).toBeDefined();

    await emptyApp.close();
  });

  it('enforces timing-safe API key authentication on /v1/* routes', async () => {
    const catalog = new ModelCatalog();
    const stubAdapter: ProviderAdapter = {
      provider: 'ollama',
      name: 'ollama',
      execution: 'local',
      async complete() {
        return {
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 1733680000,
          model: 'ollama/qwen2.5:7b',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
        };
      },
      async *stream() {
        yield {
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          created: 1733680000,
          model: 'ollama/qwen2.5:7b',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        };
      },
      async healthCheck() {
        return { provider: 'ollama', ok: true, latencyMs: 1.5, models: ['qwen2.5:7b'] };
      },
    };
    catalog.register(makeDescriptor('ollama/qwen2.5:7b', 'ollama', 'local'), stubAdapter);

    const app = await buildGatewayApp({
      catalog,
      apiKeys: [{ id: 'k1', projectId: 'proj_alpha', secret: 'ag_valid_secret_xyz' }],
      logLevel: 'silent',
    });

    const unauth = await app.inject({ method: 'GET', url: '/v1/models' });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json()).toMatchObject({
      error: { type: 'authentication_error', code: 'invalid_api_key' },
    });

    const wrongKey = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: 'Bearer ag_wrong_secret' },
    });
    expect(wrongKey.statusCode).toBe(401);
    expect(wrongKey.body).not.toContain('ag_wrong_secret');

    const bearerOk = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: 'Bearer ag_valid_secret_xyz' },
    });
    expect(bearerOk.statusCode).toBe(200);
    expect(bearerOk.json()).toMatchObject({
      object: 'list',
      data: [{ id: 'ollama/qwen2.5:7b', owned_by: 'ollama' }],
    });

    const xApiKeyOk = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { 'x-api-key': 'ag_valid_secret_xyz' },
    });
    expect(xApiKeyOk.statusCode).toBe(200);

    const readyProbe = await app.inject({ method: 'GET', url: '/ready?probe=true' });
    expect(readyProbe.statusCode).toBe(200);
    expect(readyProbe.json()).toMatchObject({ status: 'ready', configuredModels: 1 });

    await app.close();
  });

  it('handles pre-first-chunk errors as HTTP JSON and post-first-chunk errors as terminal SSE error events (T-08)', async () => {
    const catalog = new ModelCatalog();

    const preFailAdapter: ProviderAdapter = {
      provider: 'deepseek',
      name: 'deepseek',
      execution: 'cloud',
      async complete() {
        throw new ProviderError({
          code: 'rate_limit',
          provider: 'deepseek',
          httpStatus: 429,
          retryable: true,
          retryAfterMs: 3000,
          message: 'Upstream rate limit reached',
        });
      },
      stream(): AsyncIterable<ChatCompletionChunk> {
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                throw new ProviderError({
                  code: 'rate_limit',
                  provider: 'deepseek',
                  httpStatus: 429,
                  retryable: true,
                  retryAfterMs: 3000,
                  message: 'Upstream rate limit reached before first chunk',
                });
              },
            };
          },
        };
      },
    };

    const midStreamFailAdapter: ProviderAdapter = {
      provider: 'ollama',
      name: 'ollama',
      execution: 'local',
      async complete() {
        throw new Error('not used');
      },
      async *stream(): AsyncIterable<ChatCompletionChunk> {
        yield {
          id: 'chatcmpl-mid-1',
          object: 'chat.completion.chunk',
          created: 1733680000,
          model: 'ollama/mid-fail',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: 'Partial output ' },
              finish_reason: null,
            },
          ],
        };
        throw new ProviderError({
          code: 'stream_error',
          provider: 'ollama',
          httpStatus: 502,
          retryable: false,
          message: 'Upstream dropped connection mid-stream',
        });
      },
    };

    catalog.register(makeDescriptor('deepseek/pre-fail', 'deepseek', 'cloud'), preFailAdapter);
    catalog.register(makeDescriptor('ollama/mid-fail', 'ollama', 'local'), midStreamFailAdapter);

    const app = await buildGatewayApp({
      catalog,
      apiKeys: [{ id: 'k1', projectId: 'default', secret: 'ag_test_key' }],
      retryOptions: { maxRetriesPerCandidate: 0 },
      logLevel: 'silent',
    });

    // 1. Pre-first-chunk error returns HTTP 429 JSON (not SSE 200)
    const preFailRes = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer ag_test_key' },
      payload: {
        model: 'deepseek/pre-fail',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      },
    });
    expect(preFailRes.statusCode).toBe(429);
    expect(preFailRes.headers['retry-after']).toBe('3');
    expect(preFailRes.json()).toMatchObject({
      error: { code: 'rate_limit', type: 'rate_limit_error' },
    });

    // 2. Post-first-chunk error emits terminal SSE error event without duplicating first chunk
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const response = await fetch(`${address}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ag_test_key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'ollama/mid-fail',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
        }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      const rawText = await response.text();
      expect(rawText.match(/Partial output /g)?.length).toBe(1);
      expect(rawText).toContain('event: error');
      expect(rawText).toContain('"code":"stream_error"');
      expect(rawText).not.toContain('data: [DONE]');
    } finally {
      await app.close();
    }
  });
});
