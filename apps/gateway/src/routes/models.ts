import { ModelsListResponseSchema, OpenAIErrorResponseSchema } from '@arbitergate/contracts';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { ModelCatalog } from '../services/model-catalog.js';

export function registerModelsRoutes(app: FastifyInstance, catalog: ModelCatalog): void {
  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.get(
    '/v1/models',
    {
      schema: {
        tags: ['Data Plane'],
        summary: 'List available models (OpenAI-compatible)',
        security: [{ bearerAuth: [] }],
        response: {
          200: ModelsListResponseSchema,
          401: OpenAIErrorResponseSchema,
        },
      },
    },
    async () => ({
      object: 'list' as const,
      data: catalog.listModelCards(),
    })
  );
}
