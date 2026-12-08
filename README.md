<div align="center">

<img src="apps/dashboard/src/favicon.svg" alt="ArbiterGate Logo" width="76" height="76" />

# ArbiterGate

**Intelligent, policy-driven, explainable LLM routing infrastructure for local and cloud AI models.**

[![License](https://img.shields.io/badge/License-Apache_2.0-2563eb.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0_strict-3178c6.svg)](docs/adr/0003-technology-stack-and-dependency-policy.md)
[![Dashboard](https://img.shields.io/badge/Admin_UI-Angular_22_Zoneless-dd0031.svg)](apps/dashboard)
[![Tests](https://img.shields.io/badge/Tests-72_Passing_Across_8_Packages-10b981.svg)](docs/EVOLUTION.md)
[![Benchmarks](https://img.shields.io/badge/Benchmarks-A_through_E_Measured-f59e0b.svg)](benchmarks/README.md)

*Drop-in OpenAI-compatible inference gateway with deterministic 9-stage routing, fail-closed privacy policies, verifiable Safe Model Escalation, atomic budgets, circuit breakers, OpenTelemetry, optional EvalLoom closed-loop evaluation, and an Angular 22 Admin Console.*

[Quick Start](#-quick-start) · [Dashboard Tour](#-angular-22-admin-dashboard-tour) · [How Routing Works](#-how-it-works-9-stage-deterministic-pipeline) · [Examples](#-code-examples) · [Benchmarks](#-reproducible-benchmarks-a--e) · [Architecture Docs](#-architecture--documentation)

<br />

![ArbiterGate Live Demo Walkthrough](docs/media/arbitergate-demo.gif)

</div>

---

## Why ArbiterGate?

Most LLM gateways are either **blind API proxies** (no real routing intelligence) or **opaque black-box routers** (unclear why a model was picked, silent fallback to cloud during local outages, fragile LLM-self-confidence cascades).

**ArbiterGate** acts as a deterministic **inference arbiter** built around four engineering guarantees:

| Capability | Typical Proxy / Black-Box Router | ArbiterGate |
|---|---|---|
| **Routing Explainability** | Opaque score or post-hoc LLM guess | Deterministic `RoutingDecisionTrace` on every request (`x-arbiter-explain: true`) + zero-cost dry-run `POST /v1/routing/simulate` |
| **Privacy Under Outage (T-01)** | Silent fallback to cloud APIs when local Ollama fails | **Fail-closed (`HTTP 503`)**: `hard_constraint` policies are intersected first; fallback & escalation pools contain **zero** non-compliant models |
| **Model Cascading / Escalation** | Fragile LLM "are you confident?" prompts | **Verifiable Safe Model Escalation (ADR-0005)**: deterministic validators (`invalid_json`, `schema_mismatch`, `invalid_tool_call`, `length_truncation`), buffered-only, budget & privacy compliant |
| **Cost vs Quality Optimization** | Static hardcoded rules | Closed-loop `evaluation_driven` routing powered by versioned [EvalLoom](https://github.com/andrewsilva/EvalLoom) `EvaluationProfile`s + sub-millisecond `DeterministicTaskClassifier` |
| **Core Runtime Footprint** | Heavy vendor SDKs & lock-in | **Zero vendor LLM SDKs** in core runtime — pure Node 22 native `fetch` adapters with SSRF guard, secret redaction, and `0.14–0.24 ms` P99 internal overhead |

---

## Architecture at a Glance

```mermaid
flowchart LR
  Client["OpenAI SDK / @arbitergate/sdk / curl"] --> Gateway
  UI["Angular 22 Admin Dashboard<br/>(Simulator · Playground · Live CRUD)"] --> Gateway

  subgraph Gateway["@arbitergate/gateway (Fastify 5 · OpenAPI 3.1)"]
    Auth["Timing-Safe SHA-256 Auth<br/>+ Rate Limiter (Valkey / Memory)"]
    Router["9-Stage Deterministic Router<br/>PolicyEngine · TaskClassifier"]
    Cache["Project-Scoped Cache<br/>(Exact & Semantic · Restricted Bypass)"]
    Exec["ResilientExecutor<br/>Circuit Breaker · Atomic Budgets · Safe Escalation"]
    Auth --> Router --> Cache --> Exec
  end

  Exec --> Local["Local Inference<br/>Ollama (qwen2.5, llama3.2)"]
  Exec --> Cloud["Cloud Providers (Zero-SDK native fetch)<br/>Anthropic · OpenAI · DeepSeek"]
  Gateway -. "Fail-Open OTel / Bounded Queue" .-> Obs["OpenTelemetry OTLP<br/>+ Optional EvalLoom"]
  Obs -. "Versioned EvaluationProfile" .-> Router
  Gateway --> Store["PostgreSQL 18 (Drizzle)<br/>+ Valkey 8 (Atomic Lua)"]
```

---

## Angular 22 Admin Dashboard Tour

ArbiterGate ships with a production-ready **Angular 22 zoneless signals console** (`apps/dashboard`) so engineers and compliance teams can inspect, simulate, and govern routing live without editing config files.

### 1. Overview, Live Budgets, Cache & Decision Trace Inspector
Real-time KPIs (local vs cloud fleet, circuit breaker health, project budget ceiling & spend bar, semantic cache hit rate, loaded EvalLoom profile) and a project-scoped live decision feed — click any row to inspect its exact `RoutingDecisionTrace`, `taskClassification` signals, fallback chain, and eliminated candidates:

![Overview and Trace Inspector](docs/media/dashboard-overview.png)

### 2. Interactive Routing Simulator (`POST /v1/routing/simulate`)
Dry-run any strategy, sensitivity level, capability requirement, or **simulated provider outage** at zero token cost — guaranteed 100% deterministic parity with the live router:

| Closed-Loop Evaluation-Driven Selection | Fail-Closed Privacy Under Local Outage (Threat Model T-01) |
|---|---|
| ![Eval-Driven Routing Simulation](docs/media/dashboard-simulator-eval.png) | ![Restricted Outage Fail-Closed Simulation](docs/media/dashboard-simulator-outage-t01.png) |
| Auto-classifies `classification`, applies `evalloom-exp-2026-12` quality floor, and picks the lowest-cost qualifying model (`ollama/qwen2.5:7b`). | With both local Ollama models marked `DOWN`, all 3 cloud models are eliminated (`POLICY_EXECUTION_LOCAL_REQUIRED`) and the gateway **fails closed with `HTTP 503` and 0 cloud leaks**. |

### 3. Live Inference Playground (Buffered & Real-Time SSE Streaming)
Execute real `POST /v1/chat/completions` requests with `stream: true` and `x-arbiter-explain: true`, inspecting separated `overhead`, `upstream`, and `TTFT` telemetry headers alongside the live trace:

![Live SSE Inference Playground](docs/media/dashboard-playground-sse.png)

### 4. Models, Live Circuit Breakers & Atomic 3-Tier Policy Builder
Trip or reset circuit breakers live to verify failover behavior, and create, toggle, or delete policies across `hard_constraint` > `soft_preference` > `default_strategy` with automatic `HTTP 409 policy_conflict` validation before hot-reload:

| Registered Models & Live Circuit Breakers | Declarative 3-Tier Policy Engine & Live Builder |
|---|---|
| ![Models and Circuit Breakers](docs/media/dashboard-models-circuits.png) | ![Declarative Policy Builder](docs/media/dashboard-policies.png) |

---

## How It Works: 9-Stage Deterministic Pipeline

Every request through `POST /v1/chat/completions` and `POST /v1/routing/simulate` runs the exact same deterministic pipeline in `@arbitergate/core`:

1. **Normalize & Classify:** Validates OpenAI-compatible payload and runs `DeterministicTaskClassifier` (`0.011 ms` P50, `$0` cost) to infer task category & complexity when `x-arbiter-task` is omitted.
2. **Resolve Trusted Policies (T-02 Isolated):** Evaluates `hard_constraint` > `soft_preference` > `default_strategy` using **strictly trusted context** (API key project, environment, trusted headers) — never prompt text.
3. **Hard Constraint Filtering:** Intersects all matching `hard_constraint` rules (`execution: local|cloud`, `allowedProviders`, `blockedModels`, `maxCostUsd`, `maxLatencyMs`). Non-compliant candidates are recorded with exact reason codes and policy IDs.
4. **Capability Filtering:** Removes models lacking required `streaming`, `tool_calling`, `structured_output`, `vision`, or `contextWindow`.
5. **Operational Health Filtering:** Excludes models whose circuit breaker is `OPEN`. If zero compliant models survive, fails closed (`HTTP 422` or `HTTP 503`).
6. **Deterministic Scoring:** Ranks surviving candidates by `local-first`, `evaluation_driven`, `lowest-cost`, `lowest-latency`, `capability-based`, `priority`, or `explicit`.
7. **Policy-Safe Fallback & Escalation Ordering:** Builds `fallbackOrder` strictly from models that survived Steps 3–5.
8. **Explainable Trace Emission:** Emits structured `RoutingDecisionTrace` (zero LLM involvement).
9. **Resilient Execution:** Performs optional project-scoped cache lookup, atomic pre-flight budget reservation, bounded retries with exponential backoff + jitter, pre-first-chunk safe SSE streaming, and buffered-only verifiable Safe Model Escalation.

---

## Code Examples

### 1. Drop-In OpenAI JS SDK Client (Zero Lock-In)

Point the official `openai` SDK at ArbiterGate and pass optional `x-arbiter-*` headers:

```ts
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://localhost:4000/v1',
  apiKey: process.env.ARBITERGATE_API_KEY,
  defaultHeaders: {
    'x-arbiter-strategy': 'local-first',
    'x-arbiter-sensitivity': 'restricted',
    'x-arbiter-explain': 'true',
  },
});

const response = await client.chat.completions.create({
  model: 'auto',
  messages: [{ role: 'user', content: 'Summarize this confidential legal NDA.' }],
});

console.log(response.choices[0]?.message.content);
```

### 2. Typed `@arbitergate/sdk` (Dry-Run Simulator + SSE Streaming + Control Plane CRUD)

```ts
import { ArbiterGateClient } from '@arbitergate/sdk';

const arbiter = new ArbiterGateClient({
  baseUrl: 'http://localhost:4000',
  apiKey: process.env.ARBITERGATE_API_KEY,
});

// 1. Dry-run deterministic routing simulation (0 tokens spent)
const sim = await arbiter.simulateRouting({
  request: { model: 'auto', messages: [{ role: 'user', content: 'Extract invoice JSON.' }] },
  context: { strategy: 'evaluation_driven', sensitivity: 'public' },
});
console.log('Winner:', sim.trace.selected?.modelId, 'Fallbacks:', sim.trace.fallbackOrder);

// 2. Real-time SSE streaming with TTFT & overhead headers
for await (const chunk of arbiter.chatCompletionsStream(
  { model: 'auto', messages: [{ role: 'user', content: 'Explain circuit breakers.' }] },
  {
    routing: { strategy: 'lowest-cost', explain: true },
    onMeta: (meta) => console.log(`Model: ${meta.model} | Overhead: ${meta.overheadMs}ms | TTFT: ${meta.ttftMs}ms`),
  }
)) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
}

// 3. Live Control Plane CRUD (atomic conflict-checked hot reload)
await arbiter.setProjectBudget('default', { limitUsd: 25.0 });
```

### 3. Declarative Policy Example (`POST /v1/policies`)

```json
{
  "id": "restricted-local-only",
  "description": "Fail-closed local-only execution for restricted data (Threat Model T-01).",
  "tier": "hard_constraint",
  "enabled": true,
  "priority": 1000,
  "when": { "sensitivity": "restricted" },
  "require": { "execution": "local" }
}
```

### 4. Runnable Standalone Examples (No External API Keys Required)

```bash
pnpm exec tsx examples/hybrid-routing/index.ts          # Local-first + fail-closed T-01 demo
pnpm exec tsx examples/evalloom-closed-loop/index.ts    # EvalLoom EvaluationProfile + fail-open outage proof
```

---

## Reproducible Benchmarks (A – E)

Every benchmark in ArbiterGate is **reproducible via a single command** and publishes real measured hardware/OS/Node metadata alongside honest limitations in [`benchmarks/reports/`](benchmarks/reports).

| Benchmark | Command | Headline Measured Results | Full Report |
|---|---|---|---|
| **A — Gateway Overhead** | `pnpm bench:a` | Internal gateway overhead: **`0.14–0.24 ms` P99** buffered (`1,103–1,420 req/s` at conc 10–200), **`0.09–1.06 ms` P99** SSE streaming (`1,478–1,526 req/s`) | [Report A](benchmarks/reports/benchmark-a-overhead.md) |
| **B — Cost vs Quality** | `pnpm bench:b` | `local-first+escalation` recovers **+10.0 pts** pass rate (`80.0% → 90.0%`) at **93.6% cost savings** vs premium; `evaluation-driven+escalation` matches premium pass rate (`91.7%`) at **50.3% savings** & **`0.0%` regret** | [Report B](benchmarks/reports/benchmark-b-cost-quality.md) |
| **C — Resilience & Faults** | `pnpm bench:c` | Primary HTTP 500/429 failover: **`50/50 (100%)`** success, **`1.06x`** bounded retry amplification; Restricted local outage (T-01): **`30/30` fail-closed (`0` cloud leaks)**; Mid-stream SSE drop (T-08): **`20/20` clean `event: error`**, `0` post-first-chunk fallbacks | [Report C](benchmarks/reports/benchmark-c-resilience.md) |
| **D — Hybrid Local vs Cloud** | `pnpm bench:d` | Enterprise 100-request mix (30% restricted / 70% public): **61.9% cheaper** than cloud-only (including amortized local GPU+power cost), **`90.2%`** avg quality vs `79.3%` local-only, **`0` restricted leaks** | [Report D](benchmarks/reports/benchmark-d-hybrid-local-cloud.md) |
| **E — Routing Intelligence** | `pnpm bench:e` | `DeterministicTaskClassifier`: **`97.5%` Macro-F1** at **`0.011 ms` P50** (`$0.00` cost); Project-scoped cache: **`0.0%` false-hit rate** in `exact` and `semantic@0.92` vs `41.2%` at intentionally loose `0.70` | [Report E](benchmarks/reports/benchmark-e-routing-intelligence.md) |

> *Honesty Note:* Benchmarks A, C, and E execute live HTTP / core pipelines on local Node.js 22 (`AMD Ryzen 5 7600`, Windows x64); Benchmarks B and D execute the real `RoutingEngine`, `DeterministicTaskClassifier`, and `executeWithSafeEscalation` against deterministic calibrated cost/quality models (including amortized local GPU/electricity cost rather than pretending local inference is `$0`). Full caveats are documented inside each report.

---

## Quick Start

### Option 1: Local Development (Gateway + Angular 22 Dashboard)

```bash
cp .env.example .env       # Configure ARBITERGATE_API_KEYS and any provider keys / Ollama
pnpm install
pnpm build && pnpm typecheck && pnpm lint && pnpm test
```

Open two terminals:
```bash
# Terminal 1 — Fastify 5 Gateway (http://localhost:4000 + Swagger at /docs)
pnpm dev

# Terminal 2 — Angular 22 Admin Dashboard (http://localhost:4200)
pnpm dev:dashboard
```

### Option 2: Full-Stack Docker Compose (One Command)

Starts **PostgreSQL 18**, **Valkey 8**, **ArbiterGate Gateway** (`:4000`), and **Angular 22 Dashboard** (`:4200`, Nginx reverse proxy with SSE support):

```bash
cp .env.example .env
docker compose --profile app up --build
```

### Regenerating Showcase Screenshots & Demo GIF

All screenshots and the animated walkthrough GIF in `docs/media/` are generated reproducibly against a self-contained in-process demo gateway + compiled Angular 22 bundle (zero real API keys used):

```bash
pnpm build && pnpm capture:media
```

---

## Monorepo Architecture (8 Nx Packages)

Strict module boundaries are enforced in CI via `@nx/enforce-module-boundaries`:

| Package | Scope Tag | Responsibility |
|---|---|---|
| [`packages/contracts`](packages/contracts) | `scope:contracts` | Zod 4 OpenAI-compatible Chat/SSE schemas, `ModelDescriptor`, `RoutingPolicy`, `RoutingDecisionTrace`, `EvaluationProfile` |
| [`packages/core`](packages/core) | `scope:core` | Zero-infra `ModelRegistry`, `PolicyEngine`, 9-stage `RoutingEngine`, `DeterministicTaskClassifier`, `ProviderCircuitBreaker`, `ResilientExecutor`, `SafeEscalation`, `InMemoryResponseCache` |
| [`packages/providers`](packages/providers) | `scope:providers` | Zero-SDK native `fetch` adapters (OpenAI-compatible/DeepSeek, Anthropic, Ollama), SSRF guard, redirect blocking, secret redaction |
| [`packages/persistence`](packages/persistence) | `scope:persistence` | PostgreSQL 18 Drizzle ORM 8-table schema & SQL migrations, transactional `PostgresBudgetStore`, `RoutingAuditRepository`, Valkey 8 atomic Lua rate limiter & budget store |
| [`packages/sdk`](packages/sdk) | `scope:sdk` | Zero-dependency browser & Node 22 TypeScript client for Data Plane & Control Plane |
| [`integrations/evalloom`](integrations/evalloom) | `scope:integration` | Optional fail-open bounded-queue span exporter, edge redaction, and `EvalLoomProfileLoader` with stale-cache fallback |
| [`apps/gateway`](apps/gateway) | `scope:app` | Fastify 5 API, OpenAPI 3.1 (`/docs`), SHA-256 timing-safe auth, OpenTelemetry spans & TTFT, Control Plane CRUD |
| [`apps/dashboard`](apps/dashboard) | `scope:dashboard` | Angular 22.3 zoneless signals Admin Console, Routing Simulator, SSE Playground, Models/Circuits & Policy Builder |

---

## Architecture & Documentation

- **[Architecture Overview](docs/architecture/overview.md)** — Data Plane vs Control Plane separation, modular monolith topology, and request lifecycle.
- **[Routing & Policy Engine Specification](docs/architecture/routing-engine.md)** — 9-stage deterministic pipeline, three-tier policy precedence, and `EvaluationProfile` contract.
- **[Threat Model (`T-01` – `T-10`)](docs/architecture/threat-model.md)** — Fail-closed restricted fallback, prompt-injection isolation, SSRF defense, concurrent budget TOCTOU protection, cross-project `403` isolation, and mid-stream safety.
- **[Benchmark Plan](docs/architecture/benchmarks.md)** — Methodology for Benchmarks A–E.
- **[Architecture Decision Records (`ADR-0001` – `ADR-0006`)](docs/adr/README.md)** — Key architectural choices and trade-offs.
- **[Engineering Evolution & Roadmap](docs/EVOLUTION.md)** — Phased milestones (Phases 0–7 complete; v0.2.0 track Phases 8–10).

---

## Ecosystem Companion

ArbiterGate operates **100% standalone** with zero required external platforms, while optionally integrating fail-open with:

- **[EvalLoom](https://github.com/andrewsilva/EvalLoom)** — AI Agent Observability, Evaluation, Experimentation & Safe Replay. ArbiterGate handles *online inference routing & governance*; EvalLoom handles *offline evaluation, datasets, regression gates & deep trace analysis*.

## Contributing & License

See [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md).  
Licensed under the [Apache License 2.0](LICENSE).
