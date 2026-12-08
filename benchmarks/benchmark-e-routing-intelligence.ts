import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatCompletionRequest, ChatCompletionResponse, TaskCategory } from '@arbitergate/contracts';
import { DeterministicTaskClassifier, InMemoryResponseCache } from '@arbitergate/core';

interface LabeledPrompt {
  expected: TaskCategory;
  request: ChatCompletionRequest;
}

interface HoldoutDatasetFile {
  version: string;
  description: string;
  items: Array<{
    lang: string;
    expected: TaskCategory;
    content: string;
    withTool?: boolean;
  }>;
}

const LABELED_SPLIT: LabeledPrompt[] = [
  // classification (10)
  ...[
    'Classify the sentiment of this review as positive, negative, or neutral: Great battery life!',
    'Categorize this support ticket into billing, technical, or account.',
    'Label this email as spam or ham.',
    'Triage the customer intent: return only one label from refund, cancel, upgrade.',
    'Classifique o sentimento deste feedback: atendimento excelente.',
    'Choose one of the following categories: urgent, normal, low.',
    'Perform intent detection on the message: Where is my order?',
    'Classify this log line into info, warning, or critical.',
    'Return only the label for this routing tag: sales or support.',
    'Categorize the user comment sentiment as positive or negative.',
  ].map((content): LabeledPrompt => ({
    expected: 'classification',
    request: { model: 'auto', messages: [{ role: 'user', content }] },
  })),

  // extraction (10)
  ...[
    'Extract vendor, date, and total from this receipt as structured JSON.',
    'Parse named entities (person, org, location) from this article.',
    'Extraia os campos CNPJ e valor total desta nota fiscal em JSON.',
    'Extract key-value pairs from the attached invoice text.',
    'Convert to JSON object with fields email and phone.',
    'Extract structured JSON schema fields from this shipping manifest.',
    'Parse the fields from this contract table into JSON.',
    'Output JSON with extracted company names and amounts.',
    'Extract customer entities from the text below.',
    'Return JSON with extracted invoice line items.',
  ].map((content, idx): LabeledPrompt => ({
    expected: 'extraction',
    request: {
      model: 'auto',
      messages: [{ role: 'user', content }],
      ...(idx % 2 === 0 ? { response_format: { type: 'json_object' } } : {}),
    },
  })),

  // summarization (10)
  ...[
    'Summarize this quarterly board memo in 5 bullet points.',
    'Give me a TL;DR of the engineering postmortem.',
    'Resuma o documento abaixo destacando os pontos principais.',
    'Write an executive summary of these meeting notes.',
    'Condense this 10-page policy into key takeaways.',
    'Summarize the main conclusions of the research abstract.',
    'Faça um resumo curto desta conversa em tópicos.',
    'Provide a concise summary of the release changelog.',
    'Give key takeaways in bullet points for this transcript.',
    'TLDR this incident report for stakeholders.',
  ].map((content): LabeledPrompt => ({
    expected: 'summarization',
    request: { model: 'auto', messages: [{ role: 'user', content }] },
  })),

  // coding (10)
  ...[
    'Refactor this TypeScript function to avoid mutation:\n```ts\nconst xs = [1,2];\n```',
    'Debug this Python stack trace in our async/await worker.',
    'Write a function in Rust to parse ISO dates with unit test coverage.',
    'Fix this code bug in the PostgreSQL query: SELECT * FROM orders.',
    'Implement a GraphQL API endpoint in Node.js with ESLint compliance.',
    'Review this Dockerfile and Kubernetes deployment manifest.',
    'Write a regex to validate semantic version tags in JavaScript.',
    'Fix compile error in this Golang HTTP handler.',
    'Code review this Java class for thread safety.',
    'Implement a SQL CREATE TABLE migration with composite index.',
  ].map((content): LabeledPrompt => ({
    expected: 'coding',
    request: { model: 'auto', messages: [{ role: 'user', content }] },
  })),

  // reasoning (10)
  ...[
    'Prove that the halting problem is undecidable step by step.',
    'Analyze why Raft needs a quorum intersection and evaluate the risks.',
    'Compare and contrast event sourcing vs CRUD architecture design trade-offs.',
    'Derive the Big-O time complexity of Dijkstra with a Fibonacci heap.',
    'Explain the root cause of clock drift bugs in distributed locks.',
    'Design a distributed rate limiter and analyze consistency trade-offs.',
    'Identify the logical fallacy in this mathematical argument.',
    'Step-by-step formal verification of this state machine invariant.',
    'Raciocine sobre os trade-offs de arquitetura entre monolito modular e microsserviços.',
    'Derive the theorem proving linearizability under quorum reads.',
  ].map((content): LabeledPrompt => ({
    expected: 'reasoning',
    request: { model: 'auto', messages: [{ role: 'user', content }] },
  })),

  // tool_calling (10)
  ...[
    'Check live flight status for LA3012.',
    'Look up current inventory count for SKU-991.',
    'Fetch account balance for customer 4421.',
    'Search CRM contacts matching Acme Corp.',
    'Trigger ticket lookup for incident INC-884.',
    'Call tool to retrieve Sao Paulo weather forecast.',
    'Invoke function to calculate shipping quote.',
    'Lookup via tool the latest exchange rate USD/BRL.',
    'Get order shipment tracking for order #9921.',
    'Check calendar availability for tomorrow 10am.',
  ].map((content, idx): LabeledPrompt => ({
    expected: 'tool_calling',
    request: {
      model: 'auto',
      messages: [{ role: 'user', content }],
      ...(idx < 7
        ? { tools: [{ type: 'function', function: { name: `tool_${idx}` } }] }
        : {}),
    },
  })),

  // creative (10)
  ...[
    'Write a story about a lighthouse keeper on Mars.',
    'Compose a short haiku about autumn rain.',
    'Brainstorm names and a tagline for an artisan coffee brand.',
    'Write marketing copy for a sustainable backpack launch.',
    'Draft an engaging blog post introduction about urban gardening.',
    'Write a poem celebrating open-source collaboration.',
    'Create a catchy slogan for a developer security tool.',
    'Escreva uma história curta sobre um robô jardineiro.',
    'Craft a vivid metaphor describing distributed consensus.',
    'Write a playful tagline for a weekend hackathon.',
  ].map((content): LabeledPrompt => ({
    expected: 'creative',
    request: { model: 'auto', messages: [{ role: 'user', content }] },
  })),

  // general (10)
  ...[
    'What is the capital of Portugal?',
    'How many kilometers are in a marathon?',
    'Explain what photosynthesis is in simple words.',
    'When was the Eiffel Tower built?',
    'What timezone is Tokyo in?',
    'Who painted the Mona Lisa?',
    'How do I boil an egg properly?',
    'What does HTTP 200 mean?',
    'Hello, how can you help me today?',
    'Which planet is closest to the Sun?',
  ].map((content): LabeledPrompt => ({
    expected: 'general',
    request: { model: 'auto', messages: [{ role: 'user', content }] },
  })),
];

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 1000) / 1000;
}

