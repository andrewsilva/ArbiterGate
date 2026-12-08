# ArbiterGate — Architecture Overview

## 1. Architectural Style

ArbiterGate is designed as a **Modular Monolith** inside an **Nx 24 + pnpm 10** TypeScript 6.0 strict monorepo, with strict compile-time dependency boundaries enforced by `@nx/enforce-module-boundaries`.

Instead of premature microservice fragmentation, ArbiterGate separates **Data Plane** and **Control Plane** logically within the codebase and HTTP surface so they can be scaled independently later without rewriting domain logic.

```mermaid
flowchart LR
  Client["Client App / Agent"] -->|"POST /v1/chat/completions"| DP["Data Plane (Fastify 5)"]
  Admin["Operator / CI"] -->|"GET/POST /v1/admin/*"| CP["Control Plane (Fastify 5)"]

  subgraph Core["@arbitergate/core (Zero-Infra Domain)"]
    Auth["API Key Auth & Project Isolation"]
    Policy["Policy Engine (Hard Constraints > Soft Prefs)"]
    Router["Deterministic Routing Engine + Decision Trace"]
    Resilience["Circuit Breaker, Timeouts, Policy-Safe Fallback"]
    Budget["Cost Estimator & Atomic Budget Guard"]
  end

  DP --> Auth --> Policy --> Router --> Resilience
  Router <--> Budget
  Resilience --> Providers["@arbitergate/providers (Native fetch + SSE)"]
  Providers --> Cloud["Anthropic / OpenAI / DeepSeek / Gemini"]
  Providers --> Local["Ollama / OpenAI-Compatible / vLLM"]

  CP --> PG[("PostgreSQL 18")]
  DP -.->|"Async / Fail-Open"| OTel["OpenTelemetry & Metrics"]
  DP -.->|"Optional Fail-Open"| EvalLoom["EvalLoom Integration (@evalloom/sdk)"]
  EvalLoom -.->|"Versioned EvaluationProfile"| Router
  Budget <--> Valkey[("Valkey 8 (Rate Limit, Circuit State, Budget)")]
```

---

## 2. Logical Plane Separation

### Data Plane (`/v1/chat/completions`, `/v1/models`, `/v1/routing/simulate`)
Optimized for low overhead (`< 3 ms` P99 gateway latency excluding upstream LLM time), high concurrency, streaming pass-through, and deterministic failure handling:
- API key authentication + project isolation
- Request normalization into typed internal `InferenceRequest`
- Mandatory policy evaluation (`hard_constraint` fails closed)
- Capability + health + circuit-breaker filtering
- Deterministic candidate scoring & `RoutingDecisionTrace` construction
- Upstream provider execution (buffered or SSE streaming) with `AbortSignal` deadline/cancellation propagation
- Response normalization, token/cost accounting, and asynchronous fail-open telemetry emission

### Control Plane (`/v1/admin/*`, future Angular Dashboard)
Focused on governance, configuration, and auditability:
- Projects & scoped API keys (SHA-256 timing-safe verification)
- Provider & Model Registry (capabilities, privacy tier, versioned pricing)
- Declarative Routing Policies (validation, conflict checks, dry-run simulation)
- Budgets, quotas, and provider health inspection
- EvaluationProfile import/sync (static JSON or optional EvalLoom connector)

---

## 3. Minimal MVP Monorepo Topology

Rather than creating 10 empty packages upfront, ArbiterGate starts with a minimal, high-cohesion workspace topology and extracts sub-packages only when an independent consumer exists:

```text
arbiter-gateway/
├── apps/
│   ├── gateway/                  # Fastify 5 HTTP Data Plane + Control Plane API, OpenAPI 3.1
│   └── dashboard/                # (Phase 6) Angular 22 Admin UI + Routing Simulator
├── packages/
│   ├── contracts/                # Shared Zod 4 schemas (OpenAI-compat, Policies, RoutingDecisionTrace)
│   ├── core/                     # Zero-infra domain: policies/, routing/, resilience/, metering/, registry/
│   ├── providers/                # Native fetch + SSE adapters (Anthropic, DeepSeek, OpenAI, Gemini, Ollama)
│   ├── persistence/              # Drizzle ORM + PostgreSQL 18 migrations & Valkey 8 state store
│   └── sdk/                      # TypeScript client SDK (@arbitergate/sdk)
├── integrations/
│   └── evalloom/                 # Optional fail-open telemetry exporter & EvaluationProfile loader
├── examples/
│   ├── basic-client/             # OpenAI-compatible client pointing at ArbiterGate
│   ├── hybrid-routing/           # Live cloud + Ollama privacy & cost routing proof
│   └── evalloom-closed-loop/     # End-to-end EvalLoom <-> ArbiterGate feedback loop
├── benchmarks/                   # Reproducible Benchmarks A-E scripts & reports
└── docs/
    ├── architecture/             # Architecture, Routing Engine, Threat Model, Benchmark Plan
    ├── adr/                      # Architecture Decision Records
    └── EVOLUTION.md              # Phased backlog & verification snapshots
```

### Statically Enforced Dependency Direction (`@nx/enforce-module-boundaries`)

- `scope:contracts` -> `[]` (Zod 4 only)
- `scope:core` -> `["scope:contracts"]` (zero HTTP, SQL, Valkey, or vendor SDKs)
- `scope:providers` -> `["scope:contracts"]` (native `fetch`, no `@arbitergate/core` coupling)
- `scope:persistence` -> `["scope:contracts", "scope:core"]`
- `scope:sdk` -> `["scope:contracts"]`
- `scope:integration` (`integrations/evalloom`) -> `["scope:contracts", "scope:core"]` + optional `@evalloom/sdk`
- `scope:app` (`apps/gateway`) -> composition root wiring ports and adapters

---

## 4. Optional EvalLoom Integration Boundary

ArbiterGate treats [EvalLoom](https://github.com/andrewsilva/EvalLoom) strictly as an optional external peer via two clean ports in `@arbitergate/core`:

1. **`TelemetrySinkPort` (Outbound — Fail-Open):**
   - `integrations/evalloom` implements this port using `@evalloom/sdk` (`captureMode: 'redacted'` by default).
   - Emits `gen_ai.*` LLM spans enriched with `arbitergate.routing.*` attributes (selected model, strategy, eliminated count, fallback attempts, gateway overhead ms).
   - If EvalLoom is down or unconfigured, inference continues with zero error impact.
2. **`EvaluationProfilePort` (Inbound — Cached / Versioned):**
   - Supplies task-category quality, pass-rate, latency, and cost profiles per model (`EvaluationProfile`).
   - Works standalone from a versioned JSON/YAML file or optionally syncs aggregated experiment matrices from EvalLoom's HTTP API (`GET /v1/projects/:projectId/experiments`).
   - Cached in memory with explicit version & timestamp so live routing never blocks on EvalLoom availability.
