import { buildGatewayApp } from './app.js';
import {
  createCatalogFromEnv,
  loadEnvConfig,
  loadPoliciesFromEnv,
  parseApiKeyEntries,
} from './config.js';

async function main(): Promise<void> {
  const config = loadEnvConfig();
  const catalog = createCatalogFromEnv(config);
  const apiKeys = parseApiKeyEntries(config.ARBITERGATE_API_KEYS);
  const policies = loadPoliciesFromEnv(config);

  const app = await buildGatewayApp({
    catalog,
    apiKeys,
    policies,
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
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.HOST, port: config.PORT });
}

void main();
