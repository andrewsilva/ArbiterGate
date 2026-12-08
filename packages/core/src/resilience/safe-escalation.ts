import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  EscalationSummary,
  EscalationTrigger,
  ModelDescriptor,
} from '@arbitergate/contracts';

export interface EscalationValidationResult {
  shouldEscalate: boolean;
  trigger?: EscalationTrigger;
  reason?: string;
}

export interface EscalationPolicyOptions {
  enabled?: boolean;
  /** Maximum number of escalation hops (ADR-0005 default: 1). */
  maxHops?: number;
  /** Escalate when finish_reason === 'length' (default: true). */
  escalateOnLengthTruncation?: boolean;
  /** Minimum remaining request deadline required to attempt escalation (ms). */
  minRemainingDeadlineMs?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Deterministic, verifiable response validator (ADR-0005).
 * NEVER uses LLM self-confidence — only verifiable structural & contract failures.
 */
export function validateCompletionForEscalation(
  request: ChatCompletionRequest,
  response: ChatCompletionResponse,
  options?: { escalateOnLengthTruncation?: boolean }
): EscalationValidationResult {
  const escalateOnLength = options?.escalateOnLengthTruncation ?? true;
  const choice = response.choices[0];
  if (!choice) {
    return {
      shouldEscalate: true,
      trigger: 'empty_response',
      reason: 'Provider returned zero choices.',
    };
  }

  const content = choice.message.content ?? '';
  const toolCalls = choice.message.tool_calls ?? [];

  // 1. Validate tool call names and JSON arguments when tool calls are emitted
  if (toolCalls.length > 0) {
    const declaredToolNames = new Set(
      (request.tools ?? []).map((t) => t.function.name)
    );

    for (const tc of toolCalls) {
      if (declaredToolNames.size > 0 && !declaredToolNames.has(tc.function.name)) {
        return {
          shouldEscalate: true,
          trigger: 'invalid_tool_call',
          reason: `Model invoked undeclared tool "${tc.function.name}".`,
        };
      }
      try {
        const parsedArgs: unknown = JSON.parse(tc.function.arguments);
        if (!isPlainRecord(parsedArgs)) {
          return {
            shouldEscalate: true,
            trigger: 'invalid_tool_call',
            reason: `Tool "${tc.function.name}" arguments did not parse to a JSON object.`,
          };
        }
      } catch {
        return {
          shouldEscalate: true,
          trigger: 'invalid_tool_call',
          reason: `Tool "${tc.function.name}" emitted malformed JSON arguments.`,
        };
      }
    }
  }

  // 2. Empty assistant response (no text and no tool calls)
  if (content.trim().length === 0 && toolCalls.length === 0 && choice.finish_reason !== 'content_filter') {
    return {
      shouldEscalate: true,
      trigger: 'empty_response',
      reason: 'Model returned empty content with no tool calls.',
    };
  }

  // 3. Structured output JSON / JSON Schema validation
  const formatType = request.response_format?.type;
  if (formatType === 'json_object' || formatType === 'json_schema') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return {
        shouldEscalate: true,
        trigger: 'invalid_json',
        reason: `Response failed JSON.parse() for response_format="${formatType}".`,
      };
    }

    if (!isPlainRecord(parsed)) {
      return {
        shouldEscalate: true,
        trigger: 'schema_mismatch',
        reason: `Expected JSON object for response_format="${formatType}".`,
      };
    }

    if (formatType === 'json_schema') {
      const schema = request.response_format?.json_schema?.schema;
      if (schema && Array.isArray(schema['required'])) {
        const missingKeys = schema['required'].filter(
          (k): k is string => typeof k === 'string' && !(k in parsed)
        );
        if (missingKeys.length > 0) {
          return {
            shouldEscalate: true,
            trigger: 'schema_mismatch',
            reason: `JSON schema missing required fields: ${missingKeys.join(', ')}.`,
          };
        }
      }
    }
  }

  // 4. Truncated output check
  if (escalateOnLength && choice.finish_reason === 'length') {
    return {
      shouldEscalate: true,
      trigger: 'length_truncation',
      reason: 'Model response terminated with finish_reason="length".',
    };
  }

  return { shouldEscalate: false };
}

/**
 * Selects the strongest policy-compliant escalation target strictly from surviving
 * `fallbackModels` (which have already passed all hard_constraint policies — ADR-0005).
 */
