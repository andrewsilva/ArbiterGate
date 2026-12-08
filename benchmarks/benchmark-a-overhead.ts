import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelDescriptor } from '@arbitergate/contracts';
import { DEFAULT_SECURITY_POLICIES, InMemoryBudgetStore } from '@arbitergate/core';
import { createDeepSeekAdapter } from '@arbitergate/providers';
import { buildGatewayApp } from '../apps/gateway/src/app.js';
import { ModelCatalog } from '../apps/gateway/src/services/model-catalog.js';

interface PercentileSummary {
  sampleSize: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  meanMs: number;
  rps: number;
}

interface BenchmarkRow {
  mode: 'buffered' | 'sse';
  concurrency: number;
  totalRequests: number;
  direct: PercentileSummary;
  gateway: PercentileSummary;
  gatewayInternalOverhead: { p50Ms: number; p95Ms: number; p99Ms: number };
  e2eDeltaP50Ms: number;
  e2eDeltaP95Ms: number;
  e2eDeltaP99Ms: number;
  ttftDeltaP95Ms?: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]! * 1000) / 1000;
}

function summarize(samples: number[], durationMs: number): PercentileSummary {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    sampleSize: sorted.length,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    meanMs: Math.round((sum / Math.max(1, sorted.length)) * 1000) / 1000,
    rps: Math.round((sorted.length / Math.max(0.001, durationMs / 1000)) * 10) / 10,
  };
}

function listenServer(server: Server): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolvePromise(`http://127.0.0.1:${addr.port}`);
    });
    server.on('error', reject);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    server.close((err) => (err ? reject(err) : resolvePromise()));
  });
}

async function runConcurrentLoad(
  url: string,
  headers: Record<string, string>,
  body: string,
  totalRequests: number,
  concurrency: number,
  mode: 'buffered' | 'sse'
): Promise<{
  latenciesMs: number[];
  ttftMs: number[];
  internalOverheadMs: number[];
  totalDurationMs: number;
}> {
  const latenciesMs: number[] = [];
  const ttftMs: number[] = [];
  const internalOverheadMs: number[] = [];
  let issued = 0;

  const startAll = performance.now();

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = issued++;
      if (idx >= totalRequests) return;

      const t0 = performance.now();
      const res = await fetch(url, { method: 'POST', headers, body });
      if (!res.ok) {
        throw new Error(`Benchmark request failed with HTTP ${res.status}: ${await res.text()}`);
      }
      const overheadHeader = res.headers.get('x-arbiter-overhead-ms');
      if (overheadHeader) {
        internalOverheadMs.push(Number(overheadHeader));
      }

      if (mode === 'sse' && res.body) {
        const reader = res.body.getReader();
        let gotFirst = false;
        while (true) {
          const { done } = await reader.read();
          if (!gotFirst && !done) {
            gotFirst = true;
            ttftMs.push(performance.now() - t0);
          }
          if (done) break;
        }
      } else {
        await res.arrayBuffer();
      }

      latenciesMs.push(performance.now() - t0);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, totalRequests) }, () => worker()));
  const totalDurationMs = performance.now() - startAll;

  return { latenciesMs, ttftMs, internalOverheadMs, totalDurationMs };
}