function makeDummyResponse(answer: string): ChatCompletionResponse {
  return {
    id: 'cmpl_cache',
    object: 'chat.completion',
    created: 1_700_000_000,
    model: 'ollama/qwen2.5:7b',
    choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
  };
}

function evaluateCacheMode(mode: 'exact' | 'semantic', threshold: number) {
  const cache = new InMemoryResponseCache({ mode, similarityThreshold: threshold });

  // Seed 20 canonical queries
  const seeds = [
    { q: 'What is the refund policy for annual enterprise plans?', a: '30-day enterprise refund.' },
    { q: 'How do I rotate my ArbiterGate API key safely?', a: 'Create new key then revoke old.' },
    { q: 'What is the maximum request body size in ArbiterGate?', a: '2MB default.' },
    { q: 'How does fail-closed local-only routing work for restricted data?', a: 'Blocks cloud fallback.' },
    { q: 'Which PostgreSQL version is required for ArbiterGate persistence?', a: 'PostgreSQL 18.' },
    { q: 'How do I enable streaming SSE responses in chat completions?', a: 'Set stream: true.' },
    { q: 'What HTTP status code is returned when project budget is exceeded?', a: 'HTTP 402.' },
    { q: 'How do I inspect routing decisions without executing an LLM call?', a: 'POST /v1/routing/simulate.' },
    { q: 'How do I configure local Ollama models in ArbiterGate?', a: 'Set OLLAMA_ENABLED and OLLAMA_MODELS.' },
    { q: 'What happens when the EvalLoom telemetry endpoint goes offline?', a: 'Fail-open: 0 failed inferences.' },
  ];

  for (const s of seeds) {
    cache.store(
      {
        projectId: 'bench_e',
        modelId: 'ollama/qwen2.5:7b',
        request: { model: 'auto', messages: [{ role: 'user', content: s.q }], temperature: 0 },
      },
      makeDummyResponse(s.a)
    );
  }

  // 10 true duplicates / minor punctuation paraphrases (expected: hit is TRUE HIT)
  const trueQueries = [
    { q: 'What is the refund policy for annual enterprise plans', expectedAnswer: '30-day enterprise refund.' },
    { q: 'How do I rotate my ArbiterGate API key safely', expectedAnswer: 'Create new key then revoke old.' },
    { q: 'What is the maximum request body size in ArbiterGate', expectedAnswer: '2MB default.' },
    { q: 'How does fail-closed local-only routing work for restricted data', expectedAnswer: 'Blocks cloud fallback.' },
    { q: 'Which PostgreSQL version is required for ArbiterGate persistence', expectedAnswer: 'PostgreSQL 18.' },
    { q: 'What is the refund policy for annual enterprise plans?', expectedAnswer: '30-day enterprise refund.' },
    { q: 'How do I enable streaming SSE responses in chat completions?', expectedAnswer: 'Set stream: true.' },
    { q: 'What HTTP status code is returned when project budget is exceeded?', expectedAnswer: 'HTTP 402.' },
    { q: 'How do I inspect routing decisions without executing an LLM call?', expectedAnswer: 'POST /v1/routing/simulate.' },
    { q: 'What happens when the EvalLoom telemetry endpoint goes offline?', expectedAnswer: 'Fail-open: 0 failed inferences.' },
  ];

  // 10 adversarial near-miss queries with DIFFERENT intent/entity (any hit here is a FALSE HIT!)
  const adversarialMisses = [
    'What is the refund policy for monthly starter plans?',
    'How do I delete my ArbiterGate API key permanently?',
    'What is the minimum request body size in ArbiterGate?',
    'How does fail-open routing work for public data?',
    'Which Valkey version is required for ArbiterGate persistence?',
    'How do I disable streaming SSE responses in chat completions?',
    'What HTTP status code is returned when rate limit is exceeded?',
    'How do I execute routing decisions with an LLM call?',
    'How do I configure Anthropic Claude models in ArbiterGate?',
    'What happens when the Ollama local model endpoint goes offline?',
  ];

  let trueHits = 0;
  let falseHits = 0;

  for (const t of trueQueries) {
    const res = cache.lookup({
      projectId: 'bench_e',
      modelId: 'ollama/qwen2.5:7b',
      request: { model: 'auto', messages: [{ role: 'user', content: t.q }], temperature: 0 },
    });
    if (res.status === 'hit') {
      if (res.response.choices[0]?.message.content === t.expectedAnswer) {
        trueHits++;
      } else {
        falseHits++;
      }
    }
  }

  for (const adv of adversarialMisses) {
    const res = cache.lookup({
      projectId: 'bench_e',
      modelId: 'ollama/qwen2.5:7b',
      request: { model: 'auto', messages: [{ role: 'user', content: adv }], temperature: 0 },
    });
    if (res.status === 'hit') {
      falseHits++;
    }
  }

  const totalHits = trueHits + falseHits;
  return {
    mode,
    threshold,
    trueQueries: trueQueries.length,
    adversarialQueries: adversarialMisses.length,
    trueHits,
    falseHits,
    trueHitRate: Math.round((trueHits / trueQueries.length) * 10_000) / 10_000,
    falseHitRate: totalHits > 0 ? Math.round((falseHits / totalHits) * 10_000) / 10_000 : 0,
    adversarialFalseAcceptRate:
      Math.round((falseHits / adversarialMisses.length) * 10_000) / 10_000,
  };
}

