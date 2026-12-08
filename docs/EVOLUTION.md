# ArbiterGate — Engineering Evolution & Incremental Backlog

This document tracks the phased delivery of **ArbiterGate** from Phase 0 through v0.1.0 MVP and post-MVP intelligence milestones, with explicit acceptance criteria for every milestone.

---

## Current Status

- **Completed:**
  - **Phase 0 (Discovery, Governance, Architecture, Threat Model, ADRs 0001–0006 & Benchmark Plan)**
  - **Phase 1 (Monorepo Bootstrap & Gateway Foundation — OpenAI-Compatible API, Cloud + Ollama Providers, SSE Streaming)**
  - **Phase 2 (Intelligent Routing & Policy Engine — `@arbitergate/core`, 9-Stage Deterministic Router, `POST /v1/routing/simulate`)**
  - **Phase 3 (Resilience, Budgets & Security Hardening — Circuit Breaker, Policy-Safe Fallback, `@arbitergate/persistence`, Threat Model T-01..T-10 Suite)**
  - **Phase 4 (Observability, EvalLoom Integration & MVP `v0.1.0` Benchmarks — OpenTelemetry, `integrations/evalloom`, Examples, Measured Benchmarks A & C)**
  - **Phase 5 (Hybrid Intelligence — `DeterministicTaskClassifier`, Closed-Loop `evaluation_driven` Auto-Classification, Verifiable Safe Model Escalation, Project-Scoped Exact/Semantic Cache, Control Plane Overview API, Measured Benchmarks B/D/E)**
  - **Phase 6 (Distribution & Developer Experience — `@arbitergate/dashboard` Angular 22 Admin UI + Interactive Routing Simulator, `@arbitergate/sdk` TypeScript Client, Full-Stack Docker Compose `--profile app`)**
  - **Phase 7 (Live Control Plane CRUD — Atomic Hot-Reload Policies, Live Project Budgets, Live Circuit Trip/Reset in Gateway, SDK & Angular 22 Dashboard)**
- **Next Up (`v0.2.0` Track):**
  - **Phase 8:** Native **Google Gemini** + local **vLLM** zero-SDK providers
  - **Phase 9:** Production Ops & Release `v0.1.0` (Prometheus `/metrics`, OTel/Grafana Compose profile, Postgres migration CLI, Release/npm CI workflow)
  - **Phase 10:** Dashboard Analytics Charts & Live EvaluationProfile Editor

---

## Incremental Roadmap & Acceptance Criteria

### Phase 0 — Discovery, Governance & Architecture — Done
- [x] Competitive analysis & naming conflict resolution (**ArbiterGate**, `@arbitergate/*`).
- [x] Open-source governance (`LICENSE` Apache-2.0, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `CHANGELOG.md`, GitHub templates).
- [x] Architecture Overview, 9-stage Routing/Policy Engine specification, Threat Model, and Benchmark Plan A–E.
- [x] ADRs `0001`–`0006`.

### Phase 1 — Gateway Foundation (`apps/gateway`, `contracts`, `providers`) — Done
- [x] Nx 24 + pnpm 10 + TypeScript 6.0 strict + ESLint 10 `@nx/enforce-module-boundaries` + Vitest 5 + GitHub Actions CI + Docker Compose (PostgreSQL 18 + Valkey 8).
- [x] `@arbitergate/contracts`: Zod 4 OpenAI-compatible Chat Completions request/response/SSE chunk schemas, `ModelDescriptor`, `RoutingPolicy`, `RoutingDecisionTrace`.
- [x] `@arbitergate/providers`: Native `fetch` adapters with buffered + SSE streaming, cancellation (`AbortSignal`), SSRF URL guard, and error normalization for **OpenAI-compatible / DeepSeek**, **Anthropic**, and **Ollama (local)**.
- [x] `@arbitergate/gateway`: Fastify 5 API with `GET /health`, `GET /ready`, `GET /v1/models`, `POST /v1/chat/completions` (buffered + SSE), OpenAPI 3.1 (`/docs`), and API key auth.
- **Acceptance Criteria:** Real OpenAI JS SDK client executes buffered and streaming completions through ArbiterGate against cloud providers (OpenAI-compatible/DeepSeek, Anthropic) and local Ollama; all 24 contract, SSRF, adapter, and streaming tests pass (`pnpm build && pnpm typecheck && pnpm lint && pnpm test`).

