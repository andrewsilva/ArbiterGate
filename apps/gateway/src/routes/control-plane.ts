import {
  ModelDescriptorSchema,
  OpenAIErrorResponseSchema,
  RoutingDecisionTraceSchema,
  RoutingPolicySchema,
} from '@arbitergate/contracts';
import {
  PolicyValidationError,
  type BudgetStorePort,
  type EvaluationProfilePort,
  type ModelHealthPort,
  type PolicyEngine,
  type ProviderCircuitBreaker,
  type ResponseCachePort,
  type TelemetryEvent,
} from '@arbitergate/core';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { ModelCatalog } from '../services/model-catalog.js';

const PoliciesListResponseSchema = z.object({
  object: z.literal('list'),
  data: z.array(RoutingPolicySchema),
});

const RecentDecisionSummarySchema = z.object({
  requestId: z.string(),
  timestamp: z.string(),
  status: z.enum(['ok', 'error']),
  strategy: z.string(),
  taskCategory: z.string().optional(),
  sensitivity: z.string().optional(),
  executedModelId: z.string().optional(),
  executedProvider: z.string().optional(),
  totalLatencyMs: z.number(),
  gatewayOverheadMs: z.number().optional(),
  upstreamLatencyMs: z.number().optional(),
  ttftMs: z.number().optional(),
  estimatedCostUsd: z.number().optional(),
  escalated: z.boolean().optional(),
  escalationTrigger: z.string().optional(),
  cacheStatus: z.enum(['hit', 'miss', 'bypass']).optional(),
  fallbackUsed: z.boolean().optional(),
  errorCode: z.string().optional(),
  trace: RoutingDecisionTraceSchema,
});

const GatewayOverviewResponseSchema = z.object({
  projectId: z.string(),
  environment: z.string(),
  models: z.array(
    ModelDescriptorSchema.extend({
      circuitState: z.enum(['CLOSED', 'OPEN', 'HALF_OPEN']),
      available: z.boolean(),
    })
  ),
  policiesCount: z.number().int().nonnegative(),
  evaluationProfileVersion: z.string().nullable(),
  cache: z
    .object({
      enabled: z.boolean(),
      mode: z.enum(['exact', 'semantic']).optional(),
      hits: z.number().int().nonnegative().optional(),
      exactHits: z.number().int().nonnegative().optional(),
      semanticHits: z.number().int().nonnegative().optional(),
      misses: z.number().int().nonnegative().optional(),
      bypasses: z.number().int().nonnegative().optional(),
      entries: z.number().int().nonnegative().optional(),
      hitRate: z.number().min(0).max(1).optional(),
    }),
  budget: z
    .object({
      projectId: z.string(),
      limitUsd: z.number(),
      spentUsd: z.number(),
      reservedUsd: z.number(),
      remainingUsd: z.number(),
    })
    .nullable(),
  recentDecisions: z.array(RecentDecisionSummarySchema),
});

const PolicyIdParamsSchema = z.object({
  policyId: z.string().min(1),
});

const CircuitActionBodySchema = z.object({
  action: z.enum(['open', 'reset', 'reset_all']),
  target: z.string().min(1).optional(),
});

const CircuitActionResponseSchema = z.object({
  ok: z.literal(true),
  action: z.enum(['open', 'reset', 'reset_all']),
  target: z.string().optional(),
  circuits: z.array(
    z.object({
      modelId: z.string(),
      circuitState: z.enum(['CLOSED', 'OPEN', 'HALF_OPEN']),
      available: z.boolean(),
    })
  ),
});

export interface ControlPlaneRoutesOptions {
  catalog: ModelCatalog;
  policyEngine: PolicyEngine;
  circuitBreaker: ProviderCircuitBreaker;
  healthPort: ModelHealthPort;
  budgetStore: BudgetStorePort;
  evaluationProfilePort?: EvaluationProfilePort;
  responseCache?: ResponseCachePort;
  environment: string;
  getRecentDecisionsForProject: (projectId: string) => TelemetryEvent[];
}

