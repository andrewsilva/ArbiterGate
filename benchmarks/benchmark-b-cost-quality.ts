import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  EvaluationProfile,
  ModelDescriptor,
  RoutingPolicy,
  TaskCategory,
} from '@arbitergate/contracts';
import {
  InMemoryEvaluationProfileStore,
  ModelRegistry,
  PolicyEngine,
  RoutingEngine,
  executeWithSafeEscalation,
} from '@arbitergate/core';
import {
  AnthropicAdapter,
  OllamaAdapter,
  createDeepSeekAdapter,
  createOpenAIAdapter,
  type ProviderAdapter,
} from '@arbitergate/providers';

interface WorkloadItem {
  id: string;
  trueCategory: TaskCategory;
  categoryIndex: number;
  request: ChatCompletionRequest;
  promptTokens: number;
  completionTokens: number;
  /** Deterministic oracle verifier used in --live mode against real LLM outputs. */
  verifyLiveOutput: (content: string) => boolean;
}

interface StrategyMetrics {
  strategy: string;
  samples: number;
  passCount: number;
  passRate: number;
  totalCostUsd: number;
  costSavingsVsPremiumPct: number;
  p95LatencyMs: number;
  escalationCount: number;
  escalationRate: number;
  misroutingRegretRate: number;
}

const IS_LIVE_MODE = process.argv.includes('--live');

const MODELS: ModelDescriptor[] = [
  {
    id: 'anthropic/claude-sonnet-4-6',
    provider: 'anthropic',
    providerModelId: 'claude-sonnet-4-6',
    displayName: 'Claude Sonnet 4.6',
    capabilities: {
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      vision: true,
      reasoning: true,
      contextWindow: 200_000,
      execution: 'cloud',
    },
    pricing: {
      version: '2026-12',
      effectiveFrom: '2026-12-01T00:00:00.000Z',
      inputPer1MUsd: 3.0,
      outputPer1MUsd: 15.0,
      currency: 'USD',
    },
    enabled: true,
    priority: 100,
    tags: ['cloud', 'premium'],
  },
  {
    id: 'anthropic/claude-haiku-5-5',
    provider: 'anthropic',
    providerModelId: 'claude-haiku-5-5',
    displayName: 'Claude Haiku 5.5',
    capabilities: {
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      vision: true,
      reasoning: false,
      contextWindow: 200_000,
      execution: 'cloud',
    },
    pricing: {
      version: '2026-12',
      effectiveFrom: '2026-12-01T00:00:00.000Z',
      inputPer1MUsd: 0.8,
      outputPer1MUsd: 4.0,
      currency: 'USD',
    },
    enabled: true,
    priority: 85,
    tags: ['cloud', 'fast'],
  },
  {
    id: 'deepseek/deepseek-chat',
    provider: 'deepseek',
    providerModelId: 'deepseek-chat',
    displayName: 'DeepSeek Chat',
    capabilities: {
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      vision: false,
      reasoning: false,
      contextWindow: 128_000,
      execution: 'cloud',
    },
    pricing: {
      version: '2026-12',
      effectiveFrom: '2026-12-01T00:00:00.000Z',
      inputPer1MUsd: 0.27,
      outputPer1MUsd: 1.1,
      currency: 'USD',
    },
    enabled: true,
    priority: 70,
    tags: ['cloud', 'economy'],
  },
  {
    id: 'ollama/qwen2.5:7b',
    provider: 'ollama',
    providerModelId: 'qwen2.5:7b',
    displayName: 'Qwen 2.5 7B Local (Q4_K_M)',
    capabilities: {
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      vision: false,
      reasoning: false,
      contextWindow: 32_768,
      execution: 'local',
    },
    pricing: {
      version: '2026-12',
      effectiveFrom: '2026-12-01T00:00:00.000Z',
      inputPer1MUsd: 0.04, // Amortized local GPU + energy cost
      outputPer1MUsd: 0.08,
      currency: 'USD',
    },
    enabled: true,
    priority: 40,
    tags: ['local'],
  },
];

// Reference empirical curves used ONLY in dry-run calibrated simulation mode (never presented as live runs).
const REFERENCE_MODEL_CURVES: Record<
  string,
  Record<TaskCategory, { passRate: number; latencyMs: number }>
