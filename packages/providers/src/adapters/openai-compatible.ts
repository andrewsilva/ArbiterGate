import {
  ChatCompletionChunkSchema,
  ChatCompletionResponseSchema,
  type ChatCompletionChunk,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ExecutionTier,
  type ProviderType,
} from '@arbitergate/contracts';
import { ProviderError, normalizeFetchError, normalizeHttpError } from '../errors.js';
import { assertSafeEndpointUrlWithDns, type SsrfGuardOptions } from '../ssrf-guard.js';
import { composeAbortSignal, parseSseStream } from '../stream-parsers.js';
import type { FetchFn, ProviderAdapter, ProviderExecutionOptions, ProviderHealthStatus } from '../types.js';

export interface OpenAICompatibleAdapterConfig {
  provider: ProviderType;
  name?: string;
  execution?: ExecutionTier;
  baseUrl: string;
  apiKey?: string;
  defaultHeaders?: Record<string, string>;
  defaultTimeoutMs?: number;
  ssrf?: SsrfGuardOptions;
  fetchFn?: FetchFn;
}

function joinBaseUrl(baseUrl: string, path: string): string {
  const trimmedBase = baseUrl.replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${trimmedBase}${normalizedPath}`;
}

export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly provider: ProviderType;
  readonly name: string;
  readonly execution: ExecutionTier;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly defaultHeaders: Record<string, string>;
  private readonly defaultTimeoutMs: number;
  private readonly ssrf: SsrfGuardOptions;
  private readonly fetchFn: FetchFn;

  constructor(config: OpenAICompatibleAdapterConfig) {
    this.provider = config.provider;
    this.name = config.name ?? config.provider;
    this.execution = config.execution ?? 'cloud';
    this.baseUrl = config.baseUrl;
    this.apiKey = config.apiKey;
    this.defaultHeaders = config.defaultHeaders ?? {};
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? 60_000;
    this.ssrf = config.ssrf ?? {};
    this.fetchFn = config.fetchFn ?? fetch;
  }

  private buildHeaders(requestId?: string): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...this.defaultHeaders,
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      ...(requestId ? { 'x-request-id': requestId } : {}),
    };
  }

  private buildPayload(
    request: ChatCompletionRequest,
    stream: boolean,
    options?: ProviderExecutionOptions
  ): Record<string, unknown> {
    const { x_arbiter, ...openAiFields } = request;
    const mergedProviderOptions = {
      ...(x_arbiter?.providerOptions ?? {}),
      ...(options?.providerOptions ?? {}),
    };

    return {
      ...openAiFields,
      model: options?.modelOverride ?? request.model,
      stream,
      ...mergedProviderOptions,
    };
  }

  async complete(
    request: ChatCompletionRequest,
    options?: ProviderExecutionOptions
  ): Promise<ChatCompletionResponse> {
    const endpoint = joinBaseUrl(this.baseUrl, '/chat/completions');
    await assertSafeEndpointUrlWithDns(endpoint, this.ssrf, this.provider);

    const abort = composeAbortSignal(options?.signal, options?.timeoutMs ?? this.defaultTimeoutMs);
    try {
      if (abort.signal.aborted) {
        throw abort.signal.reason ?? new Error('Request aborted');
      }
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: this.buildHeaders(options?.requestId),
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

      const json = (await response.json()) as unknown;
      const parsed = ChatCompletionResponseSchema.safeParse(json);
      if (!parsed.success) {
        throw new ProviderError({
          code: 'upstream_5xx',
          provider: this.provider,
          httpStatus: 502,
          retryable: false,
          message: `Provider "${this.provider}" returned a malformed chat completion response.`,
        });
      }

      return {
        ...parsed.data,
        model: options?.responseModelId ?? parsed.data.model,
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
    const endpoint = joinBaseUrl(this.baseUrl, '/chat/completions');
    await assertSafeEndpointUrlWithDns(endpoint, this.ssrf, this.provider);

    const abort = composeAbortSignal(options?.signal, options?.timeoutMs ?? this.defaultTimeoutMs);
    try {
      if (abort.signal.aborted) {
        throw abort.signal.reason ?? new Error('Request aborted');
      }
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          ...this.buildHeaders(options?.requestId),
          accept: 'text/event-stream',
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
          message: `Provider "${this.provider}" returned an empty streaming body.`,
        });
      }

      for await (const sse of parseSseStream(response.body, abort.signal)) {
        const trimmed = sse.data.trim();
        if (!trimmed || trimmed === '[DONE]') {
          continue;
        }

        let payload: unknown;
        try {
          payload = JSON.parse(trimmed);
        } catch (parseErr) {
          throw new ProviderError({
            code: 'stream_error',
            provider: this.provider,
            httpStatus: 502,
            retryable: false,
            message: `Provider "${this.provider}" emitted invalid JSON inside SSE stream.`,
            cause: parseErr,
          });
        }

        if (
          typeof payload === 'object' &&
          payload !== null &&
          'error' in payload &&
          (payload as Record<string, unknown>)['error'] !== undefined
        ) {
          throw normalizeHttpError(this.provider, 502, trimmed);
        }

        const parsed = ChatCompletionChunkSchema.safeParse(payload);
        if (!parsed.success) {
          throw new ProviderError({
            code: 'stream_error',
            provider: this.provider,
            httpStatus: 502,
            retryable: false,
            message: `Provider "${this.provider}" emitted a malformed SSE chunk.`,
          });
        }

        yield {
          ...parsed.data,
          model: options?.responseModelId ?? parsed.data.model,
        };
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
    const endpoint = joinBaseUrl(this.baseUrl, '/models');
    const abort = composeAbortSignal(signal, 5_000);
    try {
      await assertSafeEndpointUrlWithDns(endpoint, this.ssrf, this.provider);
      const res = await this.fetchFn(endpoint, {
        method: 'GET',
        headers: this.buildHeaders(),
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
      return { provider: this.provider, ok: true, latencyMs };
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

export function createOpenAIAdapter(
  config: Omit<OpenAICompatibleAdapterConfig, 'provider' | 'baseUrl'> & { baseUrl?: string }
): OpenAICompatibleAdapter {
  return new OpenAICompatibleAdapter({
    ...config,
    provider: 'openai',
    baseUrl: config.baseUrl ?? 'https://api.openai.com/v1',
    execution: config.execution ?? 'cloud',
  });
}

export function createDeepSeekAdapter(
  config: Omit<OpenAICompatibleAdapterConfig, 'provider' | 'baseUrl'> & { baseUrl?: string }
): OpenAICompatibleAdapter {
  return new OpenAICompatibleAdapter({
    ...config,
    provider: 'deepseek',
    baseUrl: config.baseUrl ?? 'https://api.deepseek.com/v1',
    execution: config.execution ?? 'cloud',
  });
}
