import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ExecutionTier,
  ProviderType,
} from '@arbitergate/contracts';

export type FetchFn = typeof fetch;

export interface ProviderExecutionOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  requestId?: string;
  /** Provider-native model identifier (e.g. "deepseek-chat" rather than "deepseek/deepseek-chat"). */
  modelOverride?: string;
  /** Normalized response model identifier returned to caller (e.g. "deepseek/deepseek-chat"). */
  responseModelId?: string;
  /** Provider-specific pass-through options (ADR-0004). */
  providerOptions?: Record<string, unknown>;
}

export interface ProviderHealthStatus {
  provider: ProviderType;
  ok: boolean;
  latencyMs: number;
  models?: string[];
  error?: string;
}

export interface ProviderAdapter {
  readonly provider: ProviderType;
  readonly name: string;
  readonly execution: ExecutionTier;
  complete(
    request: ChatCompletionRequest,
    options?: ProviderExecutionOptions
  ): Promise<ChatCompletionResponse>;
  stream(
    request: ChatCompletionRequest,
    options?: ProviderExecutionOptions
  ): AsyncIterable<ChatCompletionChunk>;
  healthCheck?(signal?: AbortSignal): Promise<ProviderHealthStatus>;
}