export function registerControlPlaneRoutes(
  app: FastifyInstance,
  options: ControlPlaneRoutesOptions
): void {
  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.get(
    '/v1/policies',
    {
      schema: {
        tags: ['Control Plane'],
        summary: 'List active declarative routing policies',
        security: [{ bearerAuth: [] }],
        response: {
          200: PoliciesListResponseSchema,
          401: OpenAIErrorResponseSchema,
        },
      },
    },
    async () => {
      return {
        object: 'list' as const,
        data: options.policyEngine.listPolicies(),
      };
    }
  );

  typedApp.post(
    '/v1/policies',
    {
      schema: {
        tags: ['Control Plane'],
        summary: 'Create or update a declarative routing policy with atomic conflict validation',
        security: [{ bearerAuth: [] }],
        body: RoutingPolicySchema,
        response: {
          200: PoliciesListResponseSchema,
          400: OpenAIErrorResponseSchema,
          401: OpenAIErrorResponseSchema,
          403: OpenAIErrorResponseSchema,
          409: OpenAIErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (request.authContext?.role !== 'admin') {
        return reply.status(403).send({
          error: {
            message: 'Forbidden: global policy mutations require an admin API key.',
            type: 'permission_error',
            param: null,
            code: 'admin_required',
          },
        });
      }
      try {
        const updated = options.policyEngine.upsertPolicy(request.body);
        return reply.status(200).send({
          object: 'list' as const,
          data: updated,
        });
      } catch (err) {
        if (err instanceof PolicyValidationError) {
          return reply.status(409).send({
            error: {
              message: err.message,
              type: 'policy_conflict_error',
              param: 'policy',
              code: 'policy_conflict',
            },
          });
        }
        throw err;
      }
    }
  );

  typedApp.delete(
    '/v1/policies/:policyId',
    {
      schema: {
        tags: ['Control Plane'],
        summary: 'Delete a declarative routing policy by ID',
        security: [{ bearerAuth: [] }],
        params: PolicyIdParamsSchema,
        response: {
          200: PoliciesListResponseSchema,
          401: OpenAIErrorResponseSchema,
          403: OpenAIErrorResponseSchema,
          404: OpenAIErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (request.authContext?.role !== 'admin') {
        return reply.status(403).send({
          error: {
            message: 'Forbidden: global policy mutations require an admin API key.',
            type: 'permission_error',
            param: null,
            code: 'admin_required',
          },
        });
      }
      const removed = options.policyEngine.deletePolicy(request.params.policyId);
      if (!removed) {
        return reply.status(404).send({
          error: {
            message: `Policy "${request.params.policyId}" not found.`,
            type: 'invalid_request_error',
            param: 'policyId',
            code: 'policy_not_found',
          },
        });
      }
      return reply.status(200).send({
        object: 'list' as const,
        data: options.policyEngine.listPolicies(),
      });
    }
  );

  typedApp.post(
    '/v1/circuits/action',
    {
      schema: {
        tags: ['Control Plane'],
        summary: 'Trip (open) or reset provider/model circuit breakers live',
        security: [{ bearerAuth: [] }],
        body: CircuitActionBodySchema,
        response: {
          200: CircuitActionResponseSchema,
          400: OpenAIErrorResponseSchema,
          401: OpenAIErrorResponseSchema,
          403: OpenAIErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (request.authContext?.role !== 'admin') {
        return reply.status(403).send({
          error: {
            message: 'Forbidden: global circuit breaker mutations require an admin API key.',
            type: 'permission_error',
            param: null,
            code: 'admin_required',
          },
        });
      }
      const { action, target } = request.body;
      if (action === 'reset_all') {
        options.circuitBreaker.reset();
      } else if (!target) {
        return reply.status(400).send({
          error: {
            message: `Field "target" (modelId or provider) is required for action "${action}".`,
            type: 'invalid_request_error',
            param: 'target',
            code: 'missing_target',
          },
        });
      } else if (action === 'open') {
        options.circuitBreaker.forceOpen(target);
      } else {
        options.circuitBreaker.reset(target);
        // Also reset provider-level breaker if a modelId like "ollama/qwen2.5:7b" was passed
        if (target.includes('/')) {
          options.circuitBreaker.reset(target.slice(0, target.indexOf('/')));
        }
      }

      const circuits = options.catalog
        .getRegistry()
        .listAll()
        .map((m) => {
          const health = options.healthPort.getHealth(m.id);
          return {
            modelId: m.id,
            circuitState: health?.circuitState ?? ('CLOSED' as const),
            available: health?.available ?? true,
          };
        });

      return reply.status(200).send({
        ok: true as const,
        action,
        ...(target ? { target } : {}),
        circuits,
      });
    }
  );

  typedApp.get(
    '/v1/gateway/overview',
    {
      schema: {
        tags: ['Control Plane'],
        summary: 'Project-scoped live gateway overview (models, circuits, cache, budget, recent traces)',
        security: [{ bearerAuth: [] }],
        response: {
          200: GatewayOverviewResponseSchema,
          401: OpenAIErrorResponseSchema,
        },
      },
    },
    async (request) => {
      const projectId = request.authContext?.projectId ?? 'default';
      const models = options.catalog
        .getRegistry()
        .listAll()
        .map((m) => {
          const health = options.healthPort.getHealth(m.id);
          return {
            ...m,
            circuitState: health?.circuitState ?? ('CLOSED' as const),
            available: health?.available ?? true,
          };
        });

      const budget = (await options.budgetStore.getBudgetState(projectId)) ?? null;
      const cacheStats = options.responseCache?.getStats();
      const recent = options.getRecentDecisionsForProject(projectId).map((ev) => ({
        requestId: ev.requestId,
        timestamp: ev.trace.timestamp,
        status: ev.status,
        strategy: ev.trace.strategy,
        ...(ev.trace.taskCategory ? { taskCategory: ev.trace.taskCategory } : {}),
        ...(ev.trace.sensitivity ? { sensitivity: ev.trace.sensitivity } : {}),
        ...(ev.executedModelId ? { executedModelId: ev.executedModelId } : {}),
        ...(ev.executedProvider ? { executedProvider: ev.executedProvider } : {}),
        totalLatencyMs: ev.totalLatencyMs,
        ...(ev.gatewayOverheadMs !== undefined ? { gatewayOverheadMs: ev.gatewayOverheadMs } : {}),
        ...(ev.upstreamLatencyMs !== undefined ? { upstreamLatencyMs: ev.upstreamLatencyMs } : {}),
        ...(ev.ttftMs !== undefined ? { ttftMs: ev.ttftMs } : {}),
        ...(ev.estimatedCostUsd !== undefined ? { estimatedCostUsd: ev.estimatedCostUsd } : {}),
        ...(ev.escalated !== undefined ? { escalated: ev.escalated } : {}),
        ...(ev.escalationTrigger ? { escalationTrigger: ev.escalationTrigger } : {}),
        ...(ev.cacheStatus ? { cacheStatus: ev.cacheStatus } : {}),
        ...(ev.fallbackUsed !== undefined ? { fallbackUsed: ev.fallbackUsed } : {}),
        ...(ev.errorCode ? { errorCode: ev.errorCode } : {}),
        trace: ev.trace,
      }));

      return {
        projectId,
        environment: options.environment,
        models,
        policiesCount: options.policyEngine.listPolicies().length,
        evaluationProfileVersion: options.evaluationProfilePort?.getProfile()?.version ?? null,
        cache: cacheStats
          ? {
              enabled: true,
              mode: cacheStats.mode,
              hits: cacheStats.hits,
              exactHits: cacheStats.exactHits,
              semanticHits: cacheStats.semanticHits,
              misses: cacheStats.misses,
              bypasses: cacheStats.bypasses,
              entries: cacheStats.entries,
              hitRate: cacheStats.hitRate,
            }
          : { enabled: false },
        budget,
        recentDecisions: recent,
      };
    }
  );
}