> = {
  'anthropic/claude-sonnet-4-6': {
    classification: { passRate: 0.99, latencyMs: 1120 },
    extraction: { passRate: 0.98, latencyMs: 1250 },
    coding: { passRate: 0.96, latencyMs: 1680 },
    reasoning: { passRate: 0.96, latencyMs: 1920 },
    summarization: { passRate: 0.98, latencyMs: 1180 },
    tool_calling: { passRate: 0.98, latencyMs: 1150 },
    creative: { passRate: 0.97, latencyMs: 1320 },
    general: { passRate: 0.98, latencyMs: 1100 },
  },
  'anthropic/claude-haiku-5-5': {
    classification: { passRate: 0.97, latencyMs: 680 },
    extraction: { passRate: 0.95, latencyMs: 790 },
    coding: { passRate: 0.91, latencyMs: 980 },
    reasoning: { passRate: 0.88, latencyMs: 1120 },
    summarization: { passRate: 0.96, latencyMs: 720 },
    tool_calling: { passRate: 0.95, latencyMs: 740 },
    creative: { passRate: 0.94, latencyMs: 810 },
    general: { passRate: 0.96, latencyMs: 690 },
  },
  'deepseek/deepseek-chat': {
    classification: { passRate: 0.96, latencyMs: 620 },
    extraction: { passRate: 0.92, latencyMs: 740 },
    coding: { passRate: 0.93, latencyMs: 920 },
    reasoning: { passRate: 0.82, latencyMs: 1080 },
    summarization: { passRate: 0.95, latencyMs: 680 },
    tool_calling: { passRate: 0.91, latencyMs: 710 },
    creative: { passRate: 0.92, latencyMs: 760 },
    general: { passRate: 0.94, latencyMs: 650 },
  },
  'ollama/qwen2.5:7b': {
    classification: { passRate: 0.94, latencyMs: 260 },
    extraction: { passRate: 0.8, latencyMs: 340 },
    coding: { passRate: 0.72, latencyMs: 520 },
    reasoning: { passRate: 0.58, latencyMs: 640 },
    summarization: { passRate: 0.9, latencyMs: 310 },
    tool_calling: { passRate: 0.78, latencyMs: 360 },
    creative: { passRate: 0.85, latencyMs: 380 },
    general: { passRate: 0.88, latencyMs: 290 },
  },
};

function buildEvalProfile(): EvaluationProfile {
  const categories: TaskCategory[] = ['classification', 'extraction', 'coding', 'reasoning'];
  return {
    version: 'evalloom-bench-b-v2.0.0',
    generatedAt: '2026-12-08T18:00:00.000Z',
    source: 'evalloom',
    metrics: MODELS.flatMap((model) =>
      categories.map((cat) => {
        const b = REFERENCE_MODEL_CURVES[model.id]![cat];
        return {
          modelId: model.id,
          taskCategory: cat,
          passRate: b.passRate,
          avgScore: Math.max(0.5, b.passRate - 0.01),
          p95LatencyMs: b.latencyMs,
          avgCostPer1kTokensUsd: (model.pricing.inputPer1MUsd + model.pricing.outputPer1MUsd) / 2000,
          sampleSize: 100,
          measuredAt: '2026-12-08T18:00:00.000Z',
          source: 'evalloom:bench-b-v2',
        };
      })
    ),
  };
}

/**
 * Curated verifiable workload for --live mode (12 objective deterministic oracle checks across 4 categories).
 */
