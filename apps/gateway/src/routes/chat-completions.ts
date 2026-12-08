import {
  ArbiterHeadersSchema,
  ChatCompletionRequestSchema,
  ChatCompletionResponseSchema,
  OpenAIErrorResponseSchema,
  RoutingDecisionTraceSchema,
  type ChatCompletionChunk,
  type OpenAIErrorResponse,
} from '@arbitergate/contracts';
import {
  executeWithSafeEscalation,
  type BudgetStorePort,
  type EscalationPolicyOptions,
  type RateLimiterPort,
  type ResilientExecutor,
  type ResponseCachePort,
  type RoutingEngine,
  type TelemetryEvent,
  type TelemetrySinkPort,
} from '@arbitergate/core';
import { ProviderError, redactSecrets } from '@arbitergate/providers';
import { SpanStatusCode, type Tracer } from '@opentelemetry/api';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { ModelCatalog } from '../services/model-catalog.js';
import { attachRoutingTraceAttributes, startInferenceSpans } from '../telemetry/otel.js';

const RoutingErrorResponseSchema = OpenAIErrorResponseSchema.extend({
  x_arbiter: RoutingDecisionTraceSchema.optional(),
});

function roundMs(value: number): number {
  return Math.round(Math.max(0, value) * 100) / 100;
}

function formatSseErrorEvent(err: unknown): string {
  let payload: OpenAIErrorResponse;
  if (err instanceof ProviderError) {
    payload = err.toOpenAIError();
  } else {
    const message =
      err instanceof Error ? redactSecrets(err.message) : 'Unexpected streaming failure.';
    payload = {
      error: {
        message,
        type: 'server_error',
        param: null,
        code: 'stream_error',
      },
    };
  }
  return `event: error\ndata: ${JSON.stringify(payload)}\n\n`;
}

function emitTelemetryFailOpen(
  sink: TelemetrySinkPort | undefined,
  event: TelemetryEvent,
  onEvent?: (event: TelemetryEvent) => void
): void {
  if (onEvent) {
    try {
      onEvent(event);
    } catch {
      // Never affect live inference
    }
  }
  if (!sink) return;
  try {
    void Promise.resolve(sink.emit(event)).catch(() => undefined);
  } catch {
    // Threat Model T-09: telemetry failures MUST NEVER affect live inference
  }
}

export interface ChatCompletionsRouteOptions {
  upstreamTimeoutMs: number;
  environment: string;
  rateLimitRpm: number;
  rateLimiter: RateLimiterPort;
  budgetStore: BudgetStorePort;
  executor: ResilientExecutor;
  tracer: Tracer;
  telemetrySink?: TelemetrySinkPort;
  responseCache?: ResponseCachePort;
  escalationPolicy?: EscalationPolicyOptions;
  onTelemetryEvent?: (event: TelemetryEvent) => void;
}