### Phase 2 — Intelligent Routing & Policy Engine (`@arbitergate/core`) — Done
- [x] Model Registry with explicit capabilities, privacy/locality tier, and versioned pricing.
- [x] Declarative Policy Engine (`hard_constraint` > `soft_preference` > `default_strategy`) with load-time conflict validation and prompt-injection isolation.
- [x] 9-stage Deterministic Routing Engine supporting `explicit`, `priority`, `lowest-cost`, `lowest-latency`, `capability-based`, `local-first`, and `evaluation_driven` strategies.
- [x] Explainable `RoutingDecisionTrace` returned on demand (`x-arbiter-explain: true`) and via `POST /v1/routing/simulate` dry-run endpoint.
- **Acceptance Criteria:** Restricted-data requests fail closed (`503`/`422`) with `0` cloud calls when local models are unavailable; simulator (`POST /v1/routing/simulate`) and live router (`POST /v1/chat/completions`) produce identical deterministic decision traces (35 passing tests across 4 workspace packages).

### Phase 3 — Resilience, Budgets & Security Hardening (`@arbitergate/core`, `@arbitergate/persistence`) — Done
- [x] Per-provider Circuit Breaker (`CLOSED` / `OPEN` / `HALF_OPEN`), bounded retries with exponential backoff + jitter, global request deadline propagation, and **policy-safe fallback** (pre-first-chunk only).
- [x] PostgreSQL 18 + Drizzle ORM persistence (`projects`, `api_keys`, `models`, `policies`, `usage_records`, `routing_decisions`, `budgets`, `budget_reservations`) + Valkey 8 rate limiting & atomic Lua budget reservation.
- [x] Security test suite covering Threat Model T-01 through T-10 (SSRF, concurrent budget TOCTOU race, cross-project isolation, secret redaction in logs/errors, mid-stream failure safety).
- **Acceptance Criteria:** 20 concurrent HTTP requests against a 5-request budget execute strictly `5` requests (`15` rejected with `402`); fault-injection suite proves `0` policy violations under outage and bounded retry amplification (54 passing tests across 5 workspace packages).

### Phase 4 — Observability, EvalLoom Integration & MVP `v0.1.0` Benchmarks — Done
- [x] OpenTelemetry instrumentation separating gateway overhead (`arbitergate.gateway_overhead_ms`) from upstream inference latency (`arbitergate.upstream_latency_ms`) and streaming TTFT (`arbitergate.ttft_ms`, `gen_ai.stream.first_token`).
- [x] Optional fail-open `integrations/evalloom` (`@arbitergate/evalloom`) bounded-queue telemetry exporter + standalone/HTTP-synced `EvaluationProfile` loader with stale-cache fallback.
- [x] Executable examples (`examples/basic-client`, `examples/hybrid-routing`, `examples/evalloom-closed-loop`).
- [x] Reproducible **Benchmark A (Gateway Overhead)** (`pnpm bench:a`) and **Benchmark C (Resilience)** (`pnpm bench:c`) scripts & real measured reports in `benchmarks/reports/`.
- **Acceptance Criteria:** All MVP `v0.1.0` checks green across 6 workspace packages; gateway internal overhead measured (`0.14–0.24 ms` P99 buffered, `0.09–1.06 ms` P99 SSE) and published honestly alongside limitations; Benchmark C proves `0` policy violations and `1.06x` bounded retry amplification; EvalLoom outage causes `0` failed inference calls.

