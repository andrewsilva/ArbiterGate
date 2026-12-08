import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatCompletionRequest, ChatCompletionResponse, ModelDescriptor, RoutingPolicy } from '@arbitergate/contracts';
import {
  DEFAULT_SECURITY_POLICIES,
  InMemoryBudgetStore,
  InMemoryEvaluationProfileStore,
  InMemoryResponseCache,
} from '@arbitergate/core';
import type { ProviderAdapter, ProviderExecutionOptions } from '@arbitergate/providers';
import gifenc from 'gifenc';
import { chromium } from 'playwright-core';
import { PNG } from 'pngjs';
import { buildGatewayApp } from '../apps/gateway/dist/app.js';
import { ModelCatalog } from '../apps/gateway/dist/services/model-catalog.js';

const { GIFEncoder, applyPalette, quantize } = gifenc;
const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MEDIA_DIR = resolve(ROOT_DIR, 'docs/media');
const DASHBOARD_DIST_DIR = resolve(ROOT_DIR, 'apps/dashboard/dist/browser');
const DEMO_API_KEY = 'ag_demo_showcase_key';

const DEMO_MODELS: ModelDescriptor[] = [
  {
    id: 'ollama/qwen2.5:7b',
    provider: 'ollama',
    providerModelId: 'qwen2.5:7b',
    displayName: 'Qwen 2.5 7B (Local Q4_K_M)',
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
      inputPer1MUsd: 0.04,
      outputPer1MUsd: 0.08,
      currency: 'USD',
    },
    enabled: true,
    priority: 45,
    tags: ['local', 'privacy'],
  },
  {
    id: 'ollama/llama3.2',
    provider: 'ollama',
    providerModelId: 'llama3.2',
    displayName: 'Llama 3.2 3B (Local)',
    capabilities: {
      streaming: true,
      toolCalling: false,
      structuredOutput: false,
      vision: false,
      reasoning: false,
      contextWindow: 16_384,
      execution: 'local',
    },
    pricing: {
      version: '2026-12',
      effectiveFrom: '2026-12-01T00:00:00.000Z',
      inputPer1MUsd: 0.02,
      outputPer1MUsd: 0.04,
      currency: 'USD',
    },
    enabled: true,
    priority: 30,
    tags: ['local', 'fast'],
  },
  {
    id: 'deepseek/deepseek-chat',
    provider: 'deepseek',
    providerModelId: 'deepseek-chat',
    displayName: 'DeepSeek Chat V3',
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
    id: 'openai/gpt-4o-mini',
    provider: 'openai',
    providerModelId: 'gpt-4o-mini',
    displayName: 'OpenAI GPT-4o Mini',
    capabilities: {
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      vision: true,
      reasoning: false,
      contextWindow: 128_000,
      execution: 'cloud',
    },
    pricing: {
      version: '2026-12',
      effectiveFrom: '2026-12-01T00:00:00.000Z',
      inputPer1MUsd: 0.15,
      outputPer1MUsd: 0.6,
      currency: 'USD',
    },
    enabled: true,
    priority: 65,
    tags: ['cloud', 'economy'],
  },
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
    tags: ['cloud', 'premium', 'reasoning'],
  },
];

