import { randomUUID } from 'node:crypto';
import type { OpenAIErrorResponse, RoutingPolicy } from '@arbitergate/contracts';
import {
  DEFAULT_SECURITY_POLICIES,
  InMemoryBudgetStore,
  InMemoryRateLimiter,
  PolicyEngine,
  ProviderCircuitBreaker,
  ResilientExecutor,
  RoutingEngine,
  type BudgetStorePort,
  type EscalationPolicyOptions,
  type EvaluationProfilePort,
  type ModelHealthPort,
  type RateLimiterPort,
  type ResponseCachePort,
  type RetryPolicyOptions,
  type TaskClassifierPort,
  type TelemetryEvent,
  type TelemetrySinkPort,
} from '@arbitergate/core';
import { ProviderError, redactSecrets } from '@arbitergate/providers';
import type { SpanExporter } from '@opentelemetry/sdk-trace';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { registerChatCompletionsRoutes } from './routes/chat-completions.js';
import { registerControlPlaneRoutes } from './routes/control-plane.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerModelsRoutes } from './routes/models.js';
import { registerProjectBudgetRoutes } from './routes/project-budget.js';
import { registerRoutingSimulateRoutes } from './routes/routing-simulate.js';
import {
  ApiKeyAuthenticator,
  type ApiKeyEntry,
  type AuthContext,
} from './services/api-key-auth.js';
import type { ModelCatalog } from './services/model-catalog.js';
import { createGatewayTracer } from './telemetry/otel.js';

declare module 'fastify' {
  interface FastifyRequest {
    authContext?: AuthContext;
  }
}

export interface BuildGatewayAppOptions {
  catalog: ModelCatalog;
  apiKeys: ApiKeyEntry[];
  policies?: RoutingPolicy[];
  policyEngine?: PolicyEngine;
  healthPort?: ModelHealthPort;
  evaluationProfilePort?: EvaluationProfilePort;
  circuitBreaker?: ProviderCircuitBreaker;
  retryOptions?: RetryPolicyOptions;
  budgetStore?: BudgetStorePort;
  rateLimiter?: RateLimiterPort;
  rateLimitRpm?: number;
  telemetrySink?: TelemetrySinkPort;
  responseCache?: ResponseCachePort;
  escalationPolicy?: EscalationPolicyOptions;
  taskClassifier?: TaskClassifierPort;
  otlpEndpoint?: string;
  otelSpanExporter?: SpanExporter;
  environment?: string;
  corsAllowedOrigins?: string[];
  bodyLimitBytes?: number;
  upstreamTimeoutMs?: number;
  logLevel?: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  logStream?: NodeJS.WritableStream;
  version?: string;
}

