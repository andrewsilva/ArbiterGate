import { randomUUID } from 'node:crypto';
import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  FinishReason,
  MessageContent,
  ToolCall,
} from '@arbitergate/contracts';
import { ProviderError, normalizeFetchError, normalizeHttpError } from '../errors.js';
import { assertSafeEndpointUrlWithDns, type SsrfGuardOptions } from '../ssrf-guard.js';
import { composeAbortSignal, parseNdjsonStream } from '../stream-parsers.js';
import type { FetchFn, ProviderAdapter, ProviderExecutionOptions, ProviderHealthStatus } from '../types.js';

export interface OllamaAdapterConfig {
  baseUrl?: string;
  name?: string;
  defaultTimeoutMs?: number;
  /**
   * Local Ollama typically binds to loopback (`127.0.0.1` / `localhost`).
   * Cloud metadata endpoints remain strictly blocked regardless of this setting.
   */
  ssrf?: SsrfGuardOptions;
  fetchFn?: FetchFn;
}

interface OllamaToolCall {
  function: {
    name: string;
    arguments: Record<string, unknown> | string;
  };
}

interface OllamaChatChunk {
  model?: string;
  created_at?: string;
  message?: {
    role?: string;
    content?: string;
    tool_calls?: OllamaToolCall[];
  };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

function extractText(content: MessageContent | null | undefined): string {
  if (!content) {
    return '';
  }
  if (typeof content === 'string') {
    return content;
  }
  return content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

function mapOllamaMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((msg) => {
    if (msg.role === 'developer') {
      return { role: 'system', content: extractText(msg.content) };
    }
    if (msg.role === 'tool') {
      return {
        role: 'tool',
        content: typeof msg.content === 'string' ? msg.content : extractText(msg.content),
      };
    }
    if (msg.role === 'assistant') {
      const mapped: Record<string, unknown> = {
        role: 'assistant',
        content: extractText(msg.content),
      };
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        mapped['tool_calls'] = msg.tool_calls.map((tc) => {
          let parsedArgs: unknown;
          try {
            parsedArgs = JSON.parse(tc.function.arguments);
          } catch {
            parsedArgs = { raw: tc.function.arguments };
          }
          return {
            function: {
              name: tc.function.name,
              arguments: parsedArgs,
            },
          };
        });
      }
      return mapped;
    }
    return {
      role: msg.role,
      content: extractText(msg.content),
    };
  });
}

function normalizeOllamaToolCalls(toolCalls?: OllamaToolCall[]): ToolCall[] | undefined {
  if (!toolCalls || toolCalls.length === 0) {
    return undefined;
  }
  return toolCalls.map((tc, index) => ({
    id: `call_ollama_${index}_${randomUUID().slice(0, 8)}`,
    type: 'function',
    function: {
      name: tc.function.name,
      arguments:
        typeof tc.function.arguments === 'string'
          ? tc.function.arguments
          : JSON.stringify(tc.function.arguments ?? {}),
    },
  }));
}

function mapDoneReason(doneReason: string | undefined, hasToolCalls: boolean): FinishReason {
  if (hasToolCalls) {
    return 'tool_calls';
  }
  if (doneReason === 'length') {
    return 'length';
  }
  return 'stop';
}

export class OllamaAdapter implements ProviderAdapter {
  readonly provider = 'ollama' as const;
  readonly name: string;
  readonly execution = 'local' as const;
  private readonly baseUrl: string;
  private readonly defaultTimeoutMs: number;
  private readonly ssrf: SsrfGuardOptions;
  private readonly fetchFn: FetchFn;