const DEMO_POLICIES: RoutingPolicy[] = [
  ...DEFAULT_SECURITY_POLICIES,
  {
    id: 'eval-triage-quality-floor',
    description: 'Use EvalLoom measured profiles for classification with >= 90% pass-rate floor, optimizing for cost.',
    tier: 'soft_preference',
    enabled: true,
    priority: 80,
    when: { taskCategory: 'classification' },
    prefer: {
      strategy: 'evaluation_driven',
      minPassRate: 0.9,
      minSampleSize: 10,
      optimizeFor: 'cost',
      secondaryStrategy: 'lowest-cost',
    },
  },
  {
    id: 'default-local-first',
    description: 'Prefer local inference when no explicit strategy is requested.',
    tier: 'default_strategy',
    enabled: true,
    priority: 10,
    when: {},
    strategy: 'local-first',
  },
];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function makeDemoAdapter(model: ModelDescriptor): ProviderAdapter {
  const baseDelay = model.capabilities.execution === 'local' ? 18 : 42;
  return {
    provider: model.provider,
    name: `${model.provider}-demo`,
    execution: model.capabilities.execution,
    async complete(req: ChatCompletionRequest, opts?: ProviderExecutionOptions): Promise<ChatCompletionResponse> {
      await sleep(baseDelay);
      const userPrompt = String(req.messages[req.messages.length - 1]?.content ?? '');
      // Simulate malformed JSON from local model on invoice extraction so Safe Model Escalation visibly rescues it!
      const isEscalationTrigger =
        model.id === 'ollama/qwen2.5:7b' &&
        req.response_format?.type === 'json_schema' &&
        userPrompt.toLowerCase().includes('invoice');

      const content = isEscalationTrigger
        ? '{ "vendor": "Acme Corp", truncated'
        : req.response_format?.type === 'json_schema'
          ? '{"vendor":"Acme Corp","total":1480.00,"currency":"USD"}'
          : `Routed deterministically to ${opts?.responseModelId ?? model.id} (${model.capabilities.execution}). Policy invariants verified with 0 unauthorized cloud fallbacks.`;

      return {
        id: `chatcmpl_demo_${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: opts?.responseModelId ?? model.id,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 145, completion_tokens: 48, total_tokens: 193 },
      };
    },
    async *stream(_req: ChatCompletionRequest, opts?: ProviderExecutionOptions) {
      const tokens = [
        'Deterministic LLM routing ',
        'replaces opaque black-box proxies ',
        'with auditable policy enforcement: ',
        'hard privacy constraints never leak to cloud ',
        'during outages, while measured EvalLoom profiles ',
        'cut inference costs by 50–93% ',
        'without sacrificing output quality.',
      ];
      await sleep(16);
      for (let i = 0; i < tokens.length; i++) {
        await sleep(55);
        yield {
          id: 'chatcmpl_demo_stream',
          object: 'chat.completion.chunk' as const,
          created: Math.floor(Date.now() / 1000),
          model: opts?.responseModelId ?? model.id,
          choices: [
            {
              index: 0,
              delta: { ...(i === 0 ? { role: 'assistant' as const } : {}), content: tokens[i] },
              finish_reason: i === tokens.length - 1 ? ('stop' as const) : null,
            },
          ],
          ...(i === tokens.length - 1
            ? { usage: { prompt_tokens: 42, completion_tokens: 44, total_tokens: 86 } }
            : {}),
        };
      }
    },
  };
}

function findBinary(candidates: string[]): string {
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(`Required binary not found. Checked:\n${candidates.join('\n')}`);
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.png': 'image/png',
};

async function startDashboardProxyServer(gatewayBaseUrl: string): Promise<{
  server: http.Server;
  url: string;
}> {
  const server = http.createServer(async (req, res) => {
    const reqUrl = req.url ?? '/';
    if (reqUrl.startsWith('/api/')) {
      const targetUrl = `${gatewayBaseUrl}${reqUrl.slice(4)}`;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === 'host' || v === undefined) continue;
        headers[k] = Array.isArray(v) ? v.join(', ') : v;
      }
      try {
        const upstream = await fetch(targetUrl, {
          method: req.method ?? 'GET',
          headers,
          ...(chunks.length > 0 && req.method !== 'GET' && req.method !== 'HEAD'
            ? { body: Buffer.concat(chunks) }
            : {}),
        });
        const outHeaders: Record<string, string> = {};
        upstream.headers.forEach((val, key) => {
          if (key.toLowerCase() === 'transfer-encoding') return;
          outHeaders[key] = val;
        });
        res.writeHead(upstream.status, outHeaders);
        if (upstream.body) {
          const reader = upstream.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(Buffer.from(value));
          }
        }
        res.end();
      } catch (err) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: String(err) } }));
      }
      return;
    }

    const cleanPath = reqUrl.split('?')[0] ?? '/';
    const relPath = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
    let filePath = resolve(DASHBOARD_DIST_DIR, relPath);
    if (!existsSync(filePath)) {
      filePath = resolve(DASHBOARD_DIST_DIR, 'index.html');
    }
    const content = await readFile(filePath);
    res.writeHead(200, { 'content-type': MIME_TYPES[extname(filePath)] ?? 'application/octet-stream' });
    res.end(content);
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind dashboard server');
  return { server, url: `http://127.0.0.1:${addr.port}` };
}

async function main(): Promise<void> {
  if (!existsSync(resolve(DASHBOARD_DIST_DIR, 'index.html'))) {
    throw new Error('Dashboard dist not found. Run `pnpm build` before `pnpm capture:media`.');
  }

  const localAppData = process.env['LOCALAPPDATA'] ?? join(os.homedir(), 'AppData', 'Local');
  const chromePath = findBinary([
    join(localAppData, 'ms-playwright', 'chromium-1255', 'chrome-win64', 'chrome.exe'),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ]);

  // 1. Boot self-contained demo Gateway with rich realistic state
  const catalog = new ModelCatalog();
  for (const model of DEMO_MODELS) {
    catalog.register(model, makeDemoAdapter(model));
  }

  const budgetStore = new InMemoryBudgetStore([
    { projectId: 'default', limitUsd: 25.0, spentUsd: 4.1825 },
  ]);
  const responseCache = new InMemoryResponseCache({
    mode: 'semantic',
    similarityThreshold: 0.9,
  });
  const evalStore = new InMemoryEvaluationProfileStore({
    version: 'evalloom-exp-2026-12',
    generatedAt: '2026-12-08T18:00:00.000Z',
    source: 'evalloom',
    metrics: [
      {
        modelId: 'ollama/qwen2.5:7b',
        taskCategory: 'classification',
        passRate: 0.94,
        avgScore: 0.93,
        p95LatencyMs: 260,
        avgCostPer1kTokensUsd: 0.00006,
        sampleSize: 40,
        measuredAt: '2026-12-08T18:00:00.000Z',
        source: 'evalloom',
      },
      {
        modelId: 'deepseek/deepseek-chat',
        taskCategory: 'classification',
        passRate: 0.96,
        avgScore: 0.95,
        p95LatencyMs: 620,
        avgCostPer1kTokensUsd: 0.00068,
        sampleSize: 40,
        measuredAt: '2026-12-08T18:00:00.000Z',
        source: 'evalloom',
      },
      {
        modelId: 'anthropic/claude-sonnet-4-5',
        taskCategory: 'classification',
        passRate: 0.99,
        avgScore: 0.98,
        p95LatencyMs: 1120,
        avgCostPer1kTokensUsd: 0.009,
        sampleSize: 40,
        measuredAt: '2026-12-08T18:00:00.000Z',
        source: 'evalloom',
      },
      {
        modelId: 'ollama/qwen2.5:7b',
        taskCategory: 'extraction',
        passRate: 0.88,
        avgScore: 0.87,
        p95LatencyMs: 310,
        avgCostPer1kTokensUsd: 0.00006,
        sampleSize: 30,
        measuredAt: '2026-12-08T18:00:00.000Z',
        source: 'evalloom',
      },
      {
        modelId: 'anthropic/claude-sonnet-4-5',
        taskCategory: 'extraction',
        passRate: 0.99,
        avgScore: 0.98,
        p95LatencyMs: 1200,
        avgCostPer1kTokensUsd: 0.009,
        sampleSize: 30,
        measuredAt: '2026-12-08T18:00:00.000Z',
        source: 'evalloom',
      },
    ],
  });

  const gateway = await buildGatewayApp({
    catalog,
    apiKeys: [{ id: 'demo_key', projectId: 'default', secret: DEMO_API_KEY, role: 'admin' }],
    policies: DEMO_POLICIES,
    budgetStore,
    responseCache,
    evaluationProfilePort: evalStore,
    escalationPolicy: { enabled: true, maxHops: 1 },
    environment: 'development',
    logLevel: 'silent',
  });

  // Pre-seed rich live decision history
  const authHeaders = { authorization: `Bearer ${DEMO_API_KEY}` };
  await gateway.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { ...authHeaders, 'x-arbiter-strategy': 'local-first', 'x-arbiter-sensitivity': 'restricted' },
    payload: { model: 'auto', messages: [{ role: 'user', content: 'Summarize restricted patient chart.' }] },
  });
  await gateway.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { ...authHeaders, 'x-arbiter-strategy': 'evaluation_driven', 'x-arbiter-sensitivity': 'public' },
    payload: {
      model: 'auto',
      messages: [{ role: 'user', content: 'Classify sentiment of customer support ticket.' }],
      temperature: 0,
    },
  });
  await gateway.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { ...authHeaders, 'x-arbiter-strategy': 'evaluation_driven', 'x-arbiter-sensitivity': 'public' },
    payload: {
      model: 'auto',
      messages: [{ role: 'user', content: 'Classify sentiment of customer support ticket' }],
      temperature: 0,
    },
  });
  await gateway.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { ...authHeaders, 'x-arbiter-strategy': 'capability-based', 'x-arbiter-sensitivity': 'public' },
    payload: {
      model: 'auto',
      messages: [{ role: 'user', content: 'Refactor this TypeScript async parser:\n```ts\nconst x=1;\n```' }],
    },
  });
  await gateway.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { ...authHeaders, 'x-arbiter-strategy': 'local-first', 'x-arbiter-sensitivity': 'public' },
    payload: {
      model: 'auto',
      messages: [{ role: 'user', content: 'Extract invoice vendor and total as JSON.' }],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'invoice', schema: { type: 'object', required: ['vendor', 'total'] } },
      },
    },
  });

  const gatewayUrl = await gateway.listen({ host: '127.0.0.1', port: 0 });
  const { server: dashServer, url: dashUrl } = await startDashboardProxyServer(gatewayUrl);

  await mkdir(MEDIA_DIR, { recursive: true });

  const browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    // --- PART 1: Retina High-Resolution Screenshots (1440x900 @ 2x) ---
    const hiResCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    const page = await hiResCtx.newPage();
    await page.goto(dashUrl, { waitUntil: 'networkidle' });

    // Connect with demo API key
    await page.fill('input[name="apiKey"]', DEMO_API_KEY);
    await page.click('button[type="submit"]');
    await page.waitForSelector('.kpi-grid');
    await sleep(300);

    // Click top row (ESCALATED) so Trace Inspector is visible right on Overview!
    await page.click('table.data-table tbody tr:first-child');
    await page.waitForSelector('.inspector-card');
    await sleep(250);
    await page.screenshot({ path: resolve(MEDIA_DIR, 'dashboard-overview.png'), fullPage: true });
    console.log('Captured docs/media/dashboard-overview.png');

    // Tab 2: Routing Simulator -> Eval-Driven Triage
    await page.click('button.nav-item:has-text("Routing Simulator")');
    await page.waitForSelector('.presets-bar');
    await page.click('button:has-text("Eval-Driven Triage")');
    await page.waitForSelector('.winner-banner');
    await sleep(250);
    await page.screenshot({ path: resolve(MEDIA_DIR, 'dashboard-simulator-eval.png'), fullPage: true });
    console.log('Captured docs/media/dashboard-simulator-eval.png');

    // Tab 2: Routing Simulator -> Restricted + Ollama Outage (T-01 Fail-Closed 503!)
    await page.click('button:has-text("Restricted + Ollama Outage (T-01)")');
    await page.waitForSelector('.fail-closed-banner');
    await sleep(250);
    await page.screenshot({
      path: resolve(MEDIA_DIR, 'dashboard-simulator-outage-t01.png'),
      fullPage: true,
    });
    console.log('Captured docs/media/dashboard-simulator-outage-t01.png');

    // Tab 3: Live Playground -> Stream SSE Tokens
    await page.click('button.nav-item:has-text("Live Playground")');
    await page.waitForSelector('textarea[name="playPrompt"]');
    await page.click('button:has-text("Send Completion")');
    await page.waitForSelector('.telemetry-strip');
    await page.waitForFunction(
      () =>
        (document.querySelector('.completion-output')?.textContent ?? '').includes(
          'without sacrificing output quality.'
        ),
      { timeout: 10_000 }
    );
    await sleep(250);
    await page.screenshot({ path: resolve(MEDIA_DIR, 'dashboard-playground-sse.png'), fullPage: true });
    console.log('Captured docs/media/dashboard-playground-sse.png');

    // Tab 4: Models & Circuits
    await page.click('button.nav-item:has-text("Models & Circuits")');
    await page.waitForSelector('.models-grid');
    await sleep(250);
    await page.screenshot({ path: resolve(MEDIA_DIR, 'dashboard-models-circuits.png'), fullPage: true });
    console.log('Captured docs/media/dashboard-models-circuits.png');

    // Tab 5: Policies (with Policy Builder open!)
    await page.click('button.nav-item:has-text("Policies")');
    await page.waitForSelector('.policies-stack');
    await page.click('button:has-text("+ New Policy")');
    await page.waitForSelector('.builder-card');
    await sleep(250);
    await page.screenshot({ path: resolve(MEDIA_DIR, 'dashboard-policies.png'), fullPage: true });
    console.log('Captured docs/media/dashboard-policies.png');

    await hiResCtx.close();

    // --- PART 2: Lossless Keyframe Animated Demo GIF (1040x640, razor-sharp & <1MB) ---
    const gifCtx = await browser.newContext({
      viewport: { width: 1040, height: 640 },
      deviceScaleFactor: 1,
    });
    const vPage = await gifCtx.newPage();
    const gifFrames: Array<{ png: PNG; delayMs: number }> = [];
    const snap = async (delayMs: number): Promise<void> => {
      const buf = await vPage.screenshot({ type: 'png' });
      gifFrames.push({ png: PNG.sync.read(buf), delayMs });
    };

    await vPage.goto(dashUrl, { waitUntil: 'networkidle' });
    await vPage.fill('input[name="apiKey"]', DEMO_API_KEY);
    await vPage.click('button[type="submit"]');
    await vPage.waitForSelector('.kpi-grid');
    await sleep(250);
    await snap(1500);

    // Click top row -> open Trace Inspector
    await vPage.click('table.data-table tbody tr:first-child');
    await vPage.waitForSelector('.inspector-card');
    await vPage.locator('.inspector-card').scrollIntoViewIfNeeded();
    await sleep(200);
    await snap(1800);

    // Routing Simulator -> Eval-Driven Triage
    await vPage.click('button.nav-item:has-text("Routing Simulator")');
    await vPage.waitForSelector('.presets-bar');
    await vPage.click('button:has-text("Eval-Driven Triage")');
    await vPage.waitForSelector('.winner-banner');
    await sleep(200);
    await snap(1800);

    // Routing Simulator -> Restricted + Ollama Outage (T-01 Fail-Closed 503)
    await vPage.click('button:has-text("Restricted + Ollama Outage (T-01)")');
    await vPage.waitForSelector('.fail-closed-banner');
    await sleep(200);
    await snap(2200);

    // Live Playground -> Stream SSE tokens step-by-step
    await vPage.click('button.nav-item:has-text("Live Playground")');
    await vPage.waitForSelector('textarea[name="playPrompt"]');
    await sleep(150);
    await snap(700);
    await vPage.click('button:has-text("Send Completion")');
    for (let i = 0; i < 6; i++) {
      await sleep(130);
      await snap(160);
    }
    await vPage.waitForFunction(
      () =>
        (document.querySelector('.completion-output')?.textContent ?? '').includes(
          'without sacrificing output quality.'
        ),
      { timeout: 10_000 }
    );
    await sleep(200);
    await snap(1800);

    // Models & Circuits -> Trip OPEN -> Reset CLOSED
    await vPage.click('button.nav-item:has-text("Models & Circuits")');
    await vPage.waitForSelector('.models-grid');
    await sleep(200);
    await snap(1100);
    await vPage.click('.model-card:first-child button:has-text("Trip Circuit")');
    await sleep(250);
    await snap(1400);
    await vPage.click('.model-card:first-child button:has-text("Reset Circuit")');
    await sleep(250);
    await snap(1000);

    // Policies
    await vPage.click('button.nav-item:has-text("Policies")');
    await vPage.waitForSelector('.policies-stack');
    await sleep(200);
    await snap(1600);

    await gifCtx.close();

    const gif = GIFEncoder();
    for (const { png, delayMs } of gifFrames) {
      const palette = quantize(png.data, 128);
      const index = applyPalette(png.data, palette);
      gif.writeFrame(index, png.width, png.height, {
        palette,
        delay: delayMs,
        repeat: 0,
      });
    }
    gif.finish();
    const gifOutPath = resolve(MEDIA_DIR, 'arbitergate-demo.gif');
    await writeFile(gifOutPath, gif.bytes());
    console.log(
      `Generated docs/media/arbitergate-demo.gif (${gifFrames.length} lossless frames, ${(gif.bytes().length / 1024).toFixed(1)} KB)`
    );
  } finally {
    await browser.close();
    await new Promise<void>((r) => dashServer.close(() => r()));
    await gateway.close();
  }
}

void main();