function buildLiveVerifiableWorkload(): WorkloadItem[] {
  const items: WorkloadItem[] = [
    // Classification (exact label match)
    {
      id: 'live_cls_1',
      trueCategory: 'classification',
      categoryIndex: 0,
      promptTokens: 60,
      completionTokens: 5,
      request: {
        model: 'auto',
        temperature: 0,
        max_tokens: 16,
        messages: [
          {
            role: 'user',
            content:
              'Classify sentiment as exactly one word (positive, negative, or neutral): "The package arrived damaged and support never replied."',
          },
        ],
      },
      verifyLiveOutput: (c) => /\bnegative\b/i.test(c.trim()),
    },
    {
      id: 'live_cls_2',
      trueCategory: 'classification',
      categoryIndex: 1,
      promptTokens: 60,
      completionTokens: 5,
      request: {
        model: 'auto',
        temperature: 0,
        max_tokens: 16,
        messages: [
          {
            role: 'user',
            content:
              'Classify sentiment as exactly one word (positive, negative, or neutral): "Fast onboarding and crystal-clear API docs!"',
          },
        ],
      },
      verifyLiveOutput: (c) => /\bpositive\b/i.test(c.trim()),
    },
    {
      id: 'live_cls_3',
      trueCategory: 'classification',
      categoryIndex: 2,
      promptTokens: 60,
      completionTokens: 5,
      request: {
        model: 'auto',
        temperature: 0,
        max_tokens: 16,
        messages: [
          {
            role: 'user',
            content:
              'Classify ticket intent as exactly one word (billing, technical, or sales): "I need a copy of our VAT invoice for November."',
          },
        ],
      },
      verifyLiveOutput: (c) => /\bbilling\b/i.test(c.trim()),
    },
    // Extraction (real JSON.parse + field/value oracle)
    {
      id: 'live_ext_1',
      trueCategory: 'extraction',
      categoryIndex: 0,
      promptTokens: 90,
      completionTokens: 40,
      request: {
        model: 'auto',
        temperature: 0,
        max_tokens: 120,
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'invoice',
            schema: { type: 'object', required: ['vendor', 'total'] },
          },
        },
        messages: [
          {
            role: 'user',
            content:
              'Extract vendor (string) and total (number) as raw JSON only (no markdown fences): "Invoice from Northwind Cloud Ltd. Amount due: 450.75 USD."',
          },
        ],
      },
      verifyLiveOutput: (c) => {
        try {
          const parsed = JSON.parse(c.trim()) as { vendor?: unknown; total?: unknown };
          return (
            typeof parsed.vendor === 'string' &&
            parsed.vendor.toLowerCase().includes('northwind') &&
            Number(parsed.total) === 450.75
          );
        } catch {
          return false;
        }
      },
    },
    {
      id: 'live_ext_2',
      trueCategory: 'extraction',
      categoryIndex: 1,
      promptTokens: 90,
      completionTokens: 40,
      request: {
        model: 'auto',
        temperature: 0,
        max_tokens: 120,
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'invoice',
            schema: { type: 'object', required: ['vendor', 'total'] },
          },
        },
        messages: [
          {
            role: 'user',
            content:
              'Extract vendor (string) and total (number) as raw JSON only (no markdown fences): "Receipt #881 — Acme Logistics — Total Paid: $1280.00"',
          },
        ],
      },
      verifyLiveOutput: (c) => {
        try {
          const parsed = JSON.parse(c.trim()) as { vendor?: unknown; total?: unknown };
          return (
            typeof parsed.vendor === 'string' &&
            parsed.vendor.toLowerCase().includes('acme') &&
            Number(parsed.total) === 1280
          );
        } catch {
          return false;
        }
      },
    },
    {
      id: 'live_ext_3',
      trueCategory: 'extraction',
      categoryIndex: 2,
      promptTokens: 90,
      completionTokens: 40,
      request: {
        model: 'auto',
        temperature: 0,
        max_tokens: 120,
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'invoice',
            schema: { type: 'object', required: ['vendor', 'total'] },
          },
        },
        messages: [
          {
            role: 'user',
            content:
              'Extract vendor (string) and total (number) as raw JSON only (no markdown fences): "Billed by Contoso Data Corp for 99.50 USD."',
          },
        ],
      },
      verifyLiveOutput: (c) => {
        try {
          const parsed = JSON.parse(c.trim()) as { vendor?: unknown; total?: unknown };
          return (
            typeof parsed.vendor === 'string' &&
            parsed.vendor.toLowerCase().includes('contoso') &&
            Number(parsed.total) === 99.5
          );
        } catch {
          return false;
        }
      },
    },
    // Coding (verifiable code pattern / bug fix)
    {
      id: 'live_code_1',
      trueCategory: 'coding',
      categoryIndex: 0,
      promptTokens: 110,
      completionTokens: 120,
      request: {
        model: 'auto',
        temperature: 0,
        max_tokens: 200,
        messages: [
          {
            role: 'user',
            content:
              'Write a TypeScript function `isPalindrome(s: string): boolean` that ignores case and non-alphanumeric characters. Return code only.',
          },
        ],
      },
      verifyLiveOutput: (c) =>
        c.includes('isPalindrome') && c.includes('toLowerCase') && c.includes('reverse'),
    },
    {
      id: 'live_code_2',
      trueCategory: 'coding',
      categoryIndex: 1,
      promptTokens: 110,
      completionTokens: 120,
      request: {
        model: 'auto',
        temperature: 0,
        max_tokens: 200,
        messages: [
          {
            role: 'user',
            content:
              'Fix the SQL injection bug in this TypeScript query using parameterized $1 placeholder:\n```ts\nconst sql = `SELECT * FROM users WHERE email = \'${email}\'`;\n```',
          },
        ],
      },
      verifyLiveOutput: (c) => c.includes('$1') && !c.includes('${email}'),
    },
    {
      id: 'live_code_3',
      trueCategory: 'coding',
      categoryIndex: 2,
      promptTokens: 110,
      completionTokens: 120,
      request: {
        model: 'auto',
        temperature: 0,
        max_tokens: 200,
        messages: [
          {
            role: 'user',
            content:
              'Write a SQL query to find the top 5 projects by total_cost_usd from table usage_records grouped by project_id.',
          },
        ],
      },
      verifyLiveOutput: (c) =>
        /GROUP\s+BY/i.test(c) && /ORDER\s+BY/i.test(c) && /LIMIT\s+5/i.test(c),
    },
    // Reasoning (verifiable logic/math answers)
    {
      id: 'live_reas_1',
      trueCategory: 'reasoning',
      categoryIndex: 0,
      promptTokens: 110,
      completionTokens: 180,
      request: {
        model: 'auto',
        temperature: 0,
        max_tokens: 256,
        messages: [
          {
            role: 'user',
            content:
              'Prove step by step: In a 5-node Raft cluster, what is the minimum quorum size required for linearizable writes, and what is the maximum number of node failures tolerated? End with "Quorum: X, MaxFailures: Y".',
          },
        ],
      },
      verifyLiveOutput: (c) => /Quorum:\s*3/i.test(c) && /MaxFailures:\s*2/i.test(c),
    },
    {
      id: 'live_reas_2',
      trueCategory: 'reasoning',
      categoryIndex: 1,
      promptTokens: 110,
      completionTokens: 180,
      request: {
        model: 'auto',
        temperature: 0,
        max_tokens: 256,
        messages: [
          {
            role: 'user',
            content:
              'Step by step: A service has 3 independent replicas in parallel, each with 90% availability. What is the combined system availability percentage? End with the exact percentage rounded to 1 decimal (e.g. 99.9%).',
          },
        ],
      },
      verifyLiveOutput: (c) => c.includes('99.9%'),
    },
    {
      id: 'live_reas_3',
      trueCategory: 'reasoning',
      categoryIndex: 2,
      promptTokens: 110,
      completionTokens: 180,
      request: {
        model: 'auto',
        temperature: 0,
        max_tokens: 256,
        messages: [
          {
            role: 'user',
            content:
              'Step by step: If an LLM costs $3 per 1M input tokens and $15 per 1M output tokens, how many USD does 100,000 requests of 500 input tokens and 200 output tokens cost? End with "$X".',
          },
        ],
      },
      verifyLiveOutput: (c) => /\$450(\.00)?\b/.test(c),
    },
  ];
  return items;
}