export async function buildGatewayApp(options: BuildGatewayAppOptions): Promise<FastifyInstance> {
  const version = options.version ?? '0.1.0';
  const environment = options.environment ?? 'production';
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 60_000;
  const authenticator = new ApiKeyAuthenticator(options.apiKeys);
  const effectivePolicies = options.policies ?? DEFAULT_SECURITY_POLICIES;
  const policyEngine = options.policyEngine ?? new PolicyEngine(effectivePolicies);
  const circuitBreaker = options.circuitBreaker ?? new ProviderCircuitBreaker();
  const budgetStore = options.budgetStore ?? new InMemoryBudgetStore();
  const rateLimiter = options.rateLimiter ?? new InMemoryRateLimiter();
  const healthPort = circuitBreaker.asModelHealthPort(options.healthPort);
  const executor = new ResilientExecutor(circuitBreaker, {
    globalDeadlineMs: upstreamTimeoutMs,
    ...options.retryOptions,
  });
  const tracerHandle = createGatewayTracer({
    serviceVersion: version,
    otlpEndpoint: options.otlpEndpoint,
    customExporter: options.otelSpanExporter,
  });

  const routingEngine = new RoutingEngine({
    registry: options.catalog.getRegistry(),
    policyEngine,
    healthPort,
    evaluationProfilePort: options.evaluationProfilePort,
    taskClassifier: options.taskClassifier,
  });

  // Bounded per-project ring buffer of recent decisions for project-scoped Control Plane overview
  const recentDecisionsByProject = new Map<string, TelemetryEvent[]>();
  const MAX_RECENT_DECISIONS_PER_PROJECT = 50;
  const recordRecentDecision = (event: TelemetryEvent): void => {
    const list = recentDecisionsByProject.get(event.projectId) ?? [];
    list.unshift(event);
    if (list.length > MAX_RECENT_DECISIONS_PER_PROJECT) {
      list.length = MAX_RECENT_DECISIONS_PER_PROJECT;
    }
    recentDecisionsByProject.set(event.projectId, list);
  };

  const app = Fastify({
    bodyLimit: options.bodyLimitBytes ?? 2 * 1024 * 1024,
    genReqId: (req) => {
      const existing = req.headers['x-request-id'];
      if (typeof existing === 'string' && existing.trim().length > 0) {
        return existing.trim();
      }
      return `req_${randomUUID()}`;
    },
    logger: {
      level: options.logLevel ?? 'info',
      ...(options.logStream ? { stream: options.logStream } : {}),
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers["x-api-key"]',
          'req.headers["api-key"]',
          'headers.authorization',
          'headers["x-api-key"]',
          'headers["api-key"]',
        ],
        censor: '[REDACTED]',
      },
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'ArbiterGate Inference Gateway API',
        description:
          'OpenAI-compatible LLM inference gateway with deterministic policy-driven routing, circuit breakers, atomic budget guards, SSRF protection, and safe SSE streaming.',
        version,
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            description: 'Project-scoped ArbiterGate API key (Authorization: Bearer <key> or x-api-key).',
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });

  // Optional explicit CORS support for Dashboard UI (exposes x-arbiter-* headers cleanly)
  const allowedCorsOrigins = new Set(
    options.corsAllowedOrigins ??
      (environment === 'development'
        ? ['http://localhost:4200', 'http://127.0.0.1:4200']
        : [])
  );
  if (allowedCorsOrigins.size > 0) {
    app.addHook('onRequest', async (request, reply) => {
      const origin = request.headers.origin;
      if (origin && (allowedCorsOrigins.has('*') || allowedCorsOrigins.has(origin))) {
        reply.header('access-control-allow-origin', origin);
        reply.header('vary', 'Origin');
        reply.header('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
        reply.header(
          'access-control-allow-headers',
          'authorization, content-type, x-api-key, x-request-id, x-arbiter-task, x-arbiter-sensitivity, x-arbiter-strategy, x-arbiter-explain, x-arbiter-cache'
        );
        reply.header(
          'access-control-expose-headers',
          'x-request-id, x-arbiter-decision-id, x-arbiter-strategy, x-arbiter-provider, x-arbiter-model, x-arbiter-attempts, x-arbiter-fallback-used, x-arbiter-escalated, x-arbiter-escalation-trigger, x-arbiter-overhead-ms, x-arbiter-upstream-ms, x-arbiter-ttft-ms, x-arbiter-cache, x-arbiter-cache-match, x-arbiter-decision-trace, x-ratelimit-remaining'
        );
        if (request.method === 'OPTIONS') {
          return reply.status(204).send();
        }
      }
    });
  }

  // Protect all /v1/* inference, routing simulation, budget, and model endpoints with timing-safe SHA-256 auth
  app.addHook('onRequest', async (request, reply) => {
    const urlPath = request.url.split('?')[0] ?? request.url;
    if (!urlPath.startsWith('/v1/')) {
      return;
    }

    const token = authenticator.extractTokenFromHeaders({
      authorization:
        typeof request.headers.authorization === 'string'
          ? request.headers.authorization
          : undefined,
      'x-api-key':
        typeof request.headers['x-api-key'] === 'string'
          ? request.headers['x-api-key']
          : undefined,
    });

    const authContext = authenticator.verify(token);
    if (!authContext) {
      const errorBody: OpenAIErrorResponse = {
        error: {
          message: 'Invalid or missing API key.',
          type: 'authentication_error',
          param: null,
          code: 'invalid_api_key',
        },
      };
      return reply.status(401).send(errorBody);
    }

    request.authContext = authContext;
  });

  app.setErrorHandler((err: FastifyError | ProviderError | Error, _request, reply) => {
    if (err instanceof ProviderError) {
      const status = err.httpStatus === 499 ? 499 : err.httpStatus;
      if (err.retryAfterMs !== undefined) {
        reply.header('retry-after', String(Math.ceil(err.retryAfterMs / 1000)));
      }
      return reply.status(status).send(err.toOpenAIError());
    }

    if (hasZodFastifySchemaValidationErrors(err)) {
      const firstIssue = err.validation[0];
      const param = firstIssue?.instancePath
        ? firstIssue.instancePath.replace(/^\//, '').replace(/\//g, '.')
        : null;
      const body: OpenAIErrorResponse = {
        error: {
          message: redactSecrets(firstIssue?.message ?? 'Request validation failed.'),
          type: 'invalid_request_error',
          param,
          code: 'invalid_request',
        },
      };
      return reply.status(400).send(body);
    }

    const fastifyErr = err as FastifyError;
    const statusCode =
      typeof fastifyErr.statusCode === 'number' && fastifyErr.statusCode >= 400
        ? fastifyErr.statusCode
        : 500;

    const body: OpenAIErrorResponse = {
      error: {
        message:
          statusCode >= 500
            ? 'Internal gateway error.'
            : redactSecrets(fastifyErr.message || 'Bad request.'),
        type: statusCode >= 500 ? 'server_error' : 'invalid_request_error',
        param: null,
        code: statusCode >= 500 ? 'internal_error' : 'bad_request',
      },
    };
    return reply.status(statusCode).send(body);
  });

  registerHealthRoutes(app, options.catalog, version);
  registerModelsRoutes(app, options.catalog);
  registerChatCompletionsRoutes(app, options.catalog, routingEngine, {
    upstreamTimeoutMs,
    environment,
    rateLimitRpm: options.rateLimitRpm ?? 600,
    rateLimiter,
    budgetStore,
    executor,
    tracer: tracerHandle.tracer,
    telemetrySink: options.telemetrySink,
    responseCache: options.responseCache,
    escalationPolicy: options.escalationPolicy,
    onTelemetryEvent: recordRecentDecision,
  });
  registerRoutingSimulateRoutes(app, routingEngine, { environment });
  registerProjectBudgetRoutes(app, budgetStore);
  registerControlPlaneRoutes(app, {
    catalog: options.catalog,
    policyEngine,
    circuitBreaker,
    healthPort,
    budgetStore,
    evaluationProfilePort: options.evaluationProfilePort,
    responseCache: options.responseCache,
    environment,
    getRecentDecisionsForProject: (projectId) => [
      ...(recentDecisionsByProject.get(projectId) ?? []),
    ],
  });

  app.addHook('onClose', async () => {
    await tracerHandle.shutdown();
  });

  return app;
}
