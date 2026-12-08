import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BudgetStorePort, RateLimiterPort } from '@arbitergate/core';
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
  const apiKeys = parseApiKeyEntries(config.ARBITERGATE_API_KEYS);
  const policies = loadPoliciesFromEnv(config);

  const cleanups: Array<() => Promise<void>> = [];
  let budgetStore: BudgetStorePort | undefined;
  let rateLimiter: RateLimiterPort | undefined;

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
  }

  const app = await buildGatewayApp({
    catalog,
    apiKeys,
    policies,
    budgetStore,
    rateLimiter,
    rateLimitRpm: config.RATE_LIMIT_RPM,
    environment: config.NODE_ENV,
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
