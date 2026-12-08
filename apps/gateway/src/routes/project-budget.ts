import { OpenAIErrorResponseSchema } from '@arbitergate/contracts';
import type { BudgetStorePort } from '@arbitergate/core';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';

const ProjectBudgetParamsSchema = z.object({
  projectId: z.string().min(1),
});

const ProjectBudgetResponseSchema = z.object({
  projectId: z.string(),
  limitUsd: z.number(),
  spentUsd: z.number(),
  reservedUsd: z.number(),
  remainingUsd: z.number(),
});

const UpdateProjectBudgetBodySchema = z.object({
  limitUsd: z.number().positive(),
  resetSpent: z.boolean().optional(),
});

/**
 * Project-scoped budget inspection & live update endpoints enforcing strict tenant isolation (Threat Model T-07).
 */
export function registerProjectBudgetRoutes(
  app: FastifyInstance,
  budgetStore: BudgetStorePort
): void {
  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.get(
    '/v1/projects/:projectId/budget',
    {
      schema: {
        tags: ['Control Plane'],
        summary: 'Inspect project budget state (strictly scoped to authenticated project)',
        security: [{ bearerAuth: [] }],
        params: ProjectBudgetParamsSchema,
        response: {
          200: ProjectBudgetResponseSchema,
          401: OpenAIErrorResponseSchema,
          403: OpenAIErrorResponseSchema,
          404: OpenAIErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const authProjectId = request.authContext?.projectId;
      if (!authProjectId || authProjectId !== request.params.projectId) {
        return reply.status(403).send({
          error: {
            message: 'Forbidden: API key is not authorized for the requested project.',
            type: 'permission_error',
            param: 'projectId',
            code: 'cross_project_forbidden',
          },
        });
      }

      const state = await budgetStore.getBudgetState(authProjectId);
      if (!state) {
        return reply.status(404).send({
          error: {
            message: `No budget configured for project "${authProjectId}".`,
            type: 'invalid_request_error',
            param: 'projectId',
            code: 'budget_not_found',
          },
        });
      }

      return reply.status(200).send(state);
    }
  );

  typedApp.put(
    '/v1/projects/:projectId/budget',
    {
      schema: {
        tags: ['Control Plane'],
        summary: 'Configure or update project budget cap live (strictly scoped to authenticated project)',
        security: [{ bearerAuth: [] }],
        params: ProjectBudgetParamsSchema,
        body: UpdateProjectBudgetBodySchema,
        response: {
          200: ProjectBudgetResponseSchema,
          401: OpenAIErrorResponseSchema,
          403: OpenAIErrorResponseSchema,
          501: OpenAIErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const authProjectId = request.authContext?.projectId;
      if (!authProjectId || authProjectId !== request.params.projectId) {
        return reply.status(403).send({
          error: {
            message: 'Forbidden: API key is not authorized to modify another project budget.',
            type: 'permission_error',
            param: 'projectId',
            code: 'cross_project_forbidden',
          },
        });
      }

      if (!budgetStore.setBudget) {
        return reply.status(501).send({
          error: {
            message: 'Active budget store backend does not support live budget updates.',
            type: 'not_implemented_error',
            param: null,
            code: 'budget_update_unsupported',
          },
        });
      }

      const updated = await budgetStore.setBudget({
        projectId: authProjectId,
        limitUsd: request.body.limitUsd,
        ...(request.body.resetSpent !== undefined ? { resetSpent: request.body.resetSpent } : {}),
      });
      return reply.status(200).send(updated);
    }
  );
}
