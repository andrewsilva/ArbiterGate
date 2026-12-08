import {
  ChatCompletionRequestSchema,
  type ChatCompletionRequest,
  type DataSensitivity,
  type RoutingStrategy,
  type TaskCategory,
} from '@arbitergate/contracts';

export interface TrustedRequestContext {
  requestId: string;
  projectId: string;
  environment?: string;
  /** Trusted HTTP header overrides (take precedence over untrusted body hints). */
  sensitivity?: DataSensitivity;
  taskCategory?: TaskCategory;
  strategy?: RoutingStrategy;
  explain?: boolean;
  maxCostUsd?: number;
  maxLatencyMs?: number;
  /** Optional simulation override marking specific models unavailable/circuit-open. */
  unavailableModels?: string[];
}

export interface NormalizedInferenceRequest {
  requestId: string;
  projectId: string;
  environment: string;
  requestedModel: string;
  request: ChatCompletionRequest;
  sensitivity?: DataSensitivity;
  taskCategory?: TaskCategory;
  explicitStrategy?: RoutingStrategy;
  explain: boolean;
  maxCostUsd?: number;
  maxLatencyMs?: number;
  requiresStreaming: boolean;
  requiresToolCalling: boolean;
  requiresStructuredOutput: boolean;
  requiresVision: boolean;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  unavailableModels: Set<string>;
}

const SENSITIVITY_RANK: Record<DataSensitivity, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

function mostRestrictiveSensitivity(
  trusted?: DataSensitivity,
  bodyHint?: DataSensitivity
): DataSensitivity | undefined {
  if (!trusted) return bodyHint;
  if (!bodyHint) return trusted;
  return SENSITIVITY_RANK[trusted] >= SENSITIVITY_RANK[bodyHint] ? trusted : bodyHint;
}

function estimateInputTokens(request: ChatCompletionRequest): number {
  let chars = 0;
  for (const msg of request.messages) {
    if (typeof msg.content === 'string') {
      chars += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === 'text') {
          chars += part.text.length;
        } else {
          chars += 256; // Conservative placeholder for image input
        }
      }
    }
    if ('tool_calls' in msg && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        chars += tc.function.name.length + tc.function.arguments.length;
      }
    }
  }
  if (request.tools) {
    chars += JSON.stringify(request.tools).length;
  }
  return Math.max(1, Math.ceil(chars / 4) + request.messages.length * 4);
}

function hasImageContent(request: ChatCompletionRequest): boolean {
  for (const msg of request.messages) {
    if (Array.isArray(msg.content)) {
      if (msg.content.some((part) => part.type === 'image_url')) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Stage 1: Validate & Normalize Request.
 * Structural capability signals come strictly from typed API fields; governance signals come
 * strictly from authenticated context / trusted headers (never parsed from prompt text — T-02).
 */
export function normalizeInferenceRequest(
  rawRequest: ChatCompletionRequest,
  context: TrustedRequestContext
): NormalizedInferenceRequest {
  const request = ChatCompletionRequestSchema.parse(rawRequest);
  const hints = request.x_arbiter;

  const sensitivity = mostRestrictiveSensitivity(context.sensitivity, hints?.sensitivity);
  const taskCategory = context.taskCategory ?? hints?.task;
  const explicitStrategy = context.strategy ?? hints?.strategy;
  const explain = context.explain ?? hints?.explain ?? false;

  const maxCostUsd =
    context.maxCostUsd !== undefined && hints?.maxCostUsd !== undefined
      ? Math.min(context.maxCostUsd, hints.maxCostUsd)
      : (context.maxCostUsd ?? hints?.maxCostUsd);

  const maxLatencyMs =
    context.maxLatencyMs !== undefined && hints?.maxLatencyMs !== undefined
      ? Math.min(context.maxLatencyMs, hints.maxLatencyMs)
      : (context.maxLatencyMs ?? hints?.maxLatencyMs);

  const estimatedInputTokens = estimateInputTokens(request);
  const estimatedOutputTokens = request.max_completion_tokens ?? request.max_tokens ?? 512;

  return {
    requestId: context.requestId,
    projectId: context.projectId,
    environment: context.environment ?? 'production',
    requestedModel: request.model,
    request,
    ...(sensitivity !== undefined ? { sensitivity } : {}),
    ...(taskCategory !== undefined ? { taskCategory } : {}),
    ...(explicitStrategy !== undefined ? { explicitStrategy } : {}),
    explain,
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(maxLatencyMs !== undefined ? { maxLatencyMs } : {}),
    requiresStreaming: request.stream === true,
    requiresToolCalling: Boolean(request.tools && request.tools.length > 0),
    requiresStructuredOutput:
      request.response_format?.type === 'json_object' ||
      request.response_format?.type === 'json_schema',
    requiresVision: hasImageContent(request),
    estimatedInputTokens,
    estimatedOutputTokens,
    unavailableModels: new Set(context.unavailableModels ?? []),
  };
}
