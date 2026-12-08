import {
  PolicyDocumentSchema,
  type ModelDescriptor,
  type RoutingPolicy,
} from '@arbitergate/contracts';
import { DEFAULT_SECURITY_POLICIES } from '@arbitergate/core';
import {
  AnthropicAdapter,
  OllamaAdapter,
  createDeepSeekAdapter,
  createOpenAIAdapter,
} from '@arbitergate/providers';
import { z } from 'zod';
import type { ApiKeyEntry } from './services/api-key-auth.js';
import { ModelCatalog } from './services/model-catalog.js';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(2 * 1024 * 1024),
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_RPM: z.coerce.number().int().positive().default(600),
  DATABASE_URL: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  VALKEY_URL: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  ARBITERGATE_API_KEYS: z.string().default(''),
  ARBITERGATE_ADMIN_API_KEYS: z.string().default(''),
  ARBITERGATE_POLICIES_JSON: z.string().optional(),
  ALLOW_PRIVATE_PROVIDER_HOSTS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  OPENAI_API_KEY: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  OPENAI_BASE_URL: z.string().default('https://api.openai.com/v1'),
  OPENAI_MODELS: z.string().default('gpt-4o-mini,gpt-4o'),

  DEEPSEEK_API_KEY: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  DEEPSEEK_BASE_URL: z.string().default('https://api.deepseek.com/v1'),
  DEEPSEEK_MODELS: z.string().default('deepseek-chat,deepseek-reasoner'),

  ANTHROPIC_API_KEY: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  ANTHROPIC_BASE_URL: z.string().default('https://api.anthropic.com'),
  ANTHROPIC_MODELS: z.string().default('claude-sonnet-4-5,claude-haiku-4-5'),

  OLLAMA_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  OLLAMA_BASE_URL: z.string().default('http://127.0.0.1:11434'),
  OLLAMA_MODELS: z.string().default('qwen2.5:7b,llama3.2'),

  OTEL_EXPORTER_OTLP_ENDPOINT: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),

  EVALLOOM_ENDPOINT: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  EVALLOOM_API_KEY: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  EVALLOOM_PROJECT_ID: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  EVALUATION_PROFILE_FILE: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),

  // Phase 5: Safe Model Escalation, Response Cache & Optional Dev Project Budgets
  SAFE_ESCALATION_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  SAFE_ESCALATION_MAX_HOPS: z.coerce.number().int().min(0).max(3).default(1),
  RESPONSE_CACHE_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  RESPONSE_CACHE_MODE: z.enum(['exact', 'semantic']).default('exact'),
  RESPONSE_CACHE_TTL_MS: z.coerce.number().int().positive().default(300_000),
  RESPONSE_CACHE_MAX_ENTRIES: z.coerce.number().int().positive().default(1_000),
  RESPONSE_CACHE_SIMILARITY_THRESHOLD: z.coerce.number().min(0.5).max(1).default(0.9),
  ARBITERGATE_PROJECT_BUDGETS_JSON: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  CORS_ALLOWED_ORIGINS: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
});

export type GatewayEnvConfig = z.infer<typeof EnvSchema>;

export function loadEnvConfig(env: NodeJS.ProcessEnv = process.env): GatewayEnvConfig {
  return EnvSchema.parse(env);
}