### Phase 5 — Hybrid Intelligence (Post-v0.1) — Done
- [x] Deterministic + lightweight task complexity classification (`DeterministicTaskClassifier` covering `classification`, `extraction`, `summarization`, `coding`, `reasoning`, `tool_calling`, `creative`, `general`, preserving Threat Model T-02 prompt-injection isolation).
- [x] Closed-loop `evaluation_driven` routing powered by auto-classified task categories + sample-size confidence weighting + versioned EvalLoom `EvaluationProfile`s.
- [x] Verifiable **Safe Model Escalation** (`executeWithSafeEscalation`: `invalid_json`, `schema_mismatch`, `invalid_tool_call`, `length_truncation`, `empty_response`; buffered-only, policy-compliant fallback targets only, budget & deadline guarded).
- [x] Reproducible **Benchmark B (Cost vs Quality)** (`pnpm bench:b`), **Benchmark D (Hybrid Local vs Cloud)** (`pnpm bench:d`), and **Benchmark E (Routing Intelligence & Cache False-Hit Rate)** (`pnpm bench:e`) scripts & real reports in `benchmarks/reports/`.
- [x] Experimental project-scoped exact/semantic cache (`InMemoryResponseCache` with strict tenant & sensitivity isolation, LRU+TTL, and measured false-hit rate in Benchmark E) + dashboard-ready read APIs (`GET /v1/policies`, `GET /v1/gateway/overview`).
- **Acceptance Criteria:** `DeterministicTaskClassifier` achieves `97.5%` Macro-F1 at `0.011 ms` P50 (`$0` cost); Safe Model Escalation recovers malformed JSON on public tasks while executing `0` cloud escalations on `sensitivity=restricted`; tenant-isolated cache & overview endpoints pass all 66 tests across 6 workspace packages.

### Phase 6 — Distribution & Developer Experience — Done
- [x] `@arbitergate/dashboard` (`apps/dashboard`, Angular 22.3 zoneless signals Admin UI) featuring Overview & live project-scoped trace inspector, Interactive Routing Simulator (`POST /v1/routing/simulate` with presets and simulated outage fault injection), Live Inference Playground (buffered & real-time SSE streaming), Models & Circuit Breakers grid, and three-tier Policies explorer.
- [x] `@arbitergate/sdk` (`packages/sdk`, zero-dependency Node 22 + browser TypeScript client) covering Data Plane (`chatCompletions`, `chatCompletionsStream`) and Control Plane (`simulateRouting`, `listModels`, `listPolicies`, `getProjectBudget`, `getGatewayOverview`).
- [x] One-command Docker Compose full stack (`docker compose --profile app up --build`) with multi-stage Dockerfiles (`apps/gateway/Dockerfile`, `apps/dashboard/Dockerfile` + Nginx SSE-safe `/api/*` reverse proxy).
- **Acceptance Criteria:** All 8 workspace projects (`contracts`, `core`, `providers`, `persistence`, `evalloom-integration`, `sdk`, `gateway`, `dashboard`) pass `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm test` (`69/69` tests passing) with strict `@nx/enforce-module-boundaries` enforcement.

### Phase 7 — Live Control Plane CRUD (`v0.2.0`) — Done
- [x] Atomic hot-reload `PolicyEngine.upsertPolicy` / `deletePolicy` / `replacePolicies` with load-time conflict rollback (`HTTP 409 policy_conflict`), `ProviderCircuitBreaker.forceOpen` / per-model health checking, and `BudgetStorePort.setBudget`.
- [x] Live Control Plane endpoints: `POST /v1/policies`, `DELETE /v1/policies/:policyId`, `PUT /v1/projects/:projectId/budget` (strict cross-project `403` isolation), and `POST /v1/circuits/action`.
- [x] `@arbitergate/sdk` CRUD helpers + live Policy Builder, Toggle/Delete, Inline Budget Editor, and Circuit Trip/Reset buttons in `@arbitergate/dashboard` (Angular 22).

### Phase 8 — Native Google Gemini & Local vLLM Providers (`v0.2.0`)
- [ ] Zero-SDK `GeminiAdapter` (`/v1beta/models/:model:generateContent` + SSE streaming) and `VllmAdapter` (OpenAI-compatible local GPU server with health & model discovery probes).

### Phase 9 — Production Ops & Release `v0.1.0`
- [ ] Prometheus `/metrics` endpoint, OTel Collector + Grafana Compose profile with prebuilt ArbiterGate dashboard JSON, Postgres SQL migration runner CLI, and automated GitHub Release / npm publish workflow.

### Phase 10 — Dashboard Analytics Charts & EvaluationProfile Editor
- [ ] Latency/cost breakdown SVG charts, interactive EvaluationProfile JSON loader/editor in Angular 22 Dashboard, and live visual verification.
