import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  InMemoryBudgetStore,
  InMemoryResponseCache,
  type BudgetStorePort,
  type EvaluationProfilePort,
  type RateLimiterPort,
  type ResponseCachePort,
  type TelemetrySinkPort,
} from '@arbitergate/core';
import { EvalLoomProfileLoader, EvalLoomTelemetrySink } from '@arbitergate/evalloom';
import {
  PostgresBudgetStore,
  ValkeyBudgetStore,
  ValkeyRateLimiter,
  createPostgresClient,
  createValkeyClient,
} from '@arbitergate/persistence';
import { buildGatewayApp } from './app.js';
import {
  createCatalogFromEnv,
  loadEnvConfig,
  loadPoliciesFromEnv,
  parseApiKeyEntries,
} from './config.js';

function loadDotEnvIfPresent(): void {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(process.cwd(), '.env'),
    resolve(currentDir, '../../../.env'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      process.loadEnvFile(candidate);
      return;
    }
  }
}

async function main(): Promise<void> {
  loadDotEnvIfPresent();

  const config = loadEnvConfig();
  const catalog = createCatalogFromEnv(config);
  const apiKeys = parseApiKeyEntries(
    config.ARBITERGATE_API_KEYS,
    config.ARBITERGATE_ADMIN_API_KEYS
  );
  const policies = loadPoliciesFromEnv(config);

  const cleanups: Array<() => Promise<void>> = [];
  let budgetStore: BudgetStorePort | undefined;
  let rateLimiter: RateLimiterPort | undefined;
  let telemetrySink: TelemetrySinkPort | undefined;
  let evaluationProfilePort: EvaluationProfilePort | undefined;

  if (config.VALKEY_URL) {
    const valkey = createValkeyClient(config.VALKEY_URL);
    try {
      await valkey.connect();
      rateLimiter = new ValkeyRateLimiter(valkey);
      budgetStore = new ValkeyBudgetStore(valkey);
      cleanups.push(async () => {
        await valkey.quit().catch(() => undefined);
      });
    } catch (err) {
      await valkey.quit().catch(() => undefined);
      if (config.NODE_ENV === 'production') {
        throw err;
      }
      console.warn(
        '[ArbiterGate] Valkey unreachable in development mode — falling back to in-memory rate limiter and budget store.'
      );
    }
  } else if (config.DATABASE_URL) {
    const pg = createPostgresClient(config.DATABASE_URL);
    budgetStore = new PostgresBudgetStore(pg.pool);
    cleanups.push(async () => {
      await pg.close().catch(() => undefined);
    });
  } else if (config.ARBITERGATE_PROJECT_BUDGETS_JSON) {
    const parsedBudgets = JSON.parse(config.ARBITERGATE_PROJECT_BUDGETS_JSON) as Record<
      string,
      number
    >;
    const memBudgets = new InMemoryBudgetStore();
    for (const [projectId, limitUsd] of Object.entries(parsedBudgets)) {
      if (typeof limitUsd === 'number' && limitUsd > 0) {
        memBudgets.configureProject({ projectId, limitUsd });
      }
    }
    budgetStore = memBudgets;
  }

  let responseCache: ResponseCachePort | undefined;
  if (config.RESPONSE_CACHE_ENABLED) {
    responseCache = new InMemoryResponseCache({
      mode: config.RESPONSE_CACHE_MODE,
      ttlMs: config.RESPONSE_CACHE_TTL_MS,
      maxEntries: config.RESPONSE_CACHE_MAX_ENTRIES,
      similarityThreshold: config.RESPONSE_CACHE_SIMILARITY_THRESHOLD,
    });
  }

  // Optional fail-open EvalLoom telemetry exporter (ADR-0006)
  if (config.EVALLOOM_ENDPOINT) {
    const evalSink = new EvalLoomTelemetrySink({
      endpoint: config.EVALLOOM_ENDPOINT,
      apiKey: config.EVALLOOM_API_KEY,
      projectId: config.EVALLOOM_PROJECT_ID,
      captureMode: 'redacted',
      flushIntervalMs: 5_000,
    });
    telemetrySink = evalSink;
    cleanups.push(async () => {
      await evalSink.shutdown();
    });
  }

  // Optional standalone JSON or EvalLoom-synced EvaluationProfile loader (ADR-0006)
  if (config.EVALUATION_PROFILE_FILE || (config.EVALLOOM_ENDPOINT && config.EVALLOOM_PROJECT_ID)) {
    const loader = new EvalLoomProfileLoader({
      filePath: config.EVALUATION_PROFILE_FILE,
      endpoint: config.EVALLOOM_ENDPOINT,
      apiKey: config.EVALLOOM_API_KEY,
      projectId: config.EVALLOOM_PROJECT_ID,
      pollIntervalMs: config.EVALLOOM_ENDPOINT ? 60_000 : undefined,
    });
    if (config.EVALUATION_PROFILE_FILE) {
      await loader.loadFromFile().catch((err: unknown) => {
        console.warn('[ArbiterGate] Failed to load EVALUATION_PROFILE_FILE:', err);
      });
    }
    if (config.EVALLOOM_ENDPOINT && config.EVALLOOM_PROJECT_ID) {
      void loader.syncFromRemote();
    }
    evaluationProfilePort = loader;
    cleanups.push(async () => {
      loader.stop();
    });
  }

  const app = await buildGatewayApp({
    catalog,
    apiKeys,
    policies,
    budgetStore,
    rateLimiter,
    rateLimitRpm: config.RATE_LIMIT_RPM,
    telemetrySink,
    evaluationProfilePort,
    responseCache,
    escalationPolicy: {
      enabled: config.SAFE_ESCALATION_ENABLED,
      maxHops: config.SAFE_ESCALATION_MAX_HOPS,
    },
    otlpEndpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
    environment: config.NODE_ENV,
    ...(config.CORS_ALLOWED_ORIGINS
      ? {
          corsAllowedOrigins: config.CORS_ALLOWED_ORIGINS.split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        }
      : {}),
    bodyLimitBytes: config.BODY_LIMIT_BYTES,
    upstreamTimeoutMs: config.UPSTREAM_TIMEOUT_MS,
    logLevel: config.LOG_LEVEL,
  });

  if (apiKeys.length === 0) {
    app.log.warn(
      'ARBITERGATE_API_KEYS is empty; all /v1/* requests will be rejected with 401 until at least one key is configured.'
    );
  }

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'Shutting down ArbiterGate gateway');
    await app.close();
    for (const cleanup of cleanups) {
      await cleanup();
    }
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.HOST, port: config.PORT });
}

void main();
