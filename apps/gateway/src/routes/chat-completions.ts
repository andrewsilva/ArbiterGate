import {
  ArbiterHeadersSchema,
  ChatCompletionRequestSchema,
  ChatCompletionResponseSchema,
  OpenAIErrorResponseSchema,
  RoutingDecisionTraceSchema,
  type ChatCompletionChunk,
  type OpenAIErrorResponse,
} from '@arbitergate/contracts';
import type { RoutingEngine } from '@arbitergate/core';
import { ProviderError, redactSecrets } from '@arbitergate/providers';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { ModelCatalog } from '../services/model-catalog.js';

const RoutingErrorResponseSchema = OpenAIErrorResponseSchema.extend({
  x_arbiter: RoutingDecisionTraceSchema.optional(),
});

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

export function registerChatCompletionsRoutes(
  app: FastifyInstance,
  catalog: ModelCatalog,
  routingEngine: RoutingEngine,
  options: { upstreamTimeoutMs: number; environment: string }
): void {
  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.post(
    '/v1/chat/completions',
    {
      schema: {
        tags: ['Data Plane'],
        summary: 'Create chat completion (OpenAI-compatible, policy-routed, buffered and SSE streaming)',
        security: [{ bearerAuth: [] }],
        body: ChatCompletionRequestSchema,
        response: {
          200: ChatCompletionResponseSchema,
          400: RoutingErrorResponseSchema,
          401: OpenAIErrorResponseSchema,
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

      // Validate trusted ArbiterGate routing hint headers (never parsed from prompt text — T-02)
      const parsedHeaders = ArbiterHeadersSchema.safeParse({
        'x-arbiter-task': request.headers['x-arbiter-task'],
        'x-arbiter-sensitivity': request.headers['x-arbiter-sensitivity'],
        'x-arbiter-strategy': request.headers['x-arbiter-strategy'],
        'x-arbiter-explain': request.headers['x-arbiter-explain'],
      });
      if (!parsedHeaders.success) {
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
        projectId: request.authContext?.projectId ?? 'default',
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

      reply.header('x-request-id', request.id);
      reply.header('x-arbiter-decision-id', decision.trace.decisionId);
      reply.header('x-arbiter-strategy', decision.trace.strategy);

      if (!decision.ok) {
        const errorType =
          decision.httpStatus === 503
            ? 'service_unavailable_error'
            : decision.httpStatus === 422
              ? 'policy_violation_error'
              : 'invalid_request_error';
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

      const descriptor = decision.selectedModel;
      const adapter = catalog.getAdapterForModel(descriptor.id);
      if (!adapter) {
        return reply.status(503).send({
          error: {
            message: `No execution adapter registered for selected model "${descriptor.id}".`,
            type: 'service_unavailable_error',
            param: 'model',
            code: 'adapter_unavailable',
          },
          x_arbiter: decision.trace,
        });
      }

      const abortController = new AbortController();
      const onClientClose = (): void => {
        if (!reply.raw.writableEnded) {
          abortController.abort(new Error('Client closed connection'));
        }
      };
      reply.raw.once('close', onClientClose);

      const executionOptions = {
        signal: abortController.signal,
        timeoutMs: options.upstreamTimeoutMs,
        requestId: request.id,
        modelOverride: descriptor.providerModelId,
        responseModelId: descriptor.id,
        providerOptions: body.x_arbiter?.providerOptions,
      };

      const preUpstreamMs = Math.round((performance.now() - startNs) * 100) / 100;

      if (!body.stream) {
        try {
          const result = await adapter.complete(body, executionOptions);
          reply.header('x-arbiter-provider', descriptor.provider);
          reply.header('x-arbiter-model', descriptor.id);
          reply.header('x-arbiter-overhead-ms', String(preUpstreamMs));
          return reply.status(200).send(
            explain ? { ...result, x_arbiter: decision.trace } : result
          );
        } finally {
          reply.raw.off('close', onClientClose);
        }
      }

      // Streaming mode (ADR-0004 & Threat Model T-08):
      // Pull the first chunk BEFORE flushing HTTP 200 SSE headers so pre-first-chunk errors
      // return proper HTTP JSON error responses. Once the first chunk is flushed, no retry
      // or fallback is permitted; mid-stream errors emit a terminal SSE error event and close.
      const iterator = adapter.stream(body, executionOptions)[Symbol.asyncIterator]();
      let firstResult: IteratorResult<ChatCompletionChunk>;
      try {
        firstResult = await iterator.next();
      } catch (err) {
        reply.raw.off('close', onClientClose);
        throw err;
      }

      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-request-id': request.id,
        'x-arbiter-decision-id': decision.trace.decisionId,
        'x-arbiter-strategy': decision.trace.strategy,
        'x-arbiter-provider': descriptor.provider,
        'x-arbiter-model': descriptor.id,
        'x-arbiter-overhead-ms': String(preUpstreamMs),
        ...(explain ? { 'x-arbiter-decision-trace': JSON.stringify(decision.trace) } : {}),
      });

      const writeChunk = (chunk: ChatCompletionChunk): boolean => {
        if (reply.raw.destroyed || reply.raw.writableEnded) {
          return false;
        }
        reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
        return true;
      };

      try {
        if (!firstResult.done) {
          writeChunk(firstResult.value);
          while (!abortController.signal.aborted) {
            const next = await iterator.next();
            if (next.done) {
              break;
            }
            if (!writeChunk(next.value)) {
              break;
            }
          }
        }

        if (!abortController.signal.aborted && !reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write('data: [DONE]\n\n');
        }
      } catch (err) {
        if (!abortController.signal.aborted && !reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write(formatSseErrorEvent(err));
        }
      } finally {
        reply.raw.off('close', onClientClose);
        if (typeof iterator.return === 'function') {
          await iterator.return().catch(() => undefined);
        }
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
      return;
    }
  );
}
