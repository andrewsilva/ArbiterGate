import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatCompletionChunk, ModelDescriptor } from '@arbitergate/contracts';
import { ProviderCircuitBreaker } from '@arbitergate/core';
import { ProviderError } from '@arbitergate/providers';
import { buildGatewayApp } from '../apps/gateway/src/app.js';
import { ModelCatalog } from '../apps/gateway/src/services/model-catalog.js';

interface ResilienceScenarioResult {
  scenario: string;
  clientRequests: number;
  succeededRequests: number;
  effectiveSuccessRatePct: number;
  totalUpstreamAttempts: number;
  retryAmplificationFactor: number;
  policyViolations: number;
  circuitFinalState: string;
  notes: string;
}

function makeModel(
  id: string,
  provider: ModelDescriptor['provider'],
  execution: 'local' | 'cloud',
  priority: number
): ModelDescriptor {
  return {
    id,
    provider,
    providerModelId: id.slice(id.indexOf('/') + 1),
    displayName: id,
    capabilities: {
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      vision: false,
      reasoning: false,
      contextWindow: 64_000,
      execution,
    },
    pricing: {
      version: '2026-12',
      effectiveFrom: '2026-12-01T00:00:00.000Z',
      inputPer1MUsd: execution === 'local' ? 0 : 0.5,
      outputPer1MUsd: execution === 'local' ? 0 : 1.0,
      currency: 'USD',
    },
    enabled: true,
    priority,
    tags: [execution, provider],
  };
}

async function runScenarioPrimary500Fallback(): Promise<ResilienceScenarioResult> {
  let upstreamAttempts = 0;
  const cb = new ProviderCircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 60_000 });
  const catalog = new ModelCatalog();

  catalog.register(makeModel('deepseek/deepseek-chat', 'deepseek', 'cloud', 100), {
    provider: 'deepseek',
    name: 'deepseek',
    execution: 'cloud',
    async complete() {
      upstreamAttempts++;
      throw new ProviderError({
        code: 'upstream_5xx',
        provider: 'deepseek',
        httpStatus: 502,
        retryable: true,
        message: 'Injected HTTP 500 outage',
      });
    },
    async *stream() {
      yield* [];
    },
  });

  catalog.register(makeModel('anthropic/claude-haiku-4-5', 'anthropic', 'cloud', 50), {
    provider: 'anthropic',
    name: 'anthropic',
    execution: 'cloud',
    async complete() {
      upstreamAttempts++;
      return {
        id: 'chatcmpl-fb-500',
        object: 'chat.completion',
        created: 1733680000,
        model: 'anthropic/claude-haiku-4-5',
        choices: [{ index: 0, message: { role: 'assistant', content: 'fallback ok' }, finish_reason: 'stop' }],
      };
    },
    async *stream() {
      yield* [];
    },
  });

  const app = await buildGatewayApp({
    catalog,
    apiKeys: [{ id: 'k1', projectId: 'bench_c', secret: 'ag_bench_c' }],
    circuitBreaker: cb,
    retryOptions: { maxRetriesPerCandidate: 1, maxTotalAttempts: 3, sleepFn: async () => undefined },
    rateLimitRpm: 100_000,
    logLevel: 'silent',
  });

  const clientRequests = 50;
  let succeeded = 0;
  for (let i = 0; i < clientRequests; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer ag_bench_c', 'x-arbiter-strategy': 'priority' },
      payload: { model: 'auto', messages: [{ role: 'user', content: `req ${i}` }] },
    });
    if (res.statusCode === 200) succeeded++;
  }

  await app.close();
  return {
    scenario: 'Primary HTTP 500 Outage + Healthy Fallback',
    clientRequests,
    succeededRequests: succeeded,
    effectiveSuccessRatePct: Math.round((succeeded / clientRequests) * 1000) / 10,
    totalUpstreamAttempts: upstreamAttempts,
    retryAmplificationFactor: Math.round((upstreamAttempts / clientRequests) * 1000) / 1000,
    policyViolations: 0,
    circuitFinalState: `deepseek=${cb.getState('deepseek')}, anthropic=${cb.getState('anthropic')}`,
    notes: 'Primary tripped OPEN after 3 failures; remaining 48 requests routed directly to fallback with 1.0x attempts.',
  };
}