  constructor(config: OllamaAdapterConfig = {}) {
    this.baseUrl = (config.baseUrl ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
    this.name = config.name ?? 'ollama';
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? 120_000;
    this.ssrf = config.ssrf ?? {
      allowedPrivateHosts: ['127.0.0.1', 'localhost', '::1'],
    };
    this.fetchFn = config.fetchFn ?? fetch;
  }

  private buildPayload(
    request: ChatCompletionRequest,
    stream: boolean,
    options?: ProviderExecutionOptions
  ): Record<string, unknown> {
    const ollamaOptions: Record<string, unknown> = {};
    if (request.temperature !== undefined) ollamaOptions['temperature'] = request.temperature;
    if (request.top_p !== undefined) ollamaOptions['top_p'] = request.top_p;
    if (request.seed !== undefined) ollamaOptions['seed'] = request.seed;
    const maxTokens = request.max_completion_tokens ?? request.max_tokens;
    if (maxTokens !== undefined) ollamaOptions['num_predict'] = maxTokens;
    if (request.stop !== undefined) {
      ollamaOptions['stop'] = Array.isArray(request.stop) ? request.stop : [request.stop];
    }

    const payload: Record<string, unknown> = {
      model: options?.modelOverride ?? request.model,
      messages: mapOllamaMessages(request.messages),
      stream,
      ...(Object.keys(ollamaOptions).length > 0 ? { options: ollamaOptions } : {}),
    };

    if (request.tools && request.tools.length > 0) {
      payload['tools'] = request.tools;
    }

    if (request.response_format?.type === 'json_object') {
      payload['format'] = 'json';
    } else if (request.response_format?.type === 'json_schema') {
      payload['format'] = request.response_format.json_schema.schema;
    }

    const extra = {
      ...(request.x_arbiter?.providerOptions ?? {}),
      ...(options?.providerOptions ?? {}),
    };
    return { ...payload, ...extra };
  }

  async complete(
    request: ChatCompletionRequest,
    options?: ProviderExecutionOptions
  ): Promise<ChatCompletionResponse> {
    const endpoint = `${this.baseUrl}/api/chat`;
    await assertSafeEndpointUrlWithDns(endpoint, this.ssrf, this.provider);

    const abort = composeAbortSignal(options?.signal, options?.timeoutMs ?? this.defaultTimeoutMs);
    try {
      if (abort.signal.aborted) {
        throw abort.signal.reason ?? new Error('Request aborted');
      }
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(options?.requestId ? { 'x-request-id': options.requestId } : {}),
        },
        body: JSON.stringify(this.buildPayload(request, false, options)),
        signal: abort.signal,
        redirect: 'error',
      });

      if (!response.ok) {
        const rawBody = await response.text().catch(() => '');
        throw normalizeHttpError(
          this.provider,
          response.status,
          rawBody,
          response.headers.get('retry-after')
        );
      }

      const data = (await response.json()) as OllamaChatChunk;
      if (data.error) {
        throw normalizeHttpError(this.provider, 502, JSON.stringify({ error: data.error }));
      }

      const toolCalls = normalizeOllamaToolCalls(data.message?.tool_calls);
      const promptTokens = data.prompt_eval_count ?? 0;
      const completionTokens = data.eval_count ?? 0;