export function parseCsvList(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function parseApiKeyEntries(raw: string, adminRaw = ''): ApiKeyEntry[] {
  const projectKeys: ApiKeyEntry[] = parseCsvList(raw).map((entry, idx) => {
    // Supports "admin:<projectId>:<secret>", "<projectId>:<secret>", or "<secret>"
    const parts = entry.split(':');
    if (parts.length >= 3 && parts[0]?.trim().toLowerCase() === 'admin') {
      const projectId = parts[1]!.trim() || 'default';
      const secret = parts.slice(2).join(':').trim();
      if (secret) {
        return { id: `env_admin_key_${idx}`, projectId, secret, role: 'admin' };
      }
    }
    const colonIndex = entry.indexOf(':');
    if (colonIndex > 0) {
      const projectId = entry.slice(0, colonIndex).trim();
      const secret = entry.slice(colonIndex + 1).trim();
      if (projectId && secret) {
        return { id: `env_key_${idx}`, projectId, secret, role: 'project' };
      }
    }
    return { id: `env_key_${idx}`, projectId: 'default', secret: entry, role: 'project' };
  });

  const adminKeys: ApiKeyEntry[] = parseCsvList(adminRaw).map((entry, idx) => {
    const colonIndex = entry.indexOf(':');
    if (colonIndex > 0) {
      const projectId = entry.slice(0, colonIndex).trim();
      const secret = entry.slice(colonIndex + 1).trim();
      if (projectId && secret) {
        return { id: `env_admin_${idx}`, projectId, secret, role: 'admin' };
      }
    }
    return { id: `env_admin_${idx}`, projectId: 'default', secret: entry, role: 'admin' };
  });

  return [...projectKeys, ...adminKeys];
}

function buildDefaultDescriptor(
  provider: ModelDescriptor['provider'],
  providerModelId: string,
  execution: 'local' | 'cloud'
): ModelDescriptor {
  return {
    id: `${provider}/${providerModelId}`,
    provider,
    providerModelId,
    displayName: `${provider}/${providerModelId}`,
    capabilities: {
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      vision: false,
      reasoning: providerModelId.includes('reasoner'),
      contextWindow: execution === 'local' ? 32_768 : 128_000,
      execution,
    },
    pricing: {
      version: '2026-12',
      effectiveFrom: '2026-12-01T00:00:00.000Z',
      inputPer1MUsd: 0,
      outputPer1MUsd: 0,
      currency: 'USD',
    },
    enabled: true,
    priority: execution === 'local' ? 10 : 50,
    tags: [execution, provider],
  };
}

export function loadPoliciesFromEnv(config: GatewayEnvConfig): RoutingPolicy[] {
  if (!config.ARBITERGATE_POLICIES_JSON || !config.ARBITERGATE_POLICIES_JSON.trim()) {
    return DEFAULT_SECURITY_POLICIES;
  }
  const parsed = JSON.parse(config.ARBITERGATE_POLICIES_JSON) as unknown;
  const doc = PolicyDocumentSchema.parse(parsed);
  return doc.policies;
}

export function createCatalogFromEnv(config: GatewayEnvConfig): ModelCatalog {
  const catalog = new ModelCatalog();
  const cloudSsrf = { allowPrivateHosts: config.ALLOW_PRIVATE_PROVIDER_HOSTS };

  if (config.OPENAI_API_KEY) {
    const adapter = createOpenAIAdapter({
      apiKey: config.OPENAI_API_KEY,
      baseUrl: config.OPENAI_BASE_URL,
      defaultTimeoutMs: config.UPSTREAM_TIMEOUT_MS,
      ssrf: cloudSsrf,
    });
    for (const modelId of parseCsvList(config.OPENAI_MODELS)) {
      catalog.register(buildDefaultDescriptor('openai', modelId, 'cloud'), adapter);
    }
  }

  if (config.DEEPSEEK_API_KEY) {
    const adapter = createDeepSeekAdapter({
      apiKey: config.DEEPSEEK_API_KEY,
      baseUrl: config.DEEPSEEK_BASE_URL,
      defaultTimeoutMs: config.UPSTREAM_TIMEOUT_MS,
      ssrf: cloudSsrf,
    });
    for (const modelId of parseCsvList(config.DEEPSEEK_MODELS)) {
      catalog.register(buildDefaultDescriptor('deepseek', modelId, 'cloud'), adapter);
    }
  }

  if (config.ANTHROPIC_API_KEY) {
    const adapter = new AnthropicAdapter({
      apiKey: config.ANTHROPIC_API_KEY,
      baseUrl: config.ANTHROPIC_BASE_URL,
      defaultTimeoutMs: config.UPSTREAM_TIMEOUT_MS,
      ssrf: cloudSsrf,
    });
    for (const modelId of parseCsvList(config.ANTHROPIC_MODELS)) {
      catalog.register(buildDefaultDescriptor('anthropic', modelId, 'cloud'), adapter);
    }
  }

  if (config.OLLAMA_ENABLED) {
    let ollamaHost = '127.0.0.1';
    try {
      ollamaHost = new URL(config.OLLAMA_BASE_URL).hostname;
    } catch {
      // Handled by SSRF guard during request execution
    }
    const adapter = new OllamaAdapter({
      baseUrl: config.OLLAMA_BASE_URL,
      defaultTimeoutMs: config.UPSTREAM_TIMEOUT_MS,
      ssrf: {
        allowPrivateHosts: config.ALLOW_PRIVATE_PROVIDER_HOSTS,
        allowedPrivateHosts: ['127.0.0.1', 'localhost', '::1', ollamaHost],
      },
    });
    for (const modelId of parseCsvList(config.OLLAMA_MODELS)) {
      catalog.register(buildDefaultDescriptor('ollama', modelId, 'local'), adapter);
    }
  }

  return catalog;
}
