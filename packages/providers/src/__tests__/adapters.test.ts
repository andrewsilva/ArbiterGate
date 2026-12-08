import type { ChatCompletionChunk, ChatCompletionRequest } from '@arbitergate/contracts';
import { describe, expect, it } from 'vitest';
import {
  AnthropicAdapter,
  OllamaAdapter,
  createDeepSeekAdapter,
  redactSecrets,
  type FetchFn,
  type ProviderError,
} from '../index.js';

function streamFromStrings(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function collectChunks(iter: AsyncIterable<ChatCompletionChunk>): Promise<ChatCompletionChunk[]> {
  const out: ChatCompletionChunk[] = [];
  for await (const chunk of iter) {
    out.push(chunk);
  }
  return out;
}

const baseRequest: ChatCompletionRequest = {
  model: 'deepseek-chat',
  messages: [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Say hi.' },
  ],
};

describe('Provider Adapters', () => {
  it('redacts secrets in upstream error messages', () => {
    const scrubbed = redactSecrets(
      'Invalid key sk-ant-api03-verysecretvalue123456 with Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'
    );
    expect(scrubbed).not.toContain('sk-ant-api03-verysecretvalue123456');
    expect(scrubbed).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(scrubbed).toContain('[REDACTED]');
  });

  describe('OpenAICompatibleAdapter (DeepSeek)', () => {
    it('executes buffered and SSE streaming completions with redirect: error', async () => {
      let capturedInit: RequestInit | undefined;

      const bufferedFetch: FetchFn = async (_url, init) => {
        capturedInit = init;
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-ds-1',
            object: 'chat.completion',
            created: 1733680000,
            model: 'deepseek-chat',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Hi from DeepSeek!' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      };

      const adapter = createDeepSeekAdapter({
        apiKey: 'sk-deepseek-test-123456789012',
        fetchFn: bufferedFetch,
      });

      const res = await adapter.complete(baseRequest, {
        modelOverride: 'deepseek-chat',
        responseModelId: 'deepseek/deepseek-chat',
      });

      expect(capturedInit?.redirect).toBe('error');
      expect(res.model).toBe('deepseek/deepseek-chat');
      expect(res.choices[0]?.message.content).toBe('Hi from DeepSeek!');

      const streamingFetch: FetchFn = async () =>
        new Response(
          streamFromStrings([
            'data: {"id":"chatcmpl-ds-2","object":"chat.completion.chunk","created":1733680000,"model":"deepseek-chat","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi "},"finish_reason":null}]}\n\n',
            'data: {"id":"chatcmpl-ds-2","object":"chat.completion.chunk","created":1733680000,"model":"deepseek-chat","choices":[{"index":0,"delta":{"content":"there!"},"finish_reason":null}]}\n\n',
            'data: {"id":"chatcmpl-ds-2","object":"chat.completion.chunk","created":1733680000,"model":"deepseek-chat","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ]),
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        );

      const streamAdapter = createDeepSeekAdapter({
        apiKey: 'sk-deepseek-test-123456789012',
        fetchFn: streamingFetch,
      });

      const chunks = await collectChunks(
        streamAdapter.stream({ ...baseRequest, stream: true }, { responseModelId: 'deepseek/deepseek-chat' })
      );
      expect(chunks).toHaveLength(3);
      expect(chunks.map((c) => c.choices[0]?.delta.content ?? '').join('')).toBe('Hi there!');
      expect(chunks[2]?.choices[0]?.finish_reason).toBe('stop');
    });

    it('normalizes 429 rate limits and strips leaked API keys', async () => {
      const errorFetch: FetchFn = async () =>
        new Response(
          JSON.stringify({
            error: { message: 'Rate limited for key sk-deepseek-secretkey123456789' },
          }),
          { status: 429, headers: { 'retry-after': '2' } }
        );

      const adapter = createDeepSeekAdapter({
        apiKey: 'sk-deepseek-secretkey123456789',
        fetchFn: errorFetch,
      });

      await expect(adapter.complete(baseRequest)).rejects.toMatchObject({
        name: 'ProviderError',
        code: 'rate_limit',
        httpStatus: 429,
        retryable: true,
        retryAfterMs: 2000,
      });

      try {
        await adapter.complete(baseRequest);
      } catch (err) {
        expect((err as ProviderError).message).not.toContain('sk-deepseek-secretkey123456789');
      }
    });

    it('propagates AbortSignal cancellation', async () => {
      const controller = new AbortController();
      let markFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => {
        markFetchStarted = resolve;
      });

      const abortingFetch: FetchFn = async (_url, init) => {
        markFetchStarted();
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            const abortErr = new Error('The operation was aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      };

      const adapter = createDeepSeekAdapter({
        apiKey: 'sk-test-123456789012',
        fetchFn: abortingFetch,
      });

      const pending = adapter.complete(baseRequest, { signal: controller.signal });
      await fetchStarted;
      controller.abort();

      await expect(pending).rejects.toMatchObject({
        code: 'stream_aborted',
        retryable: false,
      });
    });
  });

  describe('AnthropicAdapter', () => {
    it('translates buffered completion and tool_use blocks to OpenAI format', async () => {
      let sentBody: Record<string, unknown> = {};

      const mockFetch: FetchFn = async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: 'msg_01ABC',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            stop_reason: 'tool_use',
            content: [
              { type: 'text', text: 'Checking weather...' },
              {
                type: 'tool_use',
                id: 'toolu_01',
                name: 'get_weather',
                input: { city: 'Curitiba' },
              },
            ],
            usage: { input_tokens: 25, output_tokens: 18 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      };

      const adapter = new AnthropicAdapter({
        apiKey: 'sk-ant-test-123456789012',
        fetchFn: mockFetch,
      });

      const res = await adapter.complete(
        {
          ...baseRequest,
          model: 'claude-sonnet-4-5',
          tools: [
            {
              type: 'function',
              function: {
                name: 'get_weather',
                description: 'Get weather by city',
                parameters: { type: 'object', properties: { city: { type: 'string' } } },
              },
            },
          ],
        },
        { responseModelId: 'anthropic/claude-sonnet-4-5' }
      );

      expect(sentBody['system']).toBe('Be brief.');
      expect(res.model).toBe('anthropic/claude-sonnet-4-5');
      expect(res.choices[0]?.finish_reason).toBe('tool_calls');
      expect(res.choices[0]?.message.content).toBe('Checking weather...');
      expect(res.choices[0]?.message.tool_calls?.[0]).toEqual({
        id: 'toolu_01',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Curitiba"}' },
      });
      expect(res.usage).toEqual({ prompt_tokens: 25, completion_tokens: 18, total_tokens: 43 });
    });

    it('translates Anthropic SSE events into normalized OpenAI chunks', async () => {
      const mockFetch: FetchFn = async () =>
        new Response(
          streamFromStrings([
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_stream_1","model":"claude-sonnet-4-5","usage":{"input_tokens":11}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello "}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude!"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]),
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        );

      const adapter = new AnthropicAdapter({
        apiKey: 'sk-ant-test-123456789012',
        fetchFn: mockFetch,
      });

      const chunks = await collectChunks(
        adapter.stream(
          { ...baseRequest, stream: true, stream_options: { include_usage: true } },
          { modelOverride: 'claude-sonnet-4-5', responseModelId: 'anthropic/claude-sonnet-4-5' }
        )
      );

      const combined = chunks.map((c) => c.choices[0]?.delta.content ?? '').join('');
      expect(combined).toBe('Hello Claude!');
      expect(chunks[chunks.length - 1]?.choices[0]?.finish_reason).toBe('stop');
      expect(chunks[chunks.length - 1]?.usage).toEqual({
        prompt_tokens: 11,
        completion_tokens: 5,
        total_tokens: 16,
      });
    });
  });

  describe('OllamaAdapter', () => {
    it('executes buffered and NDJSON streaming completions against local Ollama', async () => {
      const bufferedFetch: FetchFn = async () =>
        new Response(
          JSON.stringify({
            model: 'qwen2.5:7b',
            message: { role: 'assistant', content: 'Local hello!' },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 14,
            eval_count: 3,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );

      const adapter = new OllamaAdapter({
        baseUrl: 'http://127.0.0.1:11434',
        fetchFn: bufferedFetch,
      });

      const res = await adapter.complete(
        { ...baseRequest, model: 'qwen2.5:7b' },
        { responseModelId: 'ollama/qwen2.5:7b' }
      );
      expect(res.model).toBe('ollama/qwen2.5:7b');
      expect(res.choices[0]?.message.content).toBe('Local hello!');
      expect(res.usage).toEqual({ prompt_tokens: 14, completion_tokens: 3, total_tokens: 17 });

      const ndjsonFetch: FetchFn = async () =>
        new Response(
          streamFromStrings([
            '{"model":"qwen2.5:7b","message":{"role":"assistant","content":"Local "},"done":false}\n',
            '{"model":"qwen2.5:7b","message":{"role":"assistant","content":"stream!"},"done":false}\n',
            '{"model":"qwen2.5:7b","message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","prompt_eval_count":9,"eval_count":4}\n',
          ]),
          { status: 200, headers: { 'content-type': 'application/x-ndjson' } }
        );

      const streamAdapter = new OllamaAdapter({
        baseUrl: 'http://127.0.0.1:11434',
        fetchFn: ndjsonFetch,
      });

      const chunks = await collectChunks(
        streamAdapter.stream(
          { ...baseRequest, model: 'qwen2.5:7b', stream: true, stream_options: { include_usage: true } },
          { responseModelId: 'ollama/qwen2.5:7b' }
        )
      );
      expect(chunks.map((c) => c.choices[0]?.delta.content ?? '').join('')).toBe('Local stream!');
      expect(chunks[chunks.length - 1]?.usage).toEqual({
        prompt_tokens: 9,
        completion_tokens: 4,
        total_tokens: 13,
      });
    });

    it('reports local models on healthCheck', async () => {
      const tagsFetch: FetchFn = async () =>
        new Response(
          JSON.stringify({
            models: [{ name: 'qwen2.5:7b' }, { name: 'llama3.2:latest' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );

      const adapter = new OllamaAdapter({ fetchFn: tagsFetch });
      const health = await adapter.healthCheck();
      expect(health.ok).toBe(true);
      expect(health.models).toEqual(['qwen2.5:7b', 'llama3.2:latest']);
    });
  });
});
