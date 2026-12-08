<div align="center">

<img src="apps/dashboard/src/favicon.svg" alt="ArbiterGate Logo" width="76" height="76" />

# ArbiterGate

**Intelligent, policy-driven, explainable LLM routing infrastructure for local and cloud AI models.**

[![License](https://img.shields.io/badge/License-Apache_2.0-2563eb.svg)](LICENSE)
[![Status](https://img.shields.io/badge/Status-v0.1.0--alpha_Active_Development-0284c7.svg)](docs/EVOLUTION.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0_strict-3178c6.svg)](docs/adr/0003-technology-stack-and-dependency-policy.md)
[![Dashboard](https://img.shields.io/badge/Admin_UI-Angular_22_Zoneless-dd0031.svg)](apps/dashboard)
[![Tests](https://img.shields.io/badge/Tests-72_Passing_Across_8_Packages-10b981.svg)](docs/EVOLUTION.md)

*Drop-in OpenAI-compatible inference gateway with deterministic 9-stage routing, fail-closed privacy policies, verifiable Safe Model Escalation, atomic budgets, circuit breakers, OpenTelemetry, optional EvalLoom closed-loop evaluation, and an Angular 22 Admin Console.*

[Quick Start](#-quick-start) · [Dashboard Tour](#-angular-22-admin-dashboard-tour) · [How Routing Works](#-how-it-works-9-stage-deterministic-pipeline) · [Examples](#-code-examples) · [Benchmarks](#-reproducible-benchmarks-a--e) · [Architecture Docs](#-architecture--documentation)

<br />

![ArbiterGate Live Demo Walkthrough](docs/media/arbitergate-demo.gif)

</div>

---

## Design Principles & Explicit Trade-Offs

> **Project Maturity:** ArbiterGate is currently an **early-stage (`v0.1.0-alpha`)** open-source project under active development. Core routing, policy enforcement, security isolation, and HTTP benchmarks are tested locally and in CI, while live multi-provider production telemetry and external battle-testing are ongoing.

ArbiterGate is designed as a deterministic **inference arbiter** around five concrete architectural choices (each with explicit trade-offs):

| Design Principle | How ArbiterGate Implements It | Explicit Trade-Off / Limitation |
|---|---|---|
| **Deterministic Explainability** | Every decision emits a `RoutingDecisionTrace` (`x-arbiter-explain: true`) and dry-run `POST /v1/routing/simulate` with exact policy IDs and elimination reasons — zero LLM involvement. | Heuristic task classification falls back to `general` on implicit multilingual phrasing (`42.3%` Macro-F1 on unseen EN/PT-BR/ES holdout vs `97.5%` explicit) unless callers send trusted `x-arbiter-task` headers or plug in a custom `TaskClassifierPort`. |
| **Fail-Closed Privacy (T-01)** | `hard_constraint` policies are intersected first using strictly trusted context (never prompt text); fallback & escalation pools contain **zero** non-compliant models (`HTTP 503` on restricted local outage). | Prioritizes strict compliance over availability when all compliant local models are down — by design, restricted data never silently fails over to cloud. |
| **Verifiable Safe Escalation (ADR-0005)** | Escalation triggers only on deterministic contract checks (`invalid_json`, `schema_mismatch`, `invalid_tool_call`, `length_truncation`), strictly in buffered mode, bounded by `maxHops`, budget, and policies. | Does not escalate streaming (`stream: true`) responses after the first chunk (ADR-0004) and does not detect semantic hallucinations on valid free-form prose. |
| **Multi-Tenant & Admin RBAC (T-07)** | Project API keys are strictly isolated for budgets, response cache partitions, and decision feeds; global policy and circuit-breaker mutations require `role: 'admin'` (`403 admin_required` otherwise). | Currently uses hashed API key entries + Drizzle/Valkey stores; enterprise OIDC/SSO admin login is not yet implemented. |
| **Zero-SDK Core Runtime** | Native Node.js 22 `fetch` provider adapters with SSRF guard, redirect blocking, and secret redaction (`0.14–0.24 ms` P99 internal overhead). | Provider-specific beta features outside the normalized OpenAI contract must be passed via `x_arbiter.providerOptions`. |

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

ArbiterGate ships with an **Angular 22 zoneless signals console** (`apps/dashboard`) so engineers and compliance teams can inspect, simulate, and manage routing live (read/simulate with project keys; global policy & circuit mutations require an admin key).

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

Every benchmark is **reproducible via a single command** and explicitly separates **live runtime measurements** from **calibrated dry-run routing simulations** in [`benchmarks/reports/`](benchmarks/reports).

### 1. Live Runtime & Local HTTP Benchmarks (Measured Directly)

| Benchmark | Command | Measured Results (`AMD Ryzen 5 7600`, Node `v22.23.1`) | Full Report |
|---|---|---|---|
| **A — Gateway Overhead** | `pnpm bench:a` | Internal gateway overhead: **`0.14–0.24 ms` P99** buffered (`1,103–1,420 req/s` at conc 10–200), **`0.09–1.06 ms` P99** SSE streaming (`1,478–1,526 req/s`) | [Report A](benchmarks/reports/benchmark-a-overhead.md) |
| **C — Resilience & Faults** | `pnpm bench:c` | Primary HTTP 500/429 failover: **`50/50 (100%)`** success, **`1.06x`** retry amplification; Restricted local outage (T-01): **`30/30` fail-closed (`0` cloud leaks)**; Mid-stream SSE drop (T-08): **`20/20` clean `event: error`**, `0` post-first-chunk fallbacks | [Report C](benchmarks/reports/benchmark-c-resilience.md) |
| **E — Classifier & Cache** | `pnpm bench:e` | `DeterministicTaskClassifier` (`0.009 ms` P50, `$0`): **`97.5%` Macro-F1** on explicit split vs **`42.3%` Macro-F1** (`80–100%` precision, conservative fallback to `general`) on **unseen multilingual holdout (EN / PT-BR / ES)** — motivating future specialized classifiers via `TaskClassifierPort`. Cache (`N_neg=30` adversarial negatives): `semantic@0.92` observed `0/30` FP (**`0.0%` FDR**, **`0.0%` FPR**, 95% UCB `≤ 10.0%` — finite sample, not a formal guarantee); intentionally loose `semantic@0.70` observed `14/30` FP (**`58.3%` FDR**, **`46.7%` FPR**) | [Report E](benchmarks/reports/benchmark-e-routing-intelligence.md) |

### 2. Real Live Models (`--live`) vs Calibrated Dry-Run Routing Models (Benchmarks B & D)

| Benchmark | Live Measured Results (`--live`) | Calibrated Dry-Run Mechanics (`N=400` / `N=100`) | Reports |
|---|---|---|---|
| **B — Cost vs Quality** | Real APIs (`claude-sonnet-4-6`, `claude-haiku-5-5`, `deepseek-chat`, 12 verifiable oracles; Ollama offline): `always-economy` (`deepseek-chat`) achieved **`75.0%` (`$0.00153`, `1,635 ms` P95)** vs `always-premium` `66.7%` (`$0.02113`) and uncalibrated `evaluation-driven+escalation` `66.7%` (`16.7%` live escalations) — empirically demonstrating that evaluation-driven routing requires live domain-calibrated EvalLoom profiles rather than static priors | `always-premium`: `97.3%` (`$2.376`) · `always-economy`: `90.8%` (`$0.183`, `6.5%` regret) · `evaluation-driven+escalation`: **`95.3%`**, **`49.2%` savings vs premium**, **`2.0%` regret** | [Live B](benchmarks/reports/benchmark-b-cost-quality-live.md) · [Dry-Run B](benchmarks/reports/benchmark-b-cost-quality.md) |
| **D — Hybrid Local vs Cloud** | Real streaming speed probes: `deepseek-chat` **`881 ms` TTFT / `119.6 tok/s`**, `claude-haiku-5-5` **`659 ms` TTFT / `53.5 tok/s`**, `claude-sonnet-4-6` **`438 ms` TTFT / `19.8 tok/s`** *(local Ollama skipped on host without Ollama running)* | 100-request enterprise mix (30% restricted / 70% public): **`0` restricted cloud leaks**, **`61.9%`** cheaper than cloud-only (including amortized local GPU/electricity cost) | [Live D](benchmarks/reports/benchmark-d-hybrid-local-cloud-live.md) · [Dry-Run D](benchmarks/reports/benchmark-d-hybrid-local-cloud.md) |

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