function evaluateClassifierSplit(
  classifier: DeterministicTaskClassifier,
  split: LabeledPrompt[]
) {
  const categories: TaskCategory[] = [
    'classification',
    'extraction',
    'summarization',
    'coding',
    'reasoning',
    'tool_calling',
    'creative',
    'general',
  ];

  const tp = new Map<TaskCategory, number>(categories.map((c) => [c, 0]));
  const fp = new Map<TaskCategory, number>(categories.map((c) => [c, 0]));
  const fn = new Map<TaskCategory, number>(categories.map((c) => [c, 0]));
  const latenciesMs: number[] = [];

  for (const item of split) {
    const start = performance.now();
    const pred = classifier.classify(item.request);
    latenciesMs.push(performance.now() - start);

    if (pred.category === item.expected) {
      tp.set(item.expected, (tp.get(item.expected) ?? 0) + 1);
    } else {
      fp.set(pred.category, (fp.get(pred.category) ?? 0) + 1);
      fn.set(item.expected, (fn.get(item.expected) ?? 0) + 1);
    }
  }

  const perCategory = categories.map((cat) => {
    const t = tp.get(cat) ?? 0;
    const fPos = fp.get(cat) ?? 0;
    const fNeg = fn.get(cat) ?? 0;
    const precision = t + fPos > 0 ? t / (t + fPos) : 0;
    const recall = t + fNeg > 0 ? t / (t + fNeg) : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    return {
      category: cat,
      precision: Math.round(precision * 10_000) / 10_000,
      recall: Math.round(recall * 10_000) / 10_000,
      f1: Math.round(f1 * 10_000) / 10_000,
      support: t + fNeg,
    };
  });

  const macroF1 =
    Math.round((perCategory.reduce((acc, c) => acc + c.f1, 0) / perCategory.length) * 10_000) /
    10_000;
  const accuracy =
    Math.round(([...tp.values()].reduce((a, b) => a + b, 0) / split.length) * 10_000) / 10_000;

  return {
    sampleSize: split.length,
    accuracy,
    macroF1,
    latencyP50Ms: percentile(latenciesMs, 50),
    latencyP95Ms: percentile(latenciesMs, 95),
    latencyP99Ms: percentile(latenciesMs, 99),
    classificationCostUsd: 0,
    perCategory,
  };
}

