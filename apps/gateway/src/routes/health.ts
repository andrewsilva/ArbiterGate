import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { ModelCatalog } from '../services/model-catalog.js';

const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.literal('arbitergate'),
  version: z.string(),
  timestamp: z.iso.datetime(),
});

const ProviderProbeSchema = z.object({
  provider: z.string(),
  ok: z.boolean(),
  latencyMs: z.number(),
  models: z.array(z.string()).optional(),
  error: z.string().optional(),
});

const ReadyResponseSchema = z.object({
  status: z.enum(['ready', 'degraded', 'not_ready']),
  configuredModels: z.number().int().nonnegative(),
  configuredProviders: z.array(z.string()),
  providers: z.array(ProviderProbeSchema).optional(),
  timestamp: z.iso.datetime(),
});

const ReadyQuerySchema = z.object({
  probe: z.enum(['true', 'false']).optional(),
});

export function registerHealthRoutes(
  app: FastifyInstance,
  catalog: ModelCatalog,
  version: string
): void {
  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Liveness probe',
        response: {
          200: HealthResponseSchema,
        },
      },
    },
    async () => ({
      status: 'ok' as const,
      service: 'arbitergate' as const,
      version,
      timestamp: new Date().toISOString(),
    })
  );

  typedApp.get(
    '/ready',
    {
      schema: {
        tags: ['System'],
        summary: 'Readiness probe',
        querystring: ReadyQuerySchema,
        response: {
          200: ReadyResponseSchema,
          503: ReadyResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const configuredProviders = catalog.listProviders();
      const configuredModels = catalog.size();
      const timestamp = new Date().toISOString();

      if (configuredModels === 0) {
        return reply.status(503).send({
          status: 'not_ready',
          configuredModels,
          configuredProviders,
          timestamp,
        });
      }

      if (request.query.probe === 'true') {
        const probes = await catalog.checkProvidersHealth();
        const healthyCount = probes.filter((p) => p.ok).length;
        const status =
          healthyCount === probes.length
            ? ('ready' as const)
            : healthyCount > 0
              ? ('degraded' as const)
              : ('not_ready' as const);
        return reply.status(status === 'not_ready' ? 503 : 200).send({
          status,
          configuredModels,
          configuredProviders,
          providers: probes,
          timestamp,
        });
      }

      return reply.status(200).send({
        status: 'ready',
        configuredModels,
        configuredProviders,
        timestamp,
      });
    }
  );
}
