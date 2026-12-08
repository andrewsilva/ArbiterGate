# ArbiterGate — Engineering Evolution & Incremental Backlog

This document tracks the phased delivery of **ArbiterGate** from Phase 0 through v0.1.0 MVP and post-MVP intelligence milestones, with explicit acceptance criteria for every milestone.

---

## Current Status

- **Completed:**
  - **Phase 0 (Discovery, Governance, Architecture, Threat Model, ADRs 0001–0006 & Benchmark Plan)**
  - **Phase 1 (Monorepo Bootstrap & Gateway Foundation — OpenAI-Compatible API, Cloud + Ollama Providers, SSE Streaming)**
  - **Phase 2 (Intelligent Routing & Policy Engine — `@arbitergate/core`, 9-Stage Deterministic Router, `POST /v1/routing/simulate`)**
  - **Phase 3 (Resilience, Budgets & Security Hardening — Circuit Breaker, Policy-Safe Fallback, `@arbitergate/persistence`, Threat Model T-01..T-10 Suite)**
- **Next Up:** **Phase 4 (Observability, EvalLoom Integration & MVP `v0.1.0` Benchmarks — OpenTelemetry, `integrations/evalloom`, Examples, Benchmarks A & C)**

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

### Phase 4 — Observability, EvalLoom Integration & MVP `v0.1.0` Benchmarks
- [ ] OpenTelemetry instrumentation separating gateway overhead from upstream inference latency and TTFT.
- [ ] Optional fail-open `integrations/evalloom` exporter (`@evalloom/sdk`) + `EvaluationProfile` loader.
- [ ] Executable examples (`examples/basic-client`, `examples/hybrid-routing`, `examples/evalloom-closed-loop`).
- [ ] Reproducible **Benchmark A (Gateway Overhead)** and **Benchmark C (Resilience)** scripts & measured reports.
- **Acceptance Criteria:** All MVP v0.1.0 checklist items green in CI; gateway P99 overhead measured and published honestly; EvalLoom outage causes `0` failed inference calls.

### Phase 5 — Hybrid Intelligence (Post-v0.1)
- [ ] Deterministic + lightweight task complexity classification (`classification`, `extraction`, `coding`, `reasoning`, `tool_calling`, etc.).
- [ ] Closed-loop `evaluation_driven` routing powered by versioned EvalLoom `EvaluationProfile`s.
- [ ] Verifiable **Safe Model Escalation** (schema/tool-call validation triggers, buffered-only, budget & privacy compliant).
- [ ] **Benchmark B (Cost vs Quality)**, **Benchmark D (Hybrid Local vs Cloud)**, and **Benchmark E (Routing Intelligence)**.
- [ ] Experimental project-scoped exact/semantic cache with measured false-hit rate.

### Phase 6 — Distribution & Developer Experience
- [ ] `@arbitergate/dashboard` (Angular 22 Admin UI + interactive Routing Simulator).
- [ ] `@arbitergate/sdk` TypeScript client + npm publication.
- [ ] One-command Docker Compose full stack (`--profile app`), releases, and live demo walkthrough.