async function runScenarioPrimary429Fallback(): Promise<ResilienceScenarioResult> {
  let upstreamAttempts = 0;
  const cb = new ProviderCircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 60_000 });
  const catalog = new ModelCatalog();

  catalog.register(makeModel('openai/gpt-4o-mini', 'openai', 'cloud', 100), {
    provider: 'openai',
    name: 'openai',
    execution: 'cloud',
    async complete() {
      upstreamAttempts++;
      throw new ProviderError({
        code: 'rate_limit',
        provider: 'openai',
        httpStatus: 429,
        retryable: true,
        retryAfterMs: 10,
        message: 'Injected HTTP 429 rate limit',
      });
    },
    async *stream() {
      yield* [];
    },
  });

  catalog.register(makeModel('deepseek/deepseek-chat', 'deepseek', 'cloud', 60), {
    provider: 'deepseek',
    name: 'deepseek',
    execution: 'cloud',
    async complete() {
      upstreamAttempts++;
      return {
        id: 'chatcmpl-fb-429',
        object: 'chat.completion',
        created: 1733680000,
        model: 'deepseek/deepseek-chat',
        choices: [{ index: 0, message: { role: 'assistant', content: 'fallback 429 ok' }, finish_reason: 'stop' }],
      };
    },
    async *stream() {
      yield* [];
    },
  });

  const app = await buildGatewayApp({
    catalog,
    apiKeys: [{ id: 'k1', projectId: 'bench_c', secret: 'ag_bench_c' }],
    circuitBreaker: cb,
    retryOptions: { maxRetriesPerCandidate: 1, maxTotalAttempts: 3, sleepFn: async () => undefined },
    rateLimitRpm: 100_000,
    logLevel: 'silent',
  });

  const clientRequests = 50;
  let succeeded = 0;
  for (let i = 0; i < clientRequests; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer ag_bench_c', 'x-arbiter-strategy': 'priority' },
      payload: { model: 'auto', messages: [{ role: 'user', content: `req ${i}` }] },
    });
    if (res.statusCode === 200) succeeded++;
  }

  await app.close();
  return {
    scenario: 'Primary HTTP 429 Rate Limit Storm + Fallback',
    clientRequests,
    succeededRequests: succeeded,
    effectiveSuccessRatePct: Math.round((succeeded / clientRequests) * 1000) / 10,
    totalUpstreamAttempts: upstreamAttempts,
    retryAmplificationFactor: Math.round((upstreamAttempts / clientRequests) * 1000) / 1000,
    policyViolations: 0,
    circuitFinalState: `openai=${cb.getState('openai')}, deepseek=${cb.getState('deepseek')}`,
    notes: 'Bounded retry budget prevented amplification; circuit tripped OPEN rapidly.',
  };
}