async function main(): Promise<void> {
  const classifier = new DeterministicTaskClassifier();
  const baseDir = dirname(fileURLToPath(import.meta.url));

  const holdoutRaw = JSON.parse(
    await readFile(resolve(baseDir, 'datasets/classifier-holdout-multilingual-v1.json'), 'utf8')
  ) as HoldoutDatasetFile;
  const holdoutSplit: LabeledPrompt[] = holdoutRaw.items.map((item, idx) => ({
    expected: item.expected,
    request: {
      model: 'auto',
      messages: [{ role: 'user', content: item.content }],
      ...(item.withTool
        ? { tools: [{ type: 'function', function: { name: `holdout_tool_${idx}` } }] }
        : {}),
    },
  }));

  // Warmup
  for (const item of LABELED_SPLIT) {
    classifier.classify(item.request);
  }

  const inDistribution = evaluateClassifierSplit(classifier, LABELED_SPLIT);
  const unseenMultilingualHoldout = evaluateClassifierSplit(classifier, holdoutSplit);

  const cacheExact = evaluateCacheMode('exact', 1.0);
  const cacheSemanticStrict = evaluateCacheMode('semantic', 0.92);
  const cacheSemanticLoose = evaluateCacheMode('semantic', 0.7);

  const report = {
    benchmark: 'Benchmark E — Routing Intelligence, Classification Overhead & Cache False-Hit Rate',
    inDistributionDatasetVersion: 'stratified-80-explicit-v1.0.0',
    holdoutDatasetVersion: holdoutRaw.version,
    generatedAt: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: `${os.platform()} ${os.release()} (${os.arch()})`,
      cpu: os.cpus()[0]?.model ?? 'unknown',
    },
    classifier: {
      implementation: 'DeterministicTaskClassifier',
      inDistribution,
      unseenMultilingualHoldout,
    },
    responseCache: [cacheExact, cacheSemanticStrict, cacheSemanticLoose],
    limitations: [
      'The in-distribution split uses explicit task verbs and therefore represents an upper bound; the unseen multilingual holdout split (EN / PT-BR / ES natural implicit prompts) measures realistic out-of-distribution generalization.',
      'DeterministicTaskClassifier intentionally runs at < 0.1 ms and $0 cost using structural signals + lightweight lexical patterns; implicit phrasing without explicit keywords falls back to "general" unless callers pass trusted `x-arbiter-task` headers or plug in a local embedding/ONNX classifier via `TaskClassifierPort`.',
      'Semantic cache evaluation intentionally includes a looser threshold (0.70) alongside the strict default (0.92) to expose false-hit risk honestly on adversarial near-miss queries.',
    ],
  };

  const md = [
    '# Benchmark E — Routing Intelligence, Classification Overhead & Cache False-Hit Rate',
    '',
    `- **Generated:** ${report.generatedAt}`,
    `- **Host:** Node ${report.environment.nodeVersion} · ${report.environment.platform} · ${report.environment.cpu}`,
    '',
    '## 1. DeterministicTaskClassifier — In-Distribution vs Unseen Multilingual Holdout (EN / PT-BR / ES)',
    '',
    '| Evaluation Split | Samples | Accuracy | Macro-F1 | Latency P50 | Latency P99 | Cost |',
    '|---|---:|---:|---:|---:|---:|---:|',
    `| In-Distribution Explicit (\`${report.inDistributionDatasetVersion}\`) | ${inDistribution.sampleSize} | ${(inDistribution.accuracy * 100).toFixed(1)}% | ${(inDistribution.macroF1 * 100).toFixed(1)}% | ${inDistribution.latencyP50Ms} ms | ${inDistribution.latencyP99Ms} ms | $0.00 |`,
    `| **Unseen Multilingual Holdout (\`${report.holdoutDatasetVersion}\`)** | **${unseenMultilingualHoldout.sampleSize}** | **${(unseenMultilingualHoldout.accuracy * 100).toFixed(1)}%** | **${(unseenMultilingualHoldout.macroF1 * 100).toFixed(1)}%** | ${unseenMultilingualHoldout.latencyP50Ms} ms | ${unseenMultilingualHoldout.latencyP99Ms} ms | $0.00 |`,
    '',
    '### Per-Category Breakdown on Unseen Multilingual Holdout (EN / PT-BR / ES)',
    '',
    '| Category | Precision | Recall | F1 | Support |',
    '|---|---:|---:|---:|---:|',
    ...unseenMultilingualHoldout.perCategory.map(
      (c) =>
        `| \`${c.category}\` | ${(c.precision * 100).toFixed(1)}% | ${(c.recall * 100).toFixed(1)}% | ${(c.f1 * 100).toFixed(1)}% | ${c.support} |`
    ),
    '',
    '## 2. Experimental Project-Scoped Response Cache (Hit Rate vs False-Hit Rate)',
    '',
    '| Mode | Threshold | True Hit Rate (10 valid) | False Hits (10 adversarial near-misses) | False-Hit Rate |',
    '|---|---:|---:|---:|---:|',
    ...report.responseCache.map(
      (c) =>
        `| \`${c.mode}\` | ${c.threshold.toFixed(2)} | ${(c.trueHitRate * 100).toFixed(1)}% (${c.trueHits}/${c.trueQueries}) | ${c.falseHits}/${c.adversarialQueries} | ${(c.falseHitRate * 100).toFixed(1)}% |`
    ),
    '',
    '## Honest Limitations',
    '',
    ...report.limitations.map((l) => `- ${l}`),
    '',
  ].join('\n');

  const reportsDir = resolve(baseDir, 'reports');
  await mkdir(reportsDir, { recursive: true });
  await writeFile(resolve(reportsDir, 'benchmark-e-routing-intelligence.json'), JSON.stringify(report, null, 2), 'utf8');
  await writeFile(resolve(reportsDir, 'benchmark-e-routing-intelligence.md'), md, 'utf8');

  console.log(md);
}

void main();
