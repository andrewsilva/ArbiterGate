import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelDescriptor, RoutingPolicy } from '@arbitergate/contracts';
import { ModelRegistry, PolicyEngine, RoutingEngine } from '@arbitergate/core';
import { EvalLoomProfileLoader, EvalLoomTelemetrySink } from '@arbitergate/evalloom';

async function main(): Promise<void> {
  const dir = dirname(fileURLToPath(import.meta.url));
  const profileLoader = new EvalLoomProfileLoader({
    filePath: resolve(dir, 'evaluation-profile.example.json'),
  });
  const profile = await profileLoader.loadFromFile();
  console.log(`Loaded EvaluationProfile version=${profile.version} (${profile.metrics.length} metrics)`);

  const models: ModelDescriptor[] = [
    {
      id: 'anthropic/claude-sonnet-4-5',
      provider: 'anthropic',
      providerModelId: 'claude-sonnet-4-5',
      displayName: 'Claude Sonnet 4.5',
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
      tags: ['cloud'],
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
      tags: ['cloud'],
    },
    {
      id: 'ollama/llama3.2',
      provider: 'ollama',
      providerModelId: 'llama3.2',
      displayName: 'Llama 3.2 Local',
      capabilities: {
        streaming: true,
        toolCalling: false,
        structuredOutput: false,
        vision: false,
        reasoning: false,
        contextWindow: 8_192,
        execution: 'local',
      },
      pricing: {
        version: '2026-12',
        effectiveFrom: '2026-12-01T00:00:00.000Z',
        inputPer1MUsd: 0.005,
        outputPer1MUsd: 0.01,
        currency: 'USD',
      },
      enabled: true,
      priority: 20,
      tags: ['local'],
    },
  ];

  const policies: RoutingPolicy[] = [
    {
      id: 'triage-eval-driven',
      tier: 'soft_preference',
      enabled: true,
      priority: 50,
      when: { taskCategory: 'classification' },
      prefer: {
        strategy: 'evaluation_driven',
        minPassRate: 0.92,
        minSampleSize: 5,
        optimizeFor: 'cost',
      },
    },
  ];

  const router = new RoutingEngine({
    registry: new ModelRegistry(models),
    policyEngine: new PolicyEngine(policies),
    evaluationProfilePort: profileLoader,
  });

  const decision = router.route(
    { model: 'auto', messages: [{ role: 'user', content: 'Classify ticket priority: Billing error' }] },
    { requestId: 'req_closed_loop_1', projectId: 'demo', taskCategory: 'classification' }
  );

  console.log('\nEvaluation-Driven RoutingDecisionTrace:');
  console.log(JSON.stringify(decision.trace, null, 2));

  // Optional fail-open telemetry sink (even if EvalLoom is not running, 0 errors are thrown)
  const sink = new EvalLoomTelemetrySink({
    endpoint: process.env['EVALLOOM_ENDPOINT'] ?? 'http://127.0.0.1:1',
    apiKey: process.env['EVALLOOM_API_KEY'],
    projectId: 'demo',
    captureMode: 'redacted',
    flushTimeoutMs: 300,
  });
  sink.emit({
    requestId: 'req_closed_loop_1',
    projectId: 'demo',
    trace: decision.trace,
    status: decision.ok ? 'ok' : 'error',
    totalLatencyMs: decision.trace.decisionLatencyMs,
    gatewayOverheadMs: decision.trace.decisionLatencyMs,
    upstreamLatencyMs: 0,
  });
  await sink.shutdown();
  console.log('\nFail-open EvalLoom sink stats:', sink.getStats());
}

void main();
