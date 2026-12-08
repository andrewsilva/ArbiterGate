import type { RoutingDecisionTrace } from '@arbitergate/contracts';
import {
  SpanKind,
  SpanStatusCode,
  context as otelContext,
  trace as otelTrace,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
} from '@opentelemetry/sdk-trace';

export const TRACER_NAME = '@arbitergate/gateway';

export interface GatewayTracerHandle {
  tracer: Tracer;
  provider?: TracerProvider;
  shutdown(): Promise<void>;
}

export function createGatewayTracer(options: {
  serviceVersion?: string;
  otlpEndpoint?: string;
  customExporter?: SpanExporter;
} = {}): GatewayTracerHandle {
  const version = options.serviceVersion ?? '0.1.0';

  if (options.customExporter) {
    const provider = new TracerProvider({
      resource: resourceFromAttributes({
        'service.name': 'arbitergate',
        'service.version': version,
      }),
      spanProcessors: [new SimpleSpanProcessor({ exporter: options.customExporter })],
    });
    return {
      tracer: provider.getTracer(TRACER_NAME, version),
      provider,
      async shutdown() {
        await provider.shutdown();
      },
    };
  }

  if (options.otlpEndpoint) {
    const exporter = new OTLPTraceExporter({
      url: options.otlpEndpoint,
    });
    const provider = new TracerProvider({
      resource: resourceFromAttributes({
        'service.name': 'arbitergate',
        'service.version': version,
      }),
      spanProcessors: [new BatchSpanProcessor({ exporter })],
    });
    return {
      tracer: provider.getTracer(TRACER_NAME, version),
      provider,
      async shutdown() {
        await provider.shutdown();
      },
    };
  }

  return {
    tracer: otelTrace.getTracer(TRACER_NAME, version),
    async shutdown() {
      // No-op when using global/no-op OTel API tracer
    },
  };
}

export function attachRoutingTraceAttributes(span: Span, trace: RoutingDecisionTrace): void {
  span.setAttributes({
    'arbitergate.routing.decision_id': trace.decisionId,
    'arbitergate.routing.strategy': trace.strategy,
    'arbitergate.routing.decision_latency_ms': trace.decisionLatencyMs,
    'arbitergate.routing.applied_policies_count': trace.appliedPolicies.length,
    'arbitergate.routing.eliminated_count': trace.eliminatedCandidates.length,
    'arbitergate.routing.fallback_candidates_count': trace.fallbackOrder.length,
    ...(trace.sensitivity ? { 'arbitergate.routing.sensitivity': trace.sensitivity } : {}),
    ...(trace.taskCategory ? { 'arbitergate.routing.task_category': trace.taskCategory } : {}),
    ...(trace.selected
      ? {
          'gen_ai.system': trace.selected.provider,
          'gen_ai.request.model': trace.selected.modelId,
          'arbitergate.routing.execution': trace.selected.execution,
          'arbitergate.routing.estimated_cost_usd': trace.selected.estimatedCostUsd,
        }
      : {}),
    ...(trace.evaluationProfileVersion
      ? { 'arbitergate.routing.eval_profile_version': trace.evaluationProfileVersion }
      : {}),
  });
}

export function startInferenceSpans(
  tracer: Tracer,
  meta: { requestId: string; projectId: string; requestedModel: string; stream: boolean }
): {
  rootSpan: Span;
  startUpstreamSpan(modelId: string, provider: string): Span;
  endRootOk(metrics: {
    gatewayOverheadMs: number;
    upstreamLatencyMs: number;
    ttftMs?: number;
    executedModelId: string;
    executedProvider: string;
    attempts: number;
    fallbackUsed: boolean;
    promptTokens?: number;
    completionTokens?: number;
    costUsd?: number;
  }): void;
  endRootError(code: string, message: string, gatewayOverheadMs?: number): void;
} {
  const rootSpan = tracer.startSpan('arbitergate.chat_completions', {
    kind: SpanKind.SERVER,
    attributes: {
      'arbitergate.request_id': meta.requestId,
      'arbitergate.project_id': meta.projectId,
      'arbitergate.streaming': meta.stream,
      'gen_ai.operation.name': 'chat',
      'gen_ai.request.model': meta.requestedModel,
    },
  });

  const rootCtx = otelTrace.setSpan(otelContext.active(), rootSpan);

  return {
    rootSpan,
    startUpstreamSpan(modelId: string, provider: string): Span {
      return tracer.startSpan(
        'gen_ai.chat',
        {
          kind: SpanKind.CLIENT,
          attributes: {
            'gen_ai.operation.name': 'chat',
            'gen_ai.system': provider,
            'gen_ai.request.model': modelId,
          },
        },
        rootCtx
      );
    },
    endRootOk(metrics): void {
      rootSpan.setAttributes({
        'arbitergate.gateway_overhead_ms': metrics.gatewayOverheadMs,
        'arbitergate.upstream_latency_ms': metrics.upstreamLatencyMs,
        ...(metrics.ttftMs !== undefined ? { 'arbitergate.ttft_ms': metrics.ttftMs } : {}),
        'gen_ai.system': metrics.executedProvider,
        'gen_ai.response.model': metrics.executedModelId,
        'arbitergate.routing.attempts': metrics.attempts,
        'arbitergate.routing.fallback_used': metrics.fallbackUsed,
        ...(metrics.promptTokens !== undefined
          ? { 'gen_ai.usage.input_tokens': metrics.promptTokens }
          : {}),
        ...(metrics.completionTokens !== undefined
          ? { 'gen_ai.usage.output_tokens': metrics.completionTokens }
          : {}),
        ...(metrics.costUsd !== undefined
          ? { 'arbitergate.usage.cost_usd': metrics.costUsd }
          : {}),
      });
      rootSpan.setStatus({ code: SpanStatusCode.OK });
      rootSpan.end();
    },
    endRootError(code: string, message: string, gatewayOverheadMs?: number): void {
      if (gatewayOverheadMs !== undefined) {
        rootSpan.setAttribute('arbitergate.gateway_overhead_ms', gatewayOverheadMs);
      }
      rootSpan.setAttribute('error.type', code);
      rootSpan.setStatus({ code: SpanStatusCode.ERROR, message });
      rootSpan.end();
    },
  };
}