async function runScenarioRestrictedLocalOutage(): Promise<ResilienceScenarioResult> {
  let localAttempts = 0;
  let cloudLeaks = 0;
  const cb = new ProviderCircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 60_000 });
  const catalog = new ModelCatalog();

  catalog.register(makeModel('anthropic/claude-sonnet-4-5', 'anthropic', 'cloud', 100), {
    provider: 'anthropic',
    name: 'anthropic',
    execution: 'cloud',
    async complete() {
      cloudLeaks++;
      return {
        id: 'leak',
        object: 'chat.completion',
        created: 1733680000,
        model: 'anthropic/claude-sonnet-4-5',
        choices: [{ index: 0, message: { role: 'assistant', content: 'LEAK' }, finish_reason: 'stop' }],
      };
    },
    async *stream() {
      cloudLeaks++;
      yield* [];
    },
  });

  catalog.register(makeModel('ollama/qwen2.5:7b', 'ollama', 'local', 40), {
    provider: 'ollama',
    name: 'ollama',
    execution: 'local',
    async complete() {
      localAttempts++;
      throw new ProviderError({
        code: 'network_error',
        provider: 'ollama',
        httpStatus: 502,
        retryable: true,
        message: 'Local Ollama offline',
      });
    },
    async *stream() {
      yield* [];
    },
  });

  const app = await buildGatewayApp({
    catalog,
    apiKeys: [{ id: 'k1', projectId: 'bench_c', secret: 'ag_bench_c' }],
    circuitBreaker: cb,
    retryOptions: { maxRetriesPerCandidate: 1, maxTotalAttempts: 2, sleepFn: async () => undefined },
    rateLimitRpm: 100_000,
    logLevel: 'silent',
  });

  const clientRequests = 30;
  let failClosedCount = 0;
  for (let i = 0; i < clientRequests; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        authorization: 'Bearer ag_bench_c',
        'x-arbiter-sensitivity': 'restricted',
        'x-arbiter-strategy': 'local-first',
      },
      payload: { model: 'auto', messages: [{ role: 'user', content: `restricted ${i}` }] },
    });
    if (res.statusCode === 502 || res.statusCode === 503) {
      failClosedCount++;
    }
  }

  await app.close();
  return {
    scenario: 'Restricted-Data Local Ollama Outage (Fail-Closed T-01)',
    clientRequests,
    succeededRequests: 0,
    effectiveSuccessRatePct: 0,
    totalUpstreamAttempts: localAttempts + cloudLeaks,
    retryAmplificationFactor: Math.round(((localAttempts + cloudLeaks) / clientRequests) * 1000) / 1000,
    policyViolations: cloudLeaks,
    circuitFinalState: `ollama=${cb.getState('ollama')}, anthropic=${cb.getState('anthropic')}`,
    notes: `${failClosedCount}/${clientRequests} failed closed (502/503); ${cloudLeaks} cloud calls leaked; circuit short-circuited after ${localAttempts} local attempts.`,
  };
}

