import {
  ArbiterHeadersSchema,
  OpenAIErrorResponseSchema,
  RoutingSimulateRequestSchema,
  RoutingSimulateResponseSchema,
} from '@arbitergate/contracts';
import type { RoutingEngine } from '@arbitergate/core';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';

export function registerRoutingSimulateRoutes(
  app: FastifyInstance,
  routingEngine: RoutingEngine,
  options: { environment: string }
): void {
  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.post(
    '/v1/routing/simulate',
    {
      schema: {
        tags: ['Data Plane'],
        summary: 'Dry-run deterministic routing simulation without executing upstream inference',
        security: [{ bearerAuth: [] }],
        body: RoutingSimulateRequestSchema,
        response: {
          200: RoutingSimulateResponseSchema,
          400: OpenAIErrorResponseSchema,
          401: OpenAIErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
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

      const simCtx = request.body.context;
      const decision = routingEngine.route(request.body.request, {
        requestId: request.id,
        projectId: request.authContext?.projectId ?? 'default',
        environment: simCtx?.environment ?? options.environment,
        ...(parsedHeaders.data['x-arbiter-sensitivity'] ?? simCtx?.sensitivity
          ? { sensitivity: parsedHeaders.data['x-arbiter-sensitivity'] ?? simCtx?.sensitivity }
          : {}),
        ...(parsedHeaders.data['x-arbiter-task'] ?? simCtx?.taskCategory
          ? { taskCategory: parsedHeaders.data['x-arbiter-task'] ?? simCtx?.taskCategory }
          : {}),
        ...(parsedHeaders.data['x-arbiter-strategy'] ?? simCtx?.strategy
          ? { strategy: parsedHeaders.data['x-arbiter-strategy'] ?? simCtx?.strategy }
          : {}),
        ...(simCtx?.maxCostUsd !== undefined ? { maxCostUsd: simCtx.maxCostUsd } : {}),
        ...(simCtx?.maxLatencyMs !== undefined ? { maxLatencyMs: simCtx.maxLatencyMs } : {}),
        ...(simCtx?.unavailableModels ? { unavailableModels: simCtx.unavailableModels } : {}),
        explain: true,
      });

      reply.header('x-request-id', request.id);
      reply.header('x-arbiter-decision-id', decision.trace.decisionId);
      reply.header('x-arbiter-strategy', decision.trace.strategy);

      return reply.status(200).send({
        ok: decision.ok,
        httpStatus: decision.httpStatus,
        ...(!decision.ok
          ? { errorCode: decision.errorCode, errorMessage: decision.errorMessage }
          : {}),
        trace: decision.trace,
      });
    }
  );
}