export function registerChatCompletionsRoutes(
  app: FastifyInstance,
  catalog: ModelCatalog,
  routingEngine: RoutingEngine,
  options: ChatCompletionsRouteOptions
): void {
  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.post(
    '/v1/chat/completions',
    {
      schema: {
        tags: ['Data Plane'],
        summary: 'Create chat completion (OpenAI-compatible, policy-routed, resilient buffered and SSE streaming)',
        security: [{ bearerAuth: [] }],
        body: ChatCompletionRequestSchema,
        response: {
          200: ChatCompletionResponseSchema,
          400: RoutingErrorResponseSchema,
          401: OpenAIErrorResponseSchema,
          402: RoutingErrorResponseSchema,
          404: RoutingErrorResponseSchema,
          422: RoutingErrorResponseSchema,
          429: OpenAIErrorResponseSchema,
          502: OpenAIErrorResponseSchema,
          503: RoutingErrorResponseSchema,
          504: OpenAIErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const startNs = performance.now();
      const body = request.body;
      const projectId = request.authContext?.projectId ?? 'default';
      const keyId = request.authContext?.keyId ?? 'anonymous';

      const spans = startInferenceSpans(options.tracer, {
        requestId: request.id,
        projectId,
        requestedModel: body.model,
        stream: body.stream === true,
      });

      // Per-project/key rate limit (Threat Model §3 & T-07)
      const rateCheck = await options.rateLimiter.checkAndConsume({
        key: `${projectId}:${keyId}`,
        limit: options.rateLimitRpm,
        windowMs: 60_000,
      });
      reply.header('x-ratelimit-remaining', String(rateCheck.remaining));
      if (!rateCheck.allowed) {
        if (rateCheck.retryAfterMs !== undefined) {
          reply.header('retry-after', String(Math.ceil(rateCheck.retryAfterMs / 1000)));
        }
        spans.endRootError('rate_limit_exceeded', 'Rate limit exceeded', roundMs(performance.now() - startNs));
        return reply.status(429).send({
          error: {
            message: 'Rate limit exceeded for this API key.',
            type: 'rate_limit_error',
            param: null,
            code: 'rate_limit_exceeded',
          },
        });
      }

      // Validate trusted ArbiterGate routing hint headers (never parsed from prompt text — T-02)
      const parsedHeaders = ArbiterHeadersSchema.safeParse({
        'x-arbiter-task': request.headers['x-arbiter-task'],
        'x-arbiter-sensitivity': request.headers['x-arbiter-sensitivity'],
        'x-arbiter-strategy': request.headers['x-arbiter-strategy'],
        'x-arbiter-explain': request.headers['x-arbiter-explain'],
      });
      if (!parsedHeaders.success) {
        spans.endRootError('invalid_header', 'Invalid x-arbiter-* header', roundMs(performance.now() - startNs));
        return reply.status(400).send({
          error: {
            message: `Invalid x-arbiter-* header value: ${parsedHeaders.error.issues[0]?.message ?? 'validation failed'}`,
            type: 'invalid_request_error',
            param: 'headers',
            code: 'invalid_header',
          },
        });
      }

      const headerExplain =
        parsedHeaders.data['x-arbiter-explain'] === 'true'
          ? true
          : parsedHeaders.data['x-arbiter-explain'] === 'false'
            ? false
            : undefined;
      const explain = headerExplain ?? body.x_arbiter?.explain ?? false;

      // Stages 1–8: Deterministic Policy & Routing Engine
      const decision = routingEngine.route(body, {
        requestId: request.id,
        projectId,
        environment: options.environment,
        ...(parsedHeaders.data['x-arbiter-sensitivity']
          ? { sensitivity: parsedHeaders.data['x-arbiter-sensitivity'] }
          : {}),
        ...(parsedHeaders.data['x-arbiter-task']
          ? { taskCategory: parsedHeaders.data['x-arbiter-task'] }
          : {}),
        ...(parsedHeaders.data['x-arbiter-strategy']
          ? { strategy: parsedHeaders.data['x-arbiter-strategy'] }
          : {}),
        explain,
      });

      attachRoutingTraceAttributes(spans.rootSpan, decision.trace);

      reply.header('x-request-id', request.id);
      reply.header('x-arbiter-decision-id', decision.trace.decisionId);
      reply.header('x-arbiter-strategy', decision.trace.strategy);

      if (!decision.ok) {
        const overheadMs = roundMs(performance.now() - startNs);
        const errorType =
          decision.httpStatus === 503
            ? 'service_unavailable_error'
            : decision.httpStatus === 422
              ? 'policy_violation_error'
              : 'invalid_request_error';
        spans.endRootError(decision.errorCode, decision.errorMessage, overheadMs);
        emitTelemetryFailOpen(
          options.telemetrySink,
          {
            requestId: request.id,
            projectId,
            trace: decision.trace,
            status: 'error',
            totalLatencyMs: overheadMs,
            gatewayOverheadMs: overheadMs,
            upstreamLatencyMs: 0,
            stream: body.stream === true,
            errorCode: decision.errorCode,
          },
          options.onTelemetryEvent
        );
        return reply.status(decision.httpStatus).send({
          error: {
            message: decision.errorMessage,
            type: errorType,
            param: decision.errorCode === 'model_not_found' ? 'model' : null,
            code: decision.errorCode,
          },
          x_arbiter: decision.trace,
        });
      }

      // Experimental Project-Scoped Exact/Semantic Response Cache (Phase 5 — buffered only)
      const policyFingerprint = decision.trace.appliedPolicies
        .map((p) => `${p.id}:${p.tier}`)
        .join('|');
      const cacheBypassHeader = request.headers['x-arbiter-cache'] === 'bypass';
      const cacheInput = {
        projectId,
        modelId: decision.selectedModel.id,
        request: body,
        ...(decision.trace.sensitivity ? { sensitivity: decision.trace.sensitivity } : {}),
        policyFingerprint,
        bypass: cacheBypassHeader,
      };
      let cacheStatus: 'hit' | 'miss' | 'bypass' | undefined;

      if (options.responseCache) {
        const lookup = options.responseCache.lookup(cacheInput);
        cacheStatus = lookup.status;
        if (lookup.status === 'hit') {
          const overheadMs = roundMs(performance.now() - startNs);
          reply.header('x-arbiter-cache', 'HIT');
          reply.header('x-arbiter-cache-match', lookup.matchType);
          reply.header('x-arbiter-provider', decision.selectedModel.provider);
          reply.header('x-arbiter-model', decision.selectedModel.id);
          reply.header('x-arbiter-attempts', '0');
          reply.header('x-arbiter-fallback-used', 'false');
          reply.header('x-arbiter-escalated', 'false');
          reply.header('x-arbiter-overhead-ms', String(overheadMs));
          reply.header('x-arbiter-upstream-ms', '0');

          spans.rootSpan.setAttributes({
            'arbitergate.cache.status': 'hit',
            'arbitergate.cache.match_type': lookup.matchType,
            'arbitergate.cache.similarity': lookup.similarity,
          });
          spans.endRootOk({
            gatewayOverheadMs: overheadMs,
            upstreamLatencyMs: 0,
            executedModelId: decision.selectedModel.id,
            executedProvider: decision.selectedModel.provider,
            attempts: 0,
            fallbackUsed: false,
            promptTokens: lookup.response.usage?.prompt_tokens,
            completionTokens: lookup.response.usage?.completion_tokens,
            costUsd: 0,
          });

          emitTelemetryFailOpen(
            options.telemetrySink,
            {
              requestId: request.id,
              projectId,
              trace: decision.trace,
              status: 'ok',
              totalLatencyMs: overheadMs,
              gatewayOverheadMs: overheadMs,
              upstreamLatencyMs: 0,
              executedModelId: decision.selectedModel.id,
              executedProvider: decision.selectedModel.provider,
              attempts: 0,
              fallbackUsed: false,
              escalated: false,
              cacheStatus: 'hit',
              stream: false,
              promptTokens: lookup.response.usage?.prompt_tokens,
              completionTokens: lookup.response.usage?.completion_tokens,
              estimatedCostUsd: 0,
            },
            options.onTelemetryEvent
          );

          return reply.status(200).send(
            explain ? { ...lookup.response, x_arbiter: decision.trace } : lookup.response
          );
        }
        reply.header('x-arbiter-cache', lookup.status === 'miss' ? 'MISS' : 'BYPASS');
        spans.rootSpan.setAttribute('arbitergate.cache.status', lookup.status);
      }

      // Atomic Pre-Flight Budget Reservation (Threat Model T-04)
      const estimatedCostUsd = decision.trace.selected?.estimatedCostUsd ?? 0;
      const reservationId = `res_${request.id}`;
      const reservation = await options.budgetStore.reserve({
        projectId,
        reservationId,
        estimatedCostUsd,
      });
      if (!reservation.allowed) {
        const overheadMs = roundMs(performance.now() - startNs);
        spans.endRootError('budget_exceeded', `Project "${projectId}" budget limit exceeded`, overheadMs);
        emitTelemetryFailOpen(
          options.telemetrySink,
          {
            requestId: request.id,
            projectId,
            trace: decision.trace,
            status: 'error',
            totalLatencyMs: overheadMs,
            gatewayOverheadMs: overheadMs,
            upstreamLatencyMs: 0,
            stream: body.stream === true,
            errorCode: 'budget_exceeded',
          },
          options.onTelemetryEvent
        );
        return reply.status(402).send({
          error: {
            message: `Project "${projectId}" budget limit exceeded.`,
            type: 'insufficient_quota',
            param: null,
            code: 'budget_exceeded',
          },
          x_arbiter: decision.trace,
        });
      }

      // Policy-safe candidate chain: ONLY models that already passed Steps 3–5 (Threat Model T-01)
      const candidates = [decision.selectedModel, ...decision.fallbackModels];

      const abortController = new AbortController();
      const onClientClose = (): void => {
        if (!reply.raw.writableEnded) {
          abortController.abort(new Error('Client closed connection'));
        }
      };
      reply.raw.once('close', onClientClose);

      const upstreamStartNs = performance.now();
      const gatewayOverheadMs = roundMs(upstreamStartNs - startNs);

      if (!body.stream) {
        const upstreamSpan = spans.startUpstreamSpan(
          decision.selectedModel.id,
          decision.selectedModel.provider
        );
        try {
          const exec = await options.executor.executeBuffered(
            candidates,
            (model, ctx) => {
              const adapter = catalog.getAdapterForModel(model.id);
              if (!adapter) {
                throw new ProviderError({
                  code: 'network_error',
                  provider: model.provider,
                  httpStatus: 503,
                  retryable: true,
                  message: `No execution adapter registered for model "${model.id}".`,
                });
              }
              return adapter.complete(body, {
                signal: ctx.signal,
                timeoutMs: ctx.timeoutMs,
                requestId: request.id,
                modelOverride: model.providerModelId,
                responseModelId: model.id,
                providerOptions: body.x_arbiter?.providerOptions,
              });
            },
            abortController.signal
          );

          const upstreamLatencyMs = roundMs(performance.now() - upstreamStartNs);
          upstreamSpan.setAttributes({
            'gen_ai.system': exec.executedModel.provider,
            'gen_ai.response.model': exec.executedModel.id,
            'arbitergate.upstream_latency_ms': upstreamLatencyMs,
            ...(exec.result.usage
              ? {
                  'gen_ai.usage.input_tokens': exec.result.usage.prompt_tokens,
                  'gen_ai.usage.output_tokens': exec.result.usage.completion_tokens,
                }
              : {}),
          });
          upstreamSpan.setStatus({ code: SpanStatusCode.OK });
          upstreamSpan.end();

          const initialCostUsd = exec.result.usage
            ? catalog
                .getRegistry()
                .estimateCost(
                  exec.executedModel,
                  exec.result.usage.prompt_tokens,
                  exec.result.usage.completion_tokens
                ).estimatedCostUsd
            : estimatedCostUsd;

          if (reservation.reservationId) {
            await options.budgetStore.settle({
              projectId,
              reservationId: reservation.reservationId,
              actualCostUsd: initialCostUsd,
            });
          }

          // Phase 5: Verifiable Safe Model Escalation (ADR-0005 — buffered-only, policy & budget safe)
          let escalationCostUsd = 0;
          let escalationAttemptCount = 0;
          const escalation = await executeWithSafeEscalation({
            request: body,
            initialModel: exec.executedModel,
            initialResponse: exec.result,
            policyCompliantFallbacks: decision.fallbackModels,
            ...(options.escalationPolicy ? { policy: options.escalationPolicy } : {}),
            deadlineAtMs: startNs + options.upstreamTimeoutMs,
            canAffordEscalation: async (targetModel) => {
              const estTargetCost = catalog
                .getRegistry()
                .estimateCost(
                  targetModel,
                  exec.result.usage?.prompt_tokens ?? 256,
                  exec.result.usage?.completion_tokens ?? 256
                ).estimatedCostUsd;
              const state = await options.budgetStore.getBudgetState(projectId);
              if (!state) return true;
              return state.remainingUsd >= estTargetCost;
            },
            executeModel: async (targetModel) => {
              const adapter = catalog.getAdapterForModel(targetModel.id);
              if (!adapter) {
                throw new ProviderError({
                  code: 'network_error',
                  provider: targetModel.provider,
                  httpStatus: 503,
                  retryable: false,
                  message: `No execution adapter registered for escalation model "${targetModel.id}".`,
                });
              }
              const estTargetCost = catalog
                .getRegistry()
                .estimateCost(
                  targetModel,
                  exec.result.usage?.prompt_tokens ?? 256,
                  exec.result.usage?.completion_tokens ?? 256
                ).estimatedCostUsd;
              const escResId = `res_${request.id}_esc_${escalationAttemptCount + 1}`;
              const escReservation = await options.budgetStore.reserve({
                projectId,
                reservationId: escResId,
                estimatedCostUsd: estTargetCost,
              });
              if (!escReservation.allowed) {
                throw new Error('Escalation budget reservation denied');
              }
              escalationAttemptCount++;
              try {
                const remainingMs = Math.max(
                  500,
                  Math.round(startNs + options.upstreamTimeoutMs - performance.now())
                );
                const res = await adapter.complete(body, {
                  signal: abortController.signal,
                  timeoutMs: remainingMs,
                  requestId: request.id,
                  modelOverride: targetModel.providerModelId,
                  responseModelId: targetModel.id,
                  providerOptions: body.x_arbiter?.providerOptions,
                });
                const hopCost = res.usage
                  ? catalog
                      .getRegistry()
                      .estimateCost(targetModel, res.usage.prompt_tokens, res.usage.completion_tokens)
                      .estimatedCostUsd
                  : estTargetCost;
                escalationCostUsd += hopCost;
                if (escReservation.reservationId) {
                  await options.budgetStore.settle({
                    projectId,
                    reservationId: escReservation.reservationId,
                    actualCostUsd: hopCost,
                  });
                }
                return res;
              } catch (escErr) {
                if (escReservation.reservationId) {
                  await options.budgetStore
                    .release({ projectId, reservationId: escReservation.reservationId })
                    .catch(() => undefined);
                }
                throw escErr;
              }
            },
          });

          const finalModel = escalation.finalModel;
          const finalResponse = escalation.response;
          const totalCostUsd = initialCostUsd + escalationCostUsd;
          const totalAttempts = exec.attempts.length + escalationAttemptCount;
          const totalUpstreamMs = roundMs(performance.now() - upstreamStartNs);

          if (options.responseCache && cacheStatus === 'miss') {
            options.responseCache.store(cacheInput, finalResponse);
          }

          reply.header('x-arbiter-provider', finalModel.provider);
          reply.header('x-arbiter-model', finalModel.id);
          reply.header('x-arbiter-attempts', String(totalAttempts));
          reply.header('x-arbiter-fallback-used', String(exec.fallbackUsed));
          reply.header('x-arbiter-escalated', String(escalation.summary.escalated));
          if (escalation.summary.trigger) {
            reply.header('x-arbiter-escalation-trigger', escalation.summary.trigger);
          }
          reply.header('x-arbiter-overhead-ms', String(gatewayOverheadMs));
          reply.header('x-arbiter-upstream-ms', String(totalUpstreamMs));

          spans.rootSpan.setAttributes({
            'arbitergate.escalation.escalated': escalation.summary.escalated,
            'arbitergate.escalation.hops': escalation.summary.hops,
            ...(escalation.summary.trigger
              ? { 'arbitergate.escalation.trigger': escalation.summary.trigger }
              : {}),
          });

          spans.endRootOk({
            gatewayOverheadMs,
            upstreamLatencyMs: totalUpstreamMs,
            executedModelId: finalModel.id,
            executedProvider: finalModel.provider,
            attempts: totalAttempts,
            fallbackUsed: exec.fallbackUsed,
            promptTokens: finalResponse.usage?.prompt_tokens,
            completionTokens: finalResponse.usage?.completion_tokens,
            costUsd: totalCostUsd,
          });

          emitTelemetryFailOpen(
            options.telemetrySink,
            {
              requestId: request.id,
              projectId,
              trace: decision.trace,
              status: 'ok',
              totalLatencyMs: roundMs(performance.now() - startNs),
              gatewayOverheadMs,
              upstreamLatencyMs: totalUpstreamMs,
              executedModelId: finalModel.id,
              executedProvider: finalModel.provider,
              attempts: totalAttempts,
              fallbackUsed: exec.fallbackUsed,
              escalated: escalation.summary.escalated,
              ...(escalation.summary.trigger
                ? { escalationTrigger: escalation.summary.trigger }
                : {}),
              escalationHops: escalation.summary.hops,
              ...(cacheStatus ? { cacheStatus } : {}),
              stream: false,
              promptTokens: finalResponse.usage?.prompt_tokens,
              completionTokens: finalResponse.usage?.completion_tokens,
              estimatedCostUsd: totalCostUsd,
            },
            options.onTelemetryEvent
          );

          return reply.status(200).send(
            explain ? { ...finalResponse, x_arbiter: decision.trace } : finalResponse
          );
        } catch (err) {
          const code = err instanceof ProviderError ? err.code : 'execution_failed';
          const msg = err instanceof Error ? redactSecrets(err.message) : 'Execution failed';
          upstreamSpan.setStatus({ code: SpanStatusCode.ERROR, message: msg });
          upstreamSpan.end();
          spans.endRootError(code, msg, gatewayOverheadMs);

          if (reservation.reservationId) {
            await options.budgetStore
              .release({ projectId, reservationId: reservation.reservationId })
              .catch(() => undefined);
          }
          emitTelemetryFailOpen(
            options.telemetrySink,
            {
              requestId: request.id,
              projectId,
              trace: decision.trace,
              status: 'error',
              totalLatencyMs: roundMs(performance.now() - startNs),
              gatewayOverheadMs,
              upstreamLatencyMs: roundMs(performance.now() - upstreamStartNs),
              stream: false,
              errorCode: code,
            },
            options.onTelemetryEvent
          );
          throw err;
        } finally {
          reply.raw.off('close', onClientClose);
        }
      }

      // Streaming mode (ADR-0004 & Threat Model T-08):
      // Pre-first-chunk retries/fallbacks run ONLY inside openStreamPreFirstChunk on policy-safe candidates.
      const upstreamSpan = spans.startUpstreamSpan(
        decision.selectedModel.id,
        decision.selectedModel.provider
      );
      let streamExec;
      try {
        streamExec = await options.executor.openStreamPreFirstChunk<ChatCompletionChunk>(
          candidates,
          (model, ctx) => {
            const adapter = catalog.getAdapterForModel(model.id);
            if (!adapter) {
              throw new ProviderError({
                code: 'network_error',
                provider: model.provider,
                httpStatus: 503,
                retryable: true,
                message: `No execution adapter registered for model "${model.id}".`,
              });
            }
            return adapter.stream(body, {
              signal: ctx.signal,
              timeoutMs: ctx.timeoutMs,
              requestId: request.id,
              modelOverride: model.providerModelId,
              responseModelId: model.id,
              providerOptions: body.x_arbiter?.providerOptions,
            });
          },
          abortController.signal
        );
      } catch (err) {
        reply.raw.off('close', onClientClose);
        const code = err instanceof ProviderError ? err.code : 'stream_start_failed';
        const msg = err instanceof Error ? redactSecrets(err.message) : 'Stream start failed';
        upstreamSpan.setStatus({ code: SpanStatusCode.ERROR, message: msg });
        upstreamSpan.end();
        spans.endRootError(code, msg, gatewayOverheadMs);

        if (reservation.reservationId) {
          await options.budgetStore
            .release({ projectId, reservationId: reservation.reservationId })
            .catch(() => undefined);
        }
        emitTelemetryFailOpen(
          options.telemetrySink,
          {
            requestId: request.id,
            projectId,
            trace: decision.trace,
            status: 'error',
            totalLatencyMs: roundMs(performance.now() - startNs),
            gatewayOverheadMs,
            upstreamLatencyMs: roundMs(performance.now() - upstreamStartNs),
            stream: true,
            errorCode: code,
          },
          options.onTelemetryEvent
        );
        throw err;
      }

      const ttftMs = roundMs(performance.now() - upstreamStartNs);
      upstreamSpan.addEvent('gen_ai.stream.first_token', { 'arbitergate.ttft_ms': ttftMs });

      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-request-id': request.id,
        'x-arbiter-decision-id': decision.trace.decisionId,
        'x-arbiter-strategy': decision.trace.strategy,
        'x-arbiter-provider': streamExec.executedModel.provider,
        'x-arbiter-model': streamExec.executedModel.id,
        'x-arbiter-attempts': String(streamExec.attempts.length),
        'x-arbiter-fallback-used': String(streamExec.fallbackUsed),
        'x-arbiter-overhead-ms': String(gatewayOverheadMs),
        'x-arbiter-ttft-ms': String(ttftMs),
        ...(explain ? { 'x-arbiter-decision-trace': JSON.stringify(decision.trace) } : {}),
      });

      const writeChunk = (chunk: ChatCompletionChunk): boolean => {
        if (reply.raw.destroyed || reply.raw.writableEnded) {
          return false;
        }
        reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
        return true;
      };

      let streamSucceeded = false;
      let streamErrorCode: string | undefined;
      let streamErrorMessage: string | undefined;
      let streamUsage: { prompt_tokens: number; completion_tokens: number } | undefined;

      try {
        if (!streamExec.firstChunk.done) {
          if (streamExec.firstChunk.value.usage) {
            streamUsage = streamExec.firstChunk.value.usage;
          }
          writeChunk(streamExec.firstChunk.value);
          while (!abortController.signal.aborted) {
            const next = await streamExec.iterator.next();
            if (next.done) {
              break;
            }
            if (next.value.usage) {
              streamUsage = next.value.usage;
            }
            if (!writeChunk(next.value)) {
              break;
            }
          }
        }

        if (!abortController.signal.aborted && !reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write('data: [DONE]\n\n');
          streamSucceeded = true;
        }
      } catch (err) {
        streamErrorCode = err instanceof ProviderError ? err.code : 'stream_error';
        streamErrorMessage = err instanceof Error ? redactSecrets(err.message) : 'Stream error';
        if (!abortController.signal.aborted && !reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write(formatSseErrorEvent(err));
        }
      } finally {
        reply.raw.off('close', onClientClose);
        streamExec.cleanup();
        if (typeof streamExec.iterator.return === 'function') {
          await streamExec.iterator.return().catch(() => undefined);
        }
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.end();
        }

        const upstreamLatencyMs = roundMs(performance.now() - upstreamStartNs);
        const finalCost = streamUsage
          ? catalog
              .getRegistry()
              .estimateCost(
                streamExec.executedModel,
                streamUsage.prompt_tokens,
                streamUsage.completion_tokens
              ).estimatedCostUsd
          : estimatedCostUsd;

        upstreamSpan.setAttributes({
          'gen_ai.system': streamExec.executedModel.provider,
          'gen_ai.response.model': streamExec.executedModel.id,
          'arbitergate.upstream_latency_ms': upstreamLatencyMs,
          'arbitergate.ttft_ms': ttftMs,
        });
        if (streamSucceeded) {
          upstreamSpan.setStatus({ code: SpanStatusCode.OK });
          spans.endRootOk({
            gatewayOverheadMs,
            upstreamLatencyMs,
            ttftMs,
            executedModelId: streamExec.executedModel.id,
            executedProvider: streamExec.executedModel.provider,
            attempts: streamExec.attempts.length,
            fallbackUsed: streamExec.fallbackUsed,
            promptTokens: streamUsage?.prompt_tokens,
            completionTokens: streamUsage?.completion_tokens,
            costUsd: finalCost,
          });
        } else {
          upstreamSpan.setStatus({
            code: SpanStatusCode.ERROR,
            message: streamErrorMessage ?? 'Stream did not complete',
          });
          spans.endRootError(
            streamErrorCode ?? 'stream_aborted',
            streamErrorMessage ?? 'Stream aborted',
            gatewayOverheadMs
          );
        }
        upstreamSpan.end();

        if (reservation.reservationId) {
          if (streamSucceeded) {
            await options.budgetStore
              .settle({
                projectId,
                reservationId: reservation.reservationId,
                actualCostUsd: finalCost,
              })
              .catch(() => undefined);
          } else {
            await options.budgetStore
              .release({ projectId, reservationId: reservation.reservationId })
              .catch(() => undefined);
          }
        }
        emitTelemetryFailOpen(
          options.telemetrySink,
          {
            requestId: request.id,
            projectId,
            trace: decision.trace,
            status: streamSucceeded ? 'ok' : 'error',
            totalLatencyMs: roundMs(performance.now() - startNs),
            gatewayOverheadMs,
            upstreamLatencyMs,
            ttftMs,
            executedModelId: streamExec.executedModel.id,
            executedProvider: streamExec.executedModel.provider,
            attempts: streamExec.attempts.length,
            fallbackUsed: streamExec.fallbackUsed,
            stream: true,
            promptTokens: streamUsage?.prompt_tokens,
            completionTokens: streamUsage?.completion_tokens,
            estimatedCostUsd: finalCost,
            ...(streamErrorCode ? { errorCode: streamErrorCode } : {}),
          },
          options.onTelemetryEvent
        );
      }
      return;
    }
  );
}
