import type { ModelDescriptor } from '@arbitergate/contracts';
import {
  DEFAULT_SECURITY_POLICIES,
  ModelRegistry,
  PolicyEngine,
  RoutingEngine,
} from '@arbitergate/core';

const models: ModelDescriptor[] = [
  {
    id: 'anthropic/claude-sonnet-4-5',
    provider: 'anthropic',
    providerModelId: 'claude-sonnet-4-5',
    displayName: 'Claude Sonnet 4.5 (Cloud)',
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
    id: 'deepseek/deepseek-chat',
    provider: 'deepseek',
    providerModelId: 'deepseek-chat',
    displayName: 'DeepSeek Chat (Cloud Economy)',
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
    displayName: 'Qwen 2.5 7B (Local Ollama)',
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
      inputPer1MUsd: 0.01,
      outputPer1MUsd: 0.02,
      currency: 'USD',
    },
    enabled: true,
    priority: 40,
    tags: ['local'],
  },
];

const router = new RoutingEngine({
  registry: new ModelRegistry(models),
  policyEngine: new PolicyEngine(DEFAULT_SECURITY_POLICIES),
});

console.log('--- Scenario 1: Public Coding Request (priority) ---');
const s1 = router.route(
  { model: 'auto', messages: [{ role: 'user', content: 'Refactor this TypeScript parser.' }] },
  { requestId: 'ex_1', projectId: 'demo', sensitivity: 'public', strategy: 'priority' }
);
console.log(JSON.stringify(s1.trace, null, 2));

console.log('\n--- Scenario 2: Restricted Patient Record (fail-closed local-only) ---');
const s2 = router.route(
  { model: 'auto', messages: [{ role: 'user', content: 'Summarize restricted medical note.' }] },
  { requestId: 'ex_2', projectId: 'demo', sensitivity: 'restricted', strategy: 'priority' }
);
console.log(JSON.stringify(s2.trace, null, 2));

console.log('\n--- Scenario 3: Restricted Data + Local Ollama Outage (503 fail-closed, 0 cloud fallback) ---');
const s3 = router.route(
  { model: 'auto', messages: [{ role: 'user', content: 'Summarize restricted medical note.' }] },
  {
    requestId: 'ex_3',
    projectId: 'demo',
    sensitivity: 'restricted',
    strategy: 'local-first',
    unavailableModels: ['ollama/qwen2.5:7b'],
  }
);
console.log({ ok: s3.ok, httpStatus: s3.httpStatus, trace: s3.trace });