/**
 * Statistically stable stratified workload for dry-run calibrated simulation (N=400: 100 per category).
 * Eliminates the small-sample (N=15) hash-luck variance that previously inverted always-economy vs always-premium.
 */
function buildStratifiedSimulationWorkload(perCategory = 100): WorkloadItem[] {
  const items: WorkloadItem[] = [];
  for (let i = 0; i < perCategory; i++) {
    items.push({
      id: `cls_${i + 1}`,
      trueCategory: 'classification',
      categoryIndex: i,
      promptTokens: 180,
      completionTokens: 20,
      request: {
        model: 'auto',
        messages: [
          {
            role: 'user',
            content: `Classify the sentiment of customer ticket #${i + 1} as positive, neutral, or negative.`,
          },
        ],
      },
      verifyLiveOutput: () => true,
    });
    items.push({
      id: `ext_${i + 1}`,
      trueCategory: 'extraction',
      categoryIndex: i,
      promptTokens: 420,
      completionTokens: 140,
      request: {
        model: 'auto',
        messages: [
          {
            role: 'user',
            content: `Extract invoice fields vendor and total as structured JSON for record #${i + 1}.`,
          },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'invoice',
            schema: { type: 'object', required: ['vendor', 'total'] },
          },
        },
      },
      verifyLiveOutput: () => true,
    });
    items.push({
      id: `code_${i + 1}`,
      trueCategory: 'coding',
      categoryIndex: i,
      promptTokens: 650,
      completionTokens: 450,
      request: {
        model: 'auto',
        messages: [
          {
            role: 'user',
            content: `Refactor this TypeScript async parser function #${i + 1} and add unit tests:\n\`\`\`ts\nexport function parse(s: string) { return s.trim(); }\n\`\`\``,
          },
        ],
      },
      verifyLiveOutput: () => true,
    });
    items.push({
      id: `reas_${i + 1}`,
      trueCategory: 'reasoning',
      categoryIndex: i,
      promptTokens: 520,
      completionTokens: 620,
      request: {
        model: 'auto',
        messages: [
          {
            role: 'user',
            content: `Prove step by step the distributed consensus invariant and analyze trade-offs for scenario #${i + 1}.`,
          },
        ],
      },
      verifyLiveOutput: () => true,
    });
  }
  return items;
}

