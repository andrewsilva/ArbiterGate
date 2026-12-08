import {
  ArbiterHeadersSchema,
  ChatCompletionRequestSchema,
  ChatCompletionResponseSchema,
  OpenAIErrorResponseSchema,
  RoutingDecisionTraceSchema,
  type ChatCompletionChunk,
  type OpenAIErrorResponse,
} from '@arbitergate/contracts';
import type {
  BudgetStorePort,
  RateLimiterPort,
  ResilientExecutor,
  RoutingEngine,
  TelemetrySinkPort,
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
  event: Parameters<TelemetrySinkPort['emit']>[0]
): void {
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
        emitTelemetryFailOpen(options.telemetrySink, {
          requestId: request.id,
          projectId,
          trace: decision.trace,
          status: 'error',
          totalLatencyMs: overheadMs,
          gatewayOverheadMs: overheadMs,
          upstreamLatencyMs: 0,
          stream: body.stream === true,
          errorCode: decision.errorCode,
        });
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
        emitTelemetryFailOpen(options.telemetrySink, {
          requestId: request.id,
          projectId,
          trace: decision.trace,
          status: 'error',
          totalLatencyMs: overheadMs,
          gatewayOverheadMs: overheadMs,
          upstreamLatencyMs: 0,
          stream: body.stream === true,
          errorCode: 'budget_exceeded',
        });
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

          const actualCostUsd = exec.result.usage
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
              actualCostUsd,
            });
          }

          reply.header('x-arbiter-provider', exec.executedModel.provider);
          reply.header('x-arbiter-model', exec.executedModel.id);
          reply.header('x-arbiter-attempts', String(exec.attempts.length));
          reply.header('x-arbiter-fallback-used', String(exec.fallbackUsed));
          reply.header('x-arbiter-overhead-ms', String(gatewayOverheadMs));
          reply.header('x-arbiter-upstream-ms', String(upstreamLatencyMs));

          spans.endRootOk({
            gatewayOverheadMs,
            upstreamLatencyMs,
            executedModelId: exec.executedModel.id,
            executedProvider: exec.executedModel.provider,
            attempts: exec.attempts.length,
            fallbackUsed: exec.fallbackUsed,
            promptTokens: exec.result.usage?.prompt_tokens,
            completionTokens: exec.result.usage?.completion_tokens,
            costUsd: actualCostUsd,
          });

          emitTelemetryFailOpen(options.telemetrySink, {
            requestId: request.id,
            projectId,
            trace: decision.trace,
            status: 'ok',
            totalLatencyMs: roundMs(performance.now() - startNs),
            gatewayOverheadMs,
            upstreamLatencyMs,
            executedModelId: exec.executedModel.id,
            executedProvider: exec.executedModel.provider,
            attempts: exec.attempts.length,
            fallbackUsed: exec.fallbackUsed,
            stream: false,
            promptTokens: exec.result.usage?.prompt_tokens,
            completionTokens: exec.result.usage?.completion_tokens,
            estimatedCostUsd: actualCostUsd,
          });

          return reply.status(200).send(
            explain ? { ...exec.result, x_arbiter: decision.trace } : exec.result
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
          emitTelemetryFailOpen(options.telemetrySink, {
            requestId: request.id,
            projectId,
            trace: decision.trace,
            status: 'error',
            totalLatencyMs: roundMs(performance.now() - startNs),
            gatewayOverheadMs,
            upstreamLatencyMs: roundMs(performance.now() - upstreamStartNs),
            stream: false,
            errorCode: code,
          });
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
        emitTelemetryFailOpen(options.telemetrySink, {
          requestId: request.id,
          projectId,
          trace: decision.trace,
          status: 'error',
          totalLatencyMs: roundMs(performance.now() - startNs),
          gatewayOverheadMs,
          upstreamLatencyMs: roundMs(performance.now() - upstreamStartNs),
          stream: true,
          errorCode: code,
        });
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
        emitTelemetryFailOpen(options.telemetrySink, {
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
        });
      }
      return;
    }
  );
}