      return {
        id: `chatcmpl-ollama-${randomUUID()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: options?.responseModelId ?? data.model ?? request.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: data.message?.content ?? null,
              ...(toolCalls ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: mapDoneReason(data.done_reason, Boolean(toolCalls)),
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      };
    } catch (err) {
      throw normalizeFetchError(this.provider, err, {
        callerAborted: abort.isCallerAborted(),
        timedOut: abort.isTimedOut(),
      });
    } finally {
      abort.cleanup();
    }
  }

  async *stream(
    request: ChatCompletionRequest,
    options?: ProviderExecutionOptions
  ): AsyncIterable<ChatCompletionChunk> {
    const endpoint = `${this.baseUrl}/api/chat`;
    await assertSafeEndpointUrlWithDns(endpoint, this.ssrf, this.provider);

    const abort = composeAbortSignal(options?.signal, options?.timeoutMs ?? this.defaultTimeoutMs);
    const completionId = `chatcmpl-ollama-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const responseModel = options?.responseModelId ?? request.model;
    let sentRole = false;

    try {
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(options?.requestId ? { 'x-request-id': options.requestId } : {}),
        },
        body: JSON.stringify(this.buildPayload(request, true, options)),
        signal: abort.signal,
        redirect: 'error',
      });

      if (!response.ok) {
        const rawBody = await response.text().catch(() => '');
        throw normalizeHttpError(
          this.provider,
          response.status,
          rawBody,
          response.headers.get('retry-after')
        );
      }

      if (!response.body) {
        throw new ProviderError({
          code: 'stream_error',
          provider: this.provider,
          httpStatus: 502,
          retryable: true,
          message: 'Ollama returned an empty streaming body.',
        });
      }

      for await (const line of parseNdjsonStream(response.body, abort.signal)) {
        let data: OllamaChatChunk;
        try {
          data = JSON.parse(line) as OllamaChatChunk;
        } catch (parseErr) {
          throw new ProviderError({
            code: 'stream_error',
            provider: this.provider,
            httpStatus: 502,
            retryable: false,
            message: 'Ollama emitted invalid JSON in NDJSON stream.',
            cause: parseErr,
          });
        }

        if (data.error) {
          throw normalizeHttpError(this.provider, 502, line);
        }

        const modelId = options?.responseModelId ?? data.model ?? responseModel;
        const toolCalls = normalizeOllamaToolCalls(data.message?.tool_calls);
        const content = data.message?.content;

        if ((content !== undefined && content.length > 0) || toolCalls) {
          yield {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: modelId,
            choices: [
              {
                index: 0,
                delta: {
                  ...(sentRole ? {} : { role: 'assistant' }),
                  ...(content ? { content } : {}),
                  ...(toolCalls
                    ? {
                        tool_calls: toolCalls.map((tc, idx) => ({
                          index: idx,
                          id: tc.id,
                          type: 'function' as const,
                          function: tc.function,
                        })),
                      }
                    : {}),
                },
                finish_reason: null,
              },
            ],
          };
          sentRole = true;
        }

        if (data.done) {
          const promptTokens = data.prompt_eval_count ?? 0;
          const completionTokens = data.eval_count ?? 0;
          yield {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: modelId,
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: mapDoneReason(data.done_reason, Boolean(toolCalls)),
              },
            ],
            ...(request.stream_options?.include_usage
              ? {
                  usage: {
                    prompt_tokens: promptTokens,
                    completion_tokens: completionTokens,
                    total_tokens: promptTokens + completionTokens,
                  },
                }
              : {}),
          };
        }
      }
    } catch (err) {
      throw normalizeFetchError(this.provider, err, {
        callerAborted: abort.isCallerAborted(),
        timedOut: abort.isTimedOut(),
      });
    } finally {
      abort.cleanup();
    }
  }

  async healthCheck(signal?: AbortSignal): Promise<ProviderHealthStatus> {
    const start = performance.now();
    const endpoint = `${this.baseUrl}/api/tags`;
    const abort = composeAbortSignal(signal, 3_000);
    try {
      await assertSafeEndpointUrlWithDns(endpoint, this.ssrf, this.provider);
      const res = await this.fetchFn(endpoint, {
        method: 'GET',
        signal: abort.signal,
        redirect: 'error',
      });
      const latencyMs = Math.round((performance.now() - start) * 100) / 100;
      if (!res.ok) {
        return {
          provider: this.provider,
          ok: false,
          latencyMs,
          error: `HTTP ${res.status}`,
        };
      }
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      const models = (data.models ?? [])
        .map((m) => m.name)
        .filter((name): name is string => typeof name === 'string' && name.length > 0);
      return {
        provider: this.provider,
        ok: true,
        latencyMs,
        models,
      };
    } catch (err) {
      const latencyMs = Math.round((performance.now() - start) * 100) / 100;
      const normalized = normalizeFetchError(this.provider, err, {
        callerAborted: abort.isCallerAborted(),
        timedOut: abort.isTimedOut(),
      });
      return {
        provider: this.provider,
        ok: false,
        latencyMs,
        error: normalized.message,
      };
    } finally {
      abort.cleanup();
    }
  }
}