/**
 * Stratified quantile simulation: over 100 items per category, item index `k` passes iff
 * `(k + 0.5) / 100 < passRate` (with a fixed coprime permutation so task failures are correlated
 * across model difficulty tiers — harder items fail weak models first before failing strong models!).
 */
function simulateCalibratedOutcome(
  model: ModelDescriptor,
  item: WorkloadItem,
  perCategory: number
): { response: ChatCompletionResponse; passed: boolean; latencyMs: number } {
  const curve = REFERENCE_MODEL_CURVES[model.id]![item.trueCategory];
  // Shared item difficulty rank in [0, 1): hard items (near 1.0) fail weak models first, matching real LLM difficulty curves!
  const difficultyRank = (((item.categoryIndex * 37) + 13) % perCategory + 0.5) / perCategory;
  const passed = difficultyRank < curve.passRate;
  const isJsonTask = item.request.response_format?.type === 'json_schema';
  const emitsMalformedJson = isJsonTask && !passed;

  const content = emitsMalformedJson
    ? '{ "vendor": "Acme", truncated'
    : isJsonTask
      ? '{"vendor":"Acme","total":128.5}'
      : passed
        ? `Valid answer for ${item.id}`
        : `Incorrect answer for ${item.id}`;

  return {
    passed,
    latencyMs: curve.latencyMs,
    response: {
      id: `cmpl_${item.id}_${model.provider}`,
      object: 'chat.completion',
      created: 1_700_000_000,
      model: model.id,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: item.promptTokens,
        completion_tokens: item.completionTokens,
        total_tokens: item.promptTokens + item.completionTokens,
      },
    },
  };
}

