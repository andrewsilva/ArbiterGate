import type { TelemetryEvent, TelemetrySinkPort } from '@arbitergate/core';
import { redactEdgeText, type CaptureMode } from './redaction.js';

export interface EvalLoomSpanPayload {
  traceId: string;
  spanId: string;
  name: string;
  timestamp: string;
  durationMs: number;
  status: 'ok' | 'error';
  captureMode: CaptureMode;
  attributes: Record<string, string | number | boolean>;
}

/**
 * Optional structural interface matching `@evalloom/sdk` client style
 * so users who install `@evalloom/sdk` can inject it directly without coupling core runtime.
 */
export interface EvalLoomSdkClientLike {
  exportSpans(spans: EvalLoomSpanPayload[]): Promise<void>;
}

export interface EvalLoomTelemetrySinkOptions {
  endpoint?: string;
  apiKey?: string;
  projectId?: string;
  captureMode?: CaptureMode;
  maxQueueSize?: number;
  batchSize?: number;
  flushIntervalMs?: number;
  flushTimeoutMs?: number;
  sdkClient?: EvalLoomSdkClientLike;
  fetchFn?: typeof fetch;
}

export interface EvalLoomSinkStats {
  enqueued: number;
  exported: number;
  dropped: number;
  failedFlushes: number;
  pendingQueueSize: number;
}

export function mapTelemetryEventToEvalLoomSpan(
  event: TelemetryEvent,
  captureMode: CaptureMode = 'redacted'
): EvalLoomSpanPayload {
  const attributes: Record<string, string | number | boolean> = {
    'arbitergate.request_id': event.requestId,
    'arbitergate.project_id': event.projectId,
    'arbitergate.routing.decision_id': event.trace.decisionId,
    'arbitergate.routing.strategy': event.trace.strategy,
    'arbitergate.routing.decision_latency_ms': event.trace.decisionLatencyMs,
    'arbitergate.routing.applied_policies_count': event.trace.appliedPolicies.length,
    'arbitergate.routing.eliminated_count': event.trace.eliminatedCandidates.length,
    'arbitergate.routing.fallback_candidates_count': event.trace.fallbackOrder.length,
    'arbitergate.gateway_overhead_ms': event.gatewayOverheadMs ?? 0,
    'arbitergate.upstream_latency_ms': event.upstreamLatencyMs ?? event.totalLatencyMs,
    'arbitergate.streaming': event.stream ?? false,
    'gen_ai.operation.name': 'chat',
  };

  if (event.executedProvider ?? event.trace.selected?.provider) {
    attributes['gen_ai.system'] = event.executedProvider ?? event.trace.selected!.provider;
  }
  if (event.executedModelId ?? event.trace.selected?.modelId) {
    attributes['gen_ai.response.model'] = event.executedModelId ?? event.trace.selected!.modelId;
  }
  if (event.trace.selected?.execution) {
    attributes['arbitergate.routing.execution'] = event.trace.selected.execution;
  }
  if (event.trace.sensitivity) {
    attributes['arbitergate.routing.sensitivity'] = event.trace.sensitivity;
  }
  if (event.trace.taskCategory) {
    attributes['arbitergate.routing.task_category'] = event.trace.taskCategory;
  }
  if (event.trace.evaluationProfileVersion) {
    attributes['arbitergate.routing.eval_profile_version'] = event.trace.evaluationProfileVersion;
  }
  if (event.ttftMs !== undefined) {
    attributes['arbitergate.ttft_ms'] = event.ttftMs;
  }
  if (event.attempts !== undefined) {
    attributes['arbitergate.routing.attempts'] = event.attempts;
  }
  if (event.fallbackUsed !== undefined) {
    attributes['arbitergate.routing.fallback_used'] = event.fallbackUsed;
  }
  if (event.promptTokens !== undefined) {
    attributes['gen_ai.usage.input_tokens'] = event.promptTokens;
  }
  if (event.completionTokens !== undefined) {
    attributes['gen_ai.usage.output_tokens'] = event.completionTokens;
  }
  if (event.estimatedCostUsd !== undefined) {
    attributes['arbitergate.usage.cost_usd'] = event.estimatedCostUsd;
  }
  if (event.errorCode) {
    attributes['error.type'] = redactEdgeText(event.errorCode);
  }

  return {
    traceId: event.requestId,
    spanId: event.trace.decisionId,
    name: 'arbitergate.chat_completions',
    timestamp: event.trace.timestamp,
    durationMs: event.totalLatencyMs,
    status: event.status,
    captureMode,
    attributes,
  };
}

