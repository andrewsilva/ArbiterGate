import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ModelDescriptor } from '@arbitergate/contracts';
import { AnthropicAdapter, OllamaAdapter, createDeepSeekAdapter } from '@arbitergate/providers';
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGatewayApp } from '../app.js';
import { ModelCatalog } from '../services/model-catalog.js';

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function listenServer(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
    server.on('error', reject);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function makeDescriptor(
  id: string,
  provider: ModelDescriptor['provider'],
  providerModelId: string,
  execution: 'local' | 'cloud'
): ModelDescriptor {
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
      contextWindow: execution === 'local' ? 32_768 : 128_000,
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
    priority: execution === 'local' ? 10 : 50,
    tags: [execution, provider],
  };
}

describe('Phase 1 Acceptance: Real OpenAI JS SDK against Cloud + Local Ollama', () => {
  let cloudMockServer: Server;
  let anthropicMockServer: Server;
  let ollamaMockServer: Server;
  let gatewayApp: Awaited<ReturnType<typeof buildGatewayApp>>;
  let client: OpenAI;

  beforeAll(async () => {
    // 1. Mock OpenAI-compatible Cloud Provider (DeepSeek wire format)
    cloudMockServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body['stream'] === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          res.write(
            'data: {"id":"chatcmpl-cloud-s1","object":"chat.completion.chunk","created":1733680000,"model":"deepseek-chat","choices":[{"index":0,"delta":{"role":"assistant","content":"Cloud "},"finish_reason":null}]}\n\n'
          );
          res.write(
            'data: {"id":"chatcmpl-cloud-s1","object":"chat.completion.chunk","created":1733680000,"model":"deepseek-chat","choices":[{"index":0,"delta":{"content":"stream OK"},"finish_reason":null}]}\n\n'
          );
          res.write(
            'data: {"id":"chatcmpl-cloud-s1","object":"chat.completion.chunk","created":1733680000,"model":"deepseek-chat","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-cloud-b1',
            object: 'chat.completion',
            created: 1733680000,
            model: 'deepseek-chat',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Cloud buffered OK' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
          })
        );
        return;
      }
      res.writeHead(404).end();
    });

    // 2. Mock Anthropic Cloud Provider (/v1/messages wire format)
    anthropicMockServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/v1/messages' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body['stream'] === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          res.write(
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ant_s1","model":"claude-sonnet-4-5","usage":{"input_tokens":10}}}\n\n'
          );
          res.write(
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic "}}\n\n'
          );
          res.write(
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"stream OK"}}\n\n'
          );
          res.write(
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n'
          );
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          res.end();
          return;
        }

        const hasTools = Array.isArray(body['tools']) && body['tools'].length > 0;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_ant_b1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            stop_reason: hasTools ? 'tool_use' : 'end_turn',
            content: hasTools
              ? [
                  {
                    type: 'tool_use',
                    id: 'toolu_calc_1',
                    name: 'lookup_price',
                    input: { sku: 'AG-01' },
                  },
                ]
              : [{ type: 'text', text: 'Anthropic buffered OK' }],
            usage: { input_tokens: 15, output_tokens: 6 },
          })
        );
        return;
      }
      res.writeHead(404).end();
    });

    // 3. Mock Local Ollama Provider (/api/chat buffered & NDJSON streaming wire format)
    ollamaMockServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/api/tags' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }));
        return;
      }
      if (req.url === '/api/chat' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body['stream'] === true) {
          res.writeHead(200, { 'content-type': 'application/x-ndjson' });
          res.write(
            '{"model":"qwen2.5:7b","message":{"role":"assistant","content":"Ollama "},"done":false}\n'
          );
          res.write(
            '{"model":"qwen2.5:7b","message":{"role":"assistant","content":"local stream OK"},"done":false}\n'
          );
          res.write(
            '{"model":"qwen2.5:7b","message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","prompt_eval_count":8,"eval_count":4}\n'
          );
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'qwen2.5:7b',
            message: { role: 'assistant', content: 'Ollama local buffered OK' },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 8,
            eval_count: 5,
          })
        );
        return;
      }
      res.writeHead(404).end();
    });

    const [cloudUrl, anthropicUrl, ollamaUrl] = await Promise.all([
      listenServer(cloudMockServer),
      listenServer(anthropicMockServer),
      listenServer(ollamaMockServer),
    ]);

    const catalog = new ModelCatalog();
    catalog.register(
      makeDescriptor('deepseek/deepseek-chat', 'deepseek', 'deepseek-chat', 'cloud'),
      createDeepSeekAdapter({
        apiKey: 'sk-deepseek-mock-123456789012',
        baseUrl: `${cloudUrl}/v1`,
        ssrf: { allowedPrivateHosts: ['127.0.0.1'] },
      })
    );
    catalog.register(
      makeDescriptor('anthropic/claude-sonnet-4-5', 'anthropic', 'claude-sonnet-4-5', 'cloud'),
      new AnthropicAdapter({
        apiKey: 'sk-ant-mock-123456789012',
        baseUrl: anthropicUrl,
        ssrf: { allowedPrivateHosts: ['127.0.0.1'] },
      })
    );
    catalog.register(
      makeDescriptor('ollama/qwen2.5:7b', 'ollama', 'qwen2.5:7b', 'local'),
      new OllamaAdapter({
        baseUrl: ollamaUrl,
      })
    );

    gatewayApp = await buildGatewayApp({
      catalog,
      apiKeys: [{ id: 'sdk_test_key', projectId: 'proj_e2e', secret: 'ag_e2e_secret_key' }],
      logLevel: 'silent',
    });

    const gatewayAddress = await gatewayApp.listen({ host: '127.0.0.1', port: 0 });
    client = new OpenAI({
      baseURL: `${gatewayAddress}/v1`,
      apiKey: 'ag_e2e_secret_key',
    });
  });

  afterAll(async () => {
    await gatewayApp.close();
    await Promise.all([
      closeServer(cloudMockServer),
      closeServer(anthropicMockServer),
      closeServer(ollamaMockServer),
    ]);
  });

  it('lists registered cloud and local models via OpenAI SDK client.models.list()', async () => {
    const models = await client.models.list();
    const ids = models.data.map((m) => m.id);
    expect(ids).toContain('deepseek/deepseek-chat');
    expect(ids).toContain('anthropic/claude-sonnet-4-5');
    expect(ids).toContain('ollama/qwen2.5:7b');
  });

  it('executes buffered and SSE streaming completions against Cloud OpenAI-compatible/DeepSeek via OpenAI SDK', async () => {
    const buffered = await client.chat.completions.create({
      model: 'deepseek/deepseek-chat',
      messages: [{ role: 'user', content: 'Hello cloud!' }],
    });
    expect(buffered.model).toBe('deepseek/deepseek-chat');
    expect(buffered.choices[0]?.message.content).toBe('Cloud buffered OK');
    expect(buffered.usage?.total_tokens).toBe(15);

    const stream = await client.chat.completions.create({
      model: 'deepseek/deepseek-chat',
      messages: [{ role: 'user', content: 'Stream cloud!' }],
      stream: true,
    });
    let streamedText = '';
    for await (const chunk of stream) {
      streamedText += chunk.choices[0]?.delta.content ?? '';
    }
    expect(streamedText).toBe('Cloud stream OK');
  });

  it('executes buffered, streaming, and tool-call relay completions against Cloud Anthropic via OpenAI SDK', async () => {
    const buffered = await client.chat.completions.create({
      model: 'anthropic/claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'Hello Claude!' }],
    });
    expect(buffered.choices[0]?.message.content).toBe('Anthropic buffered OK');

    const stream = await client.chat.completions.create({
      model: 'anthropic/claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'Stream Claude!' }],
      stream: true,
    });
    let streamedText = '';
    for await (const chunk of stream) {
      streamedText += chunk.choices[0]?.delta.content ?? '';
    }
    expect(streamedText).toBe('Anthropic stream OK');

    // Threat Model T-10: Gateway relays tool_calls without executing them
    const toolRes = await client.chat.completions.create({
      model: 'anthropic/claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'Look up SKU AG-01' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'lookup_price',
            description: 'Lookup product price',
            parameters: { type: 'object', properties: { sku: { type: 'string' } } },
          },
        },
      ],
    });
    expect(toolRes.choices[0]?.finish_reason).toBe('tool_calls');
    const firstToolCall = toolRes.choices[0]?.message.tool_calls?.[0];
    expect(firstToolCall?.type).toBe('function');
    if (firstToolCall?.type === 'function') {
      expect(firstToolCall.function.name).toBe('lookup_price');
      expect(firstToolCall.function.arguments).toBe('{"sku":"AG-01"}');
    }
  });

  it('executes buffered and SSE streaming completions against Local Ollama via OpenAI SDK', async () => {
    const buffered = await client.chat.completions.create({
      model: 'ollama/qwen2.5:7b',
      messages: [{ role: 'user', content: 'Hello local Ollama!' }],
    });
    expect(buffered.model).toBe('ollama/qwen2.5:7b');
    expect(buffered.choices[0]?.message.content).toBe('Ollama local buffered OK');
    expect(buffered.usage?.total_tokens).toBe(13);

    const stream = await client.chat.completions.create({
      model: 'ollama/qwen2.5:7b',
      messages: [{ role: 'user', content: 'Stream local Ollama!' }],
      stream: true,
      stream_options: { include_usage: true },
    });
    let streamedText = '';
    let finalUsageTokens = 0;
    for await (const chunk of stream) {
      streamedText += chunk.choices[0]?.delta.content ?? '';
      if (chunk.usage) {
        finalUsageTokens = chunk.usage.total_tokens;
      }
    }
    expect(streamedText).toBe('Ollama local stream OK');
    expect(finalUsageTokens).toBe(12);
  });
});