export function selectEscalationTarget(
  currentModel: ModelDescriptor,
  policyCompliantFallbacks: readonly ModelDescriptor[],
  attemptedModelIds: ReadonlySet<string>
): ModelDescriptor | undefined {
  const remaining = policyCompliantFallbacks.filter(
    (m) => m.id !== currentModel.id && !attemptedModelIds.has(m.id)
  );
  if (remaining.length === 0) {
    return undefined;
  }

  // Prefer higher-priority / stronger capability tier surviving models for escalation
  return [...remaining].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (b.capabilities.contextWindow !== a.capabilities.contextWindow) {
      return b.capabilities.contextWindow - a.capabilities.contextWindow;
    }
    return a.id.localeCompare(b.id);
  })[0];
}

export interface SafeEscalationExecutionInput {
  request: ChatCompletionRequest;
  initialModel: ModelDescriptor;
  initialResponse: ChatCompletionResponse;
  /** Strictly policy-compliant fallback models from RoutingDecisionResult. */
  policyCompliantFallbacks: readonly ModelDescriptor[];
  policy?: EscalationPolicyOptions;
  deadlineAtMs?: number;
  nowMs?: () => number;
  /** Optional budget check before invoking an escalation hop. */
  canAffordEscalation?: (targetModel: ModelDescriptor) => Promise<boolean> | boolean;
  /** Executes the escalated buffered completion against targetModel. */
  executeModel: (targetModel: ModelDescriptor) => Promise<ChatCompletionResponse>;
}

export interface SafeEscalationExecutionOutput {
  response: ChatCompletionResponse;
  finalModel: ModelDescriptor;
  summary: EscalationSummary;
}

/**
 * Verifiable Safe Model Escalation Controller (ADR-0005).
 *
 * Invariants:
 * 1. Buffered-only (returns immediately untouched when request.stream === true).
 * 2. Triggered strictly by deterministic validators (never LLM self-confidence).
 * 3. Only selects targets from policyCompliantFallbacks (never weakens hard_constraint).
 * 4. Bounded by maxHops (default 1), remaining request deadline, and budget approval.
 * 5. Fail-safe: if escalation target fails or is unaffordable, returns the best available response cleanly.
 */
export async function executeWithSafeEscalation(
  input: SafeEscalationExecutionInput
): Promise<SafeEscalationExecutionOutput> {
  const enabled = input.policy?.enabled ?? true;
  const maxHops = Math.max(0, input.policy?.maxHops ?? 1);
  const minRemainingMs = input.policy?.minRemainingDeadlineMs ?? 250;
  const nowMs = input.nowMs ?? (() => performance.now());

  if (!enabled || maxHops === 0 || input.request.stream === true) {
    return {
      response: input.initialResponse,
      finalModel: input.initialModel,
      summary: {
        escalated: false,
        hops: 0,
        initialModelId: input.initialModel.id,
        finalModelId: input.initialModel.id,
      },
    };
  }

  let currentModel = input.initialModel;
  let currentResponse = input.initialResponse;
  const attempted = new Set<string>([input.initialModel.id]);
  let hops = 0;
  let lastTrigger: EscalationTrigger | undefined;
  let lastReason: string | undefined;

  while (hops < maxHops) {
    const validation = validateCompletionForEscalation(input.request, currentResponse, {
      ...(input.policy?.escalateOnLengthTruncation !== undefined
        ? { escalateOnLengthTruncation: input.policy.escalateOnLengthTruncation }
        : {}),
    });

    if (!validation.shouldEscalate || !validation.trigger) {
      break;
    }

    if (input.deadlineAtMs !== undefined && input.deadlineAtMs - nowMs() < minRemainingMs) {
      lastReason = `${validation.reason ?? 'Validation failed'} (escalation skipped: deadline exhausted)`;
      break;
    }

    const target = selectEscalationTarget(
      currentModel,
      input.policyCompliantFallbacks,
      attempted
    );
    if (!target) {
      lastReason = `${validation.reason ?? 'Validation failed'} (no policy-compliant escalation target)`;
      break;
    }

    if (input.canAffordEscalation) {
      const affordable = await input.canAffordEscalation(target);
      if (!affordable) {
        lastReason = `${validation.reason ?? 'Validation failed'} (escalation skipped: budget exceeded)`;
        break;
      }
    }

    attempted.add(target.id);
    try {
      const escalatedResponse = await input.executeModel(target);
      hops++;
      lastTrigger = validation.trigger;
      lastReason = validation.reason;
      currentModel = target;
      currentResponse = escalatedResponse;
    } catch {
      lastReason = `${validation.reason ?? 'Validation failed'} (escalation target "${target.id}" failed)`;
      break;
    }
  }

  return {
    response: currentResponse,
    finalModel: currentModel,
    summary: {
      escalated: hops > 0,
      hops,
      ...(lastTrigger ? { trigger: lastTrigger } : {}),
      initialModelId: input.initialModel.id,
      finalModelId: currentModel.id,
      ...(lastReason ? { reason: lastReason } : {}),
    },
  };
}