/**
 * Optional fail-open EvalLoom TelemetrySinkPort (ADR-0006 & Threat Model T-09).
 * Uses a bounded in-memory queue and async non-blocking flushes.
 * EvalLoom outages, timeouts, or network errors NEVER fail or slow down live inference.
 */
export class EvalLoomTelemetrySink implements TelemetrySinkPort {
  private readonly endpoint?: string;
  private readonly apiKey?: string;
  private readonly projectId?: string;
  private readonly captureMode: CaptureMode;
  private readonly maxQueueSize: number;
  private readonly batchSize: number;
  private readonly flushTimeoutMs: number;
  private readonly sdkClient?: EvalLoomSdkClientLike;
  private readonly fetchFn: typeof fetch;
  private readonly queue: EvalLoomSpanPayload[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private activeFlush?: Promise<void>;

  private enqueued = 0;
  private exported = 0;
  private dropped = 0;
  private failedFlushes = 0;

  constructor(options: EvalLoomTelemetrySinkOptions) {
    this.endpoint = options.endpoint?.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.projectId = options.projectId;
    this.captureMode = options.captureMode ?? 'redacted';
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? 500);
    this.batchSize = Math.max(1, options.batchSize ?? 25);
    this.flushTimeoutMs = Math.max(100, options.flushTimeoutMs ?? 2_000);
    this.sdkClient = options.sdkClient;
    this.fetchFn = options.fetchFn ?? fetch;

    if (options.flushIntervalMs && options.flushIntervalMs > 0) {
      this.timer = setInterval(() => {
        void this.flush();
      }, options.flushIntervalMs);
      this.timer.unref?.();
    }
  }

  emit(event: TelemetryEvent): void {
    try {
      const span = mapTelemetryEventToEvalLoomSpan(event, this.captureMode);
      if (this.queue.length >= this.maxQueueSize) {
        this.queue.shift();
        this.dropped++;
      }
      this.queue.push(span);
      this.enqueued++;

      if (this.queue.length >= this.batchSize) {
        void this.flush();
      }
    } catch {
      this.dropped++;
    }
  }

  async flush(): Promise<void> {
    if (this.activeFlush) {
      await this.activeFlush;
      if (this.queue.length === 0) {
        return;
      }
    }
    if (this.queue.length === 0) {
      return;
    }
    const run = this.drainQueue();
    this.activeFlush = run;
    try {
      await run;
    } finally {
      if (this.activeFlush === run) {
        this.activeFlush = undefined;
      }
    }
  }

  private async drainQueue(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.batchSize);
      const ok = await this.deliverBatchFailOpen(batch);
      if (ok) {
        this.exported += batch.length;
      } else {
        this.failedFlushes++;
        this.dropped += batch.length;
        break; // Stop draining on upstream failure so we don't spin
      }
    }
  }

  private async deliverBatchFailOpen(batch: EvalLoomSpanPayload[]): Promise<boolean> {
    if (this.sdkClient) {
      try {
        await this.sdkClient.exportSpans(batch);
        return true;
      } catch {
        return false;
      }
    }

    if (!this.endpoint) {
      return false;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.flushTimeoutMs);
    try {
      const url = this.projectId
        ? `${this.endpoint}/v1/projects/${encodeURIComponent(this.projectId)}/traces`
        : `${this.endpoint}/v1/traces`;
      const response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify({
          source: 'arbitergate',
          captureMode: this.captureMode,
          spans: batch,
        }),
        signal: controller.signal,
        redirect: 'error',
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  getStats(): EvalLoomSinkStats {
    return {
      enqueued: this.enqueued,
      exported: this.exported,
      dropped: this.dropped,
      failedFlushes: this.failedFlushes,
      pendingQueueSize: this.queue.length,
    };
  }

  async shutdown(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.flush().catch(() => undefined);
  }
}