async function main(): Promise<void> {
  const bufferedPayload = JSON.stringify({
    id: 'chatcmpl-bench',
    object: 'chat.completion',
    created: 1733680000,
    model: 'deepseek-chat',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'Benchmark OK' },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
  });

  const ssePayload =
    'data: {"id":"chatcmpl-bench-s","object":"chat.completion.chunk","created":1733680000,"model":"deepseek-chat","choices":[{"index":0,"delta":{"role":"assistant","content":"Bench "},"finish_reason":null}]}\n\n' +
    'data: {"id":"chatcmpl-bench-s","object":"chat.completion.chunk","created":1733680000,"model":"deepseek-chat","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n' +
    'data: [DONE]\n\n';

  const mockUpstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const isStream = raw.includes('"stream":true');
      if (isStream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.end(ssePayload);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(bufferedPayload);
      }
    });
  });

  const upstreamBaseUrl = await listenServer(mockUpstream);

  const descriptor: ModelDescriptor = {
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
  };

  const catalog = new ModelCatalog();
  catalog.register(
    descriptor,
    createDeepSeekAdapter({
      apiKey: 'sk-bench-123456789012',
      baseUrl: `${upstreamBaseUrl}/v1`,
      ssrf: { allowedPrivateHosts: ['127.0.0.1'] },
    })
  );

  const memBefore = process.memoryUsage();
  const app = await buildGatewayApp({
    catalog,
    apiKeys: [{ id: 'bench_key', projectId: 'proj_bench', secret: 'ag_bench_secret' }],
    policies: DEFAULT_SECURITY_POLICIES,
    budgetStore: new InMemoryBudgetStore([{ projectId: 'proj_bench', limitUsd: 1000 }]),
    rateLimitRpm: 1_000_000,
    logLevel: 'silent',
  });
  const gatewayBaseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

  const directHeaders = { 'content-type': 'application/json' };
  const gatewayHeaders = {
    'content-type': 'application/json',
    authorization: 'Bearer ag_bench_secret',
    'x-arbiter-strategy': 'priority',
    'x-arbiter-explain': 'true',
  };

  const bufferedReqBody = JSON.stringify({
    model: 'auto',
    messages: [{ role: 'user', content: 'Benchmark latency overhead.' }],
    stream: false,
  });

  const sseReqBody = JSON.stringify({
    model: 'auto',
    messages: [{ role: 'user', content: 'Benchmark streaming TTFT overhead.' }],
    stream: true,
  });

  // Warmup (eliminates JIT & socket pool cold start)
  await runConcurrentLoad(`${upstreamBaseUrl}/v1/chat/completions`, directHeaders, bufferedReqBody, 40, 10, 'buffered');
  await runConcurrentLoad(`${gatewayBaseUrl}/v1/chat/completions`, gatewayHeaders, bufferedReqBody, 40, 10, 'buffered');

  const matrix: Array<{ mode: 'buffered' | 'sse'; concurrency: number; requests: number }> = [
    { mode: 'buffered', concurrency: 1, requests: 200 },
    { mode: 'buffered', concurrency: 10, requests: 400 },
    { mode: 'buffered', concurrency: 50, requests: 500 },
    { mode: 'buffered', concurrency: 200, requests: 600 },
    { mode: 'sse', concurrency: 1, requests: 150 },
    { mode: 'sse', concurrency: 10, requests: 300 },
    { mode: 'sse', concurrency: 50, requests: 400 },
  ];

  const rows: BenchmarkRow[] = [];

  for (const item of matrix) {
    const reqBody = item.mode === 'buffered' ? bufferedReqBody : sseReqBody;
    const directRun = await runConcurrentLoad(
      `${upstreamBaseUrl}/v1/chat/completions`,
      directHeaders,
      reqBody,
      item.requests,
      item.concurrency,
      item.mode
    );
    const gwRun = await runConcurrentLoad(
      `${gatewayBaseUrl}/v1/chat/completions`,
      gatewayHeaders,
      reqBody,
      item.requests,
      item.concurrency,
      item.mode
    );

    const direct = summarize(directRun.latenciesMs, directRun.totalDurationMs);
    const gateway = summarize(gwRun.latenciesMs, gwRun.totalDurationMs);
    const sortedInternal = [...gwRun.internalOverheadMs].sort((a, b) => a - b);
    const gatewayInternalOverhead = {
      p50Ms: percentile(sortedInternal, 50),
      p95Ms: percentile(sortedInternal, 95),
      p99Ms: percentile(sortedInternal, 99),
    };

    const row: BenchmarkRow = {
      mode: item.mode,
      concurrency: item.concurrency,
      totalRequests: item.requests,
      direct,
      gateway,
      gatewayInternalOverhead,
      e2eDeltaP50Ms: Math.round((gateway.p50Ms - direct.p50Ms) * 1000) / 1000,
      e2eDeltaP95Ms: Math.round((gateway.p95Ms - direct.p95Ms) * 1000) / 1000,
      e2eDeltaP99Ms: Math.round((gateway.p99Ms - direct.p99Ms) * 1000) / 1000,
      ...(item.mode === 'sse'
        ? {
            ttftDeltaP95Ms:
              Math.round(
                (percentile(
                  [...gwRun.ttftMs].sort((a, b) => a - b),
                  95
                ) -
                  percentile(
                    [...directRun.ttftMs].sort((a, b) => a - b),
                    95
                  )) *
                  1000
              ) / 1000,
          }
        : {}),
    };
    rows.push(row);
  }

  const memAfter = process.memoryUsage();
  const rssDeltaMb = Math.round(((memAfter.rss - memBefore.rss) / (1024 * 1024)) * 100) / 100;
  const heapDeltaMb =
    Math.round(((memAfter.heapUsed - memBefore.heapUsed) / (1024 * 1024)) * 100) / 100;

  await app.close();
  await closeServer(mockUpstream);

  const envInfo = {
    measuredAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${os.platform()} ${os.release()} (${os.arch()})`,
    cpuModel: os.cpus()[0]?.model ?? 'unknown',
    cpuCores: os.cpus().length,
    totalMemoryGb: Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10,
    rssDeltaMb,
    heapDeltaMb,
  };

  const reportDir = resolve(dirname(fileURLToPath(import.meta.url)), 'reports');
  await mkdir(reportDir, { recursive: true });

  await writeFile(
    resolve(reportDir, 'benchmark-a-overhead.json'),
    JSON.stringify({ benchmark: 'A', environment: envInfo, results: rows }, null, 2),
    'utf8'
  );

  const mdLines = [
    '# Benchmark A — Gateway Overhead (Measured Report)',
    '',
    'Generated by `pnpm bench:a` (`benchmarks/benchmark-a-overhead.ts`) against a deterministic local HTTP mock upstream with Policy Engine, 9-stage Routing Engine (`x-arbiter-explain: true`), Rate Limiter, Atomic Budget Reservation, and OpenTelemetry instrumentation all active.',
    '',
    '## Environment',
    '',
    `- **Measured At:** ${envInfo.measuredAt}`,
    `- **Node.js:** ${envInfo.nodeVersion}`,
    `- **OS / Arch:** ${envInfo.platform}`,
    `- **CPU:** ${envInfo.cpuModel} (${envInfo.cpuCores} logical cores)`,
    `- **System RAM:** ${envInfo.totalMemoryGb} GB`,
    `- **Process RSS / Heap Delta:** ${envInfo.rssDeltaMb} MB RSS / ${envInfo.heapDeltaMb} MB heap`,
    '',
    '## Results',
    '',
    '| Mode | Concurrency | Requests | Direct P50 / P95 / P99 (ms) | Gateway P50 / P95 / P99 (ms) | Gateway Internal Overhead P50 / P95 / P99 (ms) | E2E Delta P50 / P99 (ms) | Gateway RPS |',
    '| --- | ---: | ---: | --- | --- | --- | --- | ---: |',
    ...rows.map(
      (r) =>
        `| ${r.mode} | ${r.concurrency} | ${r.totalRequests} | ${r.direct.p50Ms} / ${r.direct.p95Ms} / ${r.direct.p99Ms} | ${r.gateway.p50Ms} / ${r.gateway.p95Ms} / ${r.gateway.p99Ms} | ${r.gatewayInternalOverhead.p50Ms} / ${r.gatewayInternalOverhead.p95Ms} / ${r.gatewayInternalOverhead.p99Ms} | +${r.e2eDeltaP50Ms} / +${r.e2eDeltaP99Ms} | ${r.gateway.rps} |`
    ),
    '',
    '## Methodology & Honest Limitations',
    '',
    '- Mock upstream runs on localhost (`127.0.0.1`) in the same Node.js process as the load driver and gateway, which means high-concurrency end-to-end tail latencies (`concurrency=200`) include single-process event-loop contention between client, gateway, and mock server.',
    '- **Gateway Internal Overhead** (`x-arbiter-overhead-ms`) measures pure ArbiterGate pre-upstream work (API key verification excluded? No — route entry through rate-limit, Zod validation, policy evaluation, 9-stage routing, decision trace construction, and atomic budget reservation).',
    '- Real production LLM calls typically take `300 ms – 10,000 ms`, making single-digit millisecond gateway overhead negligible (`< 0.5%`).',
    '',
  ];

  await writeFile(resolve(reportDir, 'benchmark-a-overhead.md'), mdLines.join('\n'), 'utf8');
  console.log('Benchmark A complete. Written to benchmarks/reports/benchmark-a-overhead.{md,json}');
  console.table(
    rows.map((r) => ({
      mode: r.mode,
      conc: r.concurrency,
      internalP50ms: r.gatewayInternalOverhead.p50Ms,
      internalP99ms: r.gatewayInternalOverhead.p99Ms,
      e2eDeltaP50ms: r.e2eDeltaP50Ms,
      e2eDeltaP99ms: r.e2eDeltaP99Ms,
      gwRps: r.gateway.rps,
    }))
  );
}

void main();