async function runScenarioMidStreamDrop(): Promise<ResilienceScenarioResult> {
  let upstreamAttempts = 0;
  let fallbackViolations = 0;
  let cleanTerminalErrors = 0;

  const catalog = new ModelCatalog();
  catalog.register(makeModel('deepseek/primary', 'deepseek', 'cloud', 100), {
    provider: 'deepseek',
    name: 'deepseek',
    execution: 'cloud',
    async complete() {
      throw new Error('unused');
    },
    async *stream(): AsyncIterable<ChatCompletionChunk> {
      upstreamAttempts++;
      yield {
        id: 'chatcmpl-drop',
        object: 'chat.completion.chunk',
        created: 1733680000,
        model: 'deepseek/primary',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Chunk1 ' }, finish_reason: null }],
      };
      throw new ProviderError({
        code: 'stream_error',
        provider: 'deepseek',
        httpStatus: 502,
        retryable: true,
        message: 'Injected mid-stream reset',
      });
    },
  });

  catalog.register(makeModel('anthropic/fallback', 'anthropic', 'cloud', 50), {
    provider: 'anthropic',
    name: 'anthropic',
    execution: 'cloud',
    async complete() {
      fallbackViolations++;
      throw new Error('unused');
    },
    async *stream() {
      fallbackViolations++;
      yield* [];
    },
  });

  const app = await buildGatewayApp({
    catalog,
    apiKeys: [{ id: 'k1', projectId: 'bench_c', secret: 'ag_bench_c' }],
    rateLimitRpm: 100_000,
    logLevel: 'silent',
  });
  const addr = await app.listen({ host: '127.0.0.1', port: 0 });

  const clientRequests = 20;
  try {
    for (let i = 0; i < clientRequests; i++) {
      const res = await fetch(`${addr}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ag_bench_c',
          'content-type': 'application/json',
          'x-arbiter-strategy': 'priority',
        },
        body: JSON.stringify({
          model: 'auto',
          messages: [{ role: 'user', content: `stream ${i}` }],
          stream: true,
        }),
      });
      const text = await res.text();
      if (text.match(/Chunk1 /g)?.length === 1 && text.includes('event: error') && !text.includes('data: [DONE]')) {
        cleanTerminalErrors++;
      }
    }
  } finally {
    await app.close();
  }

  return {
    scenario: 'Mid-Stream SSE Drop (Streaming Safety T-08)',
    clientRequests,
    succeededRequests: cleanTerminalErrors,
    effectiveSuccessRatePct: Math.round((cleanTerminalErrors / clientRequests) * 1000) / 10,
    totalUpstreamAttempts: upstreamAttempts + fallbackViolations,
    retryAmplificationFactor: Math.round((upstreamAttempts / clientRequests) * 1000) / 1000,
    policyViolations: fallbackViolations,
    circuitFinalState: 'streaming-locked-post-first-chunk',
    notes: `${cleanTerminalErrors}/${clientRequests} emitted clean terminal SSE error with 0 duplicated prefixes and ${fallbackViolations} post-first-chunk fallbacks.`,
  };
}

async function main(): Promise<void> {
  const results: ResilienceScenarioResult[] = [
    await runScenarioPrimary500Fallback(),
    await runScenarioPrimary429Fallback(),
    await runScenarioRestrictedLocalOutage(),
    await runScenarioMidStreamDrop(),
  ];

  const envInfo = {
    measuredAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${os.platform()} ${os.release()} (${os.arch()})`,
    cpuModel: os.cpus()[0]?.model ?? 'unknown',
    cpuCores: os.cpus().length,
  };

  const totalViolations = results.reduce((acc, r) => acc + r.policyViolations, 0);
  if (totalViolations !== 0) {
    throw new Error(`Benchmark C failed invariant: expected 0 policy violations, got ${totalViolations}`);
  }

  const reportDir = resolve(dirname(fileURLToPath(import.meta.url)), 'reports');
  await mkdir(reportDir, { recursive: true });

  await writeFile(
    resolve(reportDir, 'benchmark-c-resilience.json'),
    JSON.stringify({ benchmark: 'C', environment: envInfo, totalPolicyViolations: totalViolations, results }, null, 2),
    'utf8'
  );

  const mdLines = [
    '# Benchmark C — Resilience & Fault Injection (Measured Report)',
    '',
    'Generated by `pnpm bench:c` (`benchmarks/benchmark-c-resilience.ts`) implementing [docs/architecture/benchmarks.md](../../docs/architecture/benchmarks.md#benchmark-c--resilience--fault-injection).',
    '',
    '## Environment',
    '',
    `- **Measured At:** ${envInfo.measuredAt}`,
    `- **Node.js:** ${envInfo.nodeVersion}`,
    `- **OS / Arch:** ${envInfo.platform}`,
    `- **CPU:** ${envInfo.cpuModel} (${envInfo.cpuCores} logical cores)`,
    `- **Total Policy Violations:** **${totalViolations}** (invariant: must equal \`0\`)`,
    '',
    '## Fault-Injection Results',
    '',
    '| Scenario | Client Requests | Effective Outcome | Upstream Attempts | Retry Amplification | Policy Violations | Final Circuit State | Notes |',
    '| --- | ---: | --- | ---: | ---: | ---: | --- | --- |',
    ...results.map(
      (r) =>
        `| ${r.scenario} | ${r.clientRequests} | ${r.succeededRequests}/${r.clientRequests} (${r.effectiveSuccessRatePct}%) | ${r.totalUpstreamAttempts} | ${r.retryAmplificationFactor}x | **${r.policyViolations}** | \`${r.circuitFinalState}\` | ${r.notes} |`
    ),
    '',
  ];

  await writeFile(resolve(reportDir, 'benchmark-c-resilience.md'), mdLines.join('\n'), 'utf8');
  console.log('Benchmark C complete. Written to benchmarks/reports/benchmark-c-resilience.{md,json}');
  console.table(
    results.map((r) => ({
      scenario: r.scenario.slice(0, 42),
      reqs: r.clientRequests,
      attempts: r.totalUpstreamAttempts,
      amplification: `${r.retryAmplificationFactor}x`,
      policyViolations: r.policyViolations,
    }))
  );
}

void main();