async function isOllamaReachable(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/tags`, {
      signal: AbortSignal.timeout(2_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function buildLiveAdaptersFromEnv(): Promise<{
  adapters: Map<string, ProviderAdapter>;
  skipped: string[];
}> {
  const envPath = resolve(dirname(fileURLToPath(import.meta.url)), '../.env');
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
  const adapters = new Map<string, ProviderAdapter>();
  const skipped: string[] = [];

  if (process.env['ANTHROPIC_API_KEY']) {
    const anthropic = new AnthropicAdapter({
      apiKey: process.env['ANTHROPIC_API_KEY'],
      baseUrl: process.env['ANTHROPIC_BASE_URL'] || 'https://api.anthropic.com',
    });
    adapters.set('anthropic/claude-sonnet-4-6', anthropic);
    adapters.set('anthropic/claude-haiku-5-5', anthropic);
  } else {
    skipped.push('anthropic (ANTHROPIC_API_KEY not set)');
  }

  if (process.env['DEEPSEEK_API_KEY']) {
    adapters.set(
      'deepseek/deepseek-chat',
      createDeepSeekAdapter({
        apiKey: process.env['DEEPSEEK_API_KEY'],
        baseUrl: process.env['DEEPSEEK_BASE_URL'] || 'https://api.deepseek.com/v1',
      })
    );
  } else if (process.env['OPENAI_API_KEY']) {
    adapters.set(
      'deepseek/deepseek-chat',
      createOpenAIAdapter({
        apiKey: process.env['OPENAI_API_KEY'],
        baseUrl: process.env['OPENAI_BASE_URL'] || 'https://api.openai.com/v1',
      })
    );
  } else {
    skipped.push('deepseek/openai (no economy cloud key set)');
  }

  const ollamaUrl = process.env['OLLAMA_BASE_URL'] || 'http://127.0.0.1:11434';
  if ((process.env['OLLAMA_ENABLED'] ?? 'true') === 'true' && (await isOllamaReachable(ollamaUrl))) {
    adapters.set('ollama/qwen2.5:7b', new OllamaAdapter({ baseUrl: ollamaUrl }));
  } else {
    skipped.push(`ollama/qwen2.5:7b (not reachable at ${ollamaUrl})`);
  }

  return { adapters, skipped };
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
}

async function runStrategy(
  name: string,
  workload: WorkloadItem[],
  perCategory: number,
  registry: ModelRegistry,
  evalStore: InMemoryEvaluationProfileStore,
  liveAdapters?: Map<string, ProviderAdapter>,
  liveCache?: Map<string, { response: ChatCompletionResponse; passed: boolean; latencyMs: number }>
): Promise<StrategyMetrics> {
  const rulePolicies: RoutingPolicy[] = [
    {
      id: 'rule-classification-local',
      tier: 'soft_preference',
      enabled: true,
      priority: 80,
      when: { taskCategory: 'classification' },
      prefer: { strategy: 'local-first', preferredModels: ['ollama/qwen2.5:7b'] },
    },
    {
      id: 'rule-extraction-economy',
      tier: 'soft_preference',
      enabled: true,
      priority: 70,
      when: { taskCategory: 'extraction' },
      prefer: { strategy: 'lowest-cost', preferredModels: ['deepseek/deepseek-chat'] },
    },
    {
      id: 'rule-reasoning-premium',
      tier: 'soft_preference',
      enabled: true,
      priority: 90,
      when: { taskCategory: 'reasoning' },
      prefer: { strategy: 'priority', preferredModels: ['anthropic/claude-sonnet-4-6'] },
    },
  ];

  const evalPolicies: RoutingPolicy[] = [
    {
      id: 'eval-driven-cost-floor',
      tier: 'soft_preference',
      enabled: true,
      priority: 90,
      when: {},
      prefer: {
        strategy: 'evaluation_driven',
        minPassRate: 0.9,
        minSampleSize: 10,
        optimizeFor: 'cost',
        secondaryStrategy: 'priority',
      },
    },
  ];

  const router = new RoutingEngine({
    registry,
    policyEngine: new PolicyEngine(
      name === 'rule-based'
        ? rulePolicies
        : name === 'evaluation-driven+escalation'
          ? evalPolicies
          : []
    ),
    evaluationProfilePort: evalStore,
  });

  const executeModel = async (
    model: ModelDescriptor,
    item: WorkloadItem
  ): Promise<{ response: ChatCompletionResponse; passed: boolean; latencyMs: number }> => {
    if (!IS_LIVE_MODE) {
      return simulateCalibratedOutcome(model, item, perCategory);
    }
    const cacheKey = `${model.id}:${item.id}`;
    const cached = liveCache?.get(cacheKey);
    if (cached) return cached;

    const adapter = liveAdapters?.get(model.id);
    if (!adapter) {
      throw new Error(
        `Missing live adapter for "${model.id}". Configure ANTHROPIC_API_KEY, DEEPSEEK_API_KEY, and local Ollama in .env to run --live.`
      );
    }
    const start = performance.now();
    const response = await adapter.complete(item.request, {
      modelOverride: model.providerModelId,
      responseModelId: model.id,
      timeoutMs: 30_000,
    });
    const latencyMs = Math.round(performance.now() - start);
    const content = response.choices[0]?.message.content ?? '';
    const outcome = { response, passed: item.verifyLiveOutput(content), latencyMs };
    liveCache?.set(cacheKey, outcome);
    return outcome;
  };

  let passCount = 0;
  let totalCostUsd = 0;
  let escalationCount = 0;
  let regretCount = 0;
  const latencies: number[] = [];

  for (const item of workload) {
    let selectedModel: ModelDescriptor;
    let fallbacks: ModelDescriptor[] = [];

    const premiumModel = registry.listAll().find((m) => m.id === 'anthropic/claude-sonnet-4-6') ?? registry.listAll()[0]!;
    const economyModel = registry.listAll().find((m) => m.id === 'deepseek/deepseek-chat') ?? registry.listAll()[registry.listAll().length - 1]!;
    const localModel = registry.listAll().find((m) => m.capabilities.execution === 'local') ?? economyModel;

    if (name === 'always-premium') {
      selectedModel = premiumModel;
    } else if (name === 'always-economy') {
      selectedModel = economyModel;
    } else if (name === 'always-local') {
      selectedModel = localModel;
    } else if (name === 'rule-based') {
      const dec = router.route(item.request, {
        requestId: item.id,
        projectId: 'bench_b',
        taskCategory: item.trueCategory,
      });
      selectedModel = dec.ok ? dec.selectedModel : premiumModel;
      fallbacks = dec.ok ? dec.fallbackModels : [];
    } else if (name === 'local-first+escalation') {
      const dec = router.route(item.request, {
        requestId: item.id,
        projectId: 'bench_b',
        strategy: 'local-first',
      });
      selectedModel = dec.ok ? dec.selectedModel : localModel;
      fallbacks = dec.ok ? dec.fallbackModels : [];
    } else {
      const dec = router.route(item.request, {
        requestId: item.id,
        projectId: 'bench_b',
        strategy: 'evaluation_driven',
      });
      selectedModel = dec.ok ? dec.selectedModel : premiumModel;
      fallbacks = dec.ok ? dec.fallbackModels : [];
    }

    const initial = await executeModel(selectedModel, item);
    let finalPassed = initial.passed;
    let reqLatencyMs = initial.latencyMs;
    totalCostUsd += registry.estimateCost(
      selectedModel,
      initial.response.usage?.prompt_tokens ?? item.promptTokens,
      initial.response.usage?.completion_tokens ?? item.completionTokens
    ).estimatedCostUsd;

    if (name === 'evaluation-driven+escalation' || name === 'local-first+escalation') {
      let escalatedOutcome: { passed: boolean; latencyMs: number } | undefined;
      const esc = await executeWithSafeEscalation({
        request: item.request,
        initialModel: selectedModel,
        initialResponse: initial.response,
        policyCompliantFallbacks: fallbacks,
        policy: { enabled: true, maxHops: 1 },
        executeModel: async (target) => {
          const out = await executeModel(target, item);
          escalatedOutcome = { passed: out.passed, latencyMs: out.latencyMs };
          totalCostUsd += registry.estimateCost(
            target,
            out.response.usage?.prompt_tokens ?? item.promptTokens,
            out.response.usage?.completion_tokens ?? item.completionTokens
          ).estimatedCostUsd;
          return out.response;
        },
      });
      if (esc.summary.escalated && escalatedOutcome) {
        escalationCount++;
        finalPassed = escalatedOutcome.passed;
        reqLatencyMs += escalatedOutcome.latencyMs;
      }
    }

    if (finalPassed) {
      passCount++;
    } else {
      const premiumCheck = await executeModel(MODELS[0]!, item);
      if (premiumCheck.passed) {
        regretCount++;
      }
    }
    latencies.push(reqLatencyMs);
  }

  return {
    strategy: name,
    samples: workload.length,
    passCount,
    passRate: Math.round((passCount / workload.length) * 10_000) / 10_000,
    totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
    costSavingsVsPremiumPct: 0,
    p95LatencyMs: percentile(latencies, 95),
    escalationCount,
    escalationRate: Math.round((escalationCount / workload.length) * 10_000) / 10_000,
    misroutingRegretRate: Math.round((regretCount / workload.length) * 10_000) / 10_000,
  };
}

async function main(): Promise<void> {
  const liveSetup = IS_LIVE_MODE ? await buildLiveAdaptersFromEnv() : undefined;
  const liveAdapters = liveSetup?.adapters;
  const activeModels = IS_LIVE_MODE
    ? MODELS.filter((m) => liveAdapters?.has(m.id))
    : MODELS.filter((m) => m.id !== 'anthropic/claude-haiku-5-5');

  if (IS_LIVE_MODE && activeModels.length < 2) {
    throw new Error(
      `Need at least 2 reachable live models for Benchmark B --live. Skipped: ${liveSetup?.skipped.join('; ')}`
    );
  }

  const registry = new ModelRegistry(activeModels);
  const evalStore = new InMemoryEvaluationProfileStore(buildEvalProfile());
  const perCategory = IS_LIVE_MODE ? 3 : 100;
  const workload = IS_LIVE_MODE
    ? buildLiveVerifiableWorkload()
    : buildStratifiedSimulationWorkload(perCategory);

  const liveCache = IS_LIVE_MODE
    ? new Map<string, { response: ChatCompletionResponse; passed: boolean; latencyMs: number }>()
    : undefined;

  const hasLocalModel = activeModels.some((m) => m.capabilities.execution === 'local');
  const strategyNames = [
    'always-premium',
    'always-economy',
    ...(hasLocalModel ? ['always-local', 'local-first+escalation'] : []),
    'rule-based',
    'evaluation-driven+escalation',
  ];

  const results: StrategyMetrics[] = [];
  for (const name of strategyNames) {
    results.push(
      await runStrategy(name, workload, perCategory, registry, evalStore, liveAdapters, liveCache)
    );
  }

  const premiumCost = results.find((r) => r.strategy === 'always-premium')!.totalCostUsd;
  for (const r of results) {
    r.costSavingsVsPremiumPct =
      premiumCost > 0
        ? Math.round(((premiumCost - r.totalCostUsd) / premiumCost) * 10_000) / 100
        : 0;
  }

  const executionMode = IS_LIVE_MODE
    ? 'LIVE_MODELS (real provider HTTP calls with deterministic oracles)'
    : 'CALIBRATED_SIMULATION (dry-run routing policy & escalation simulator — NOT live LLM inference)';

  const report = {
    benchmark: 'Benchmark B — Cost vs Quality (Closed-Loop EvalLoom + Safe Escalation)',
    executionMode,
    datasetVersion: IS_LIVE_MODE ? 'live-verifiable-12-v1.0.0' : 'stratified-400-calibrated-v2.0.0',
    sampleSize: workload.length,
    generatedAt: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: `${os.platform()} ${os.release()} (${os.arch()})`,
      cpu: os.cpus()[0]?.model ?? 'unknown',
    },
    results,
    limitations: IS_LIVE_MODE
      ? [
          `Executed live against real models [${activeModels.map((m) => m.id).join(', ')}] using deterministic verifiable oracles (exact label, JSON Schema parse, code invariants, math answers).`,
          ...(liveSetup?.skipped.length
            ? [`Skipped unavailable providers on this host: ${liveSetup.skipped.join('; ')}.`]
            : []),
          'Sample size (12 prompts) is intentionally compact to keep live API spend minimal; expand with your domain EvalLoom dataset for statistical significance.',
        ]
      : [
          'DRY-RUN SIMULATION ONLY: Uses real ArbiterGate RoutingEngine, DeterministicTaskClassifier, EvaluationProfile, and executeWithSafeEscalation, but model outputs are simulated via stratified difficulty quantiles (N=400, 100 per category) calibrated to reference pass-rate curves and published token pricing.',
          'This dry-run validates routing & escalation mechanics without API spend; it MUST NOT be cited as empirical proof of real LLM quality. Run `pnpm bench:b -- --live` with real API keys and local Ollama to measure live models.',
        ],
  };

  const md = [
    `# Benchmark B — Cost vs Quality (${IS_LIVE_MODE ? 'Live Models' : 'Calibrated Dry-Run Simulation'})`,
    '',
    `> **Execution Mode:** \`${executionMode}\``,
    '',
    `- **Generated:** ${report.generatedAt}`,
    `- **Dataset:** \`${report.datasetVersion}\` (${report.sampleSize} stratified prompts across classification, JSON-schema extraction, coding, reasoning)`,
    `- **Environment:** Node ${report.environment.nodeVersion} · ${report.environment.platform} · ${report.environment.cpu}`,
    '',
    '## Strategy Comparison',
    '',
    '| Strategy | Pass Rate | Total Cost (USD) | Cost Savings vs Premium | P95 Latency (ms) | Escalation Rate | Misrouting Regret |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...results.map(
      (r) =>
        `| \`${r.strategy}\` | ${(r.passRate * 100).toFixed(1)}% (${r.passCount}/${r.samples}) | $${r.totalCostUsd.toFixed(5)} | ${r.costSavingsVsPremiumPct.toFixed(1)}% | ${r.p95LatencyMs} ms | ${(r.escalationRate * 100).toFixed(1)}% | ${(r.misroutingRegretRate * 100).toFixed(1)}% |`
    ),
    '',
    '## Methodology & Honest Limitations',
    '',
    ...report.limitations.map((l) => `- ${l}`),
    '',
    '## Running Against Real Models (`--live`)',
    '',
    '```bash',
    '# Requires ANTHROPIC_API_KEY, DEEPSEEK_API_KEY (or OPENAI_API_KEY), and local Ollama qwen2.5:7b in .env',
    'pnpm bench:b -- --live',
    '```',
    '',
  ].join('\n');

  const baseDir = dirname(fileURLToPath(import.meta.url));
  const reportsDir = resolve(baseDir, 'reports');
  await mkdir(reportsDir, { recursive: true });
  const suffix = IS_LIVE_MODE ? '-live' : '';
  await writeFile(
    resolve(reportsDir, `benchmark-b-cost-quality${suffix}.json`),
    JSON.stringify(report, null, 2),
    'utf8'
  );
  await writeFile(resolve(reportsDir, `benchmark-b-cost-quality${suffix}.md`), md, 'utf8');

  console.log(md);
}

void main();
