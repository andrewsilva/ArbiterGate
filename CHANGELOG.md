# Changelog

All notable changes to **ArbiterGate** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Phase 7 — Live Control Plane CRUD (`@arbitergate/core`, `@arbitergate/gateway`, `@arbitergate/sdk`, `@arbitergate/dashboard`):**
  - Added atomic `PolicyEngine.upsertPolicy`, `deletePolicy`, and `replacePolicies` (validates full conflict graph before swapping live rules), `ProviderCircuitBreaker.forceOpen` with per-model/per-provider health checks, and `BudgetStorePort.setBudget`.
  - Exposed `POST /v1/policies` (`409 policy_conflict` on contradiction), `DELETE /v1/policies/:policyId`, tenant-isolated `PUT /v1/projects/:projectId/budget`, and `POST /v1/circuits/action` (`open` / `reset` / `reset_all`) with CORS `PUT, DELETE` support.
  - Extended `@arbitergate/sdk` and `@arbitergate/dashboard` with live Policy Builder, Enable/Disable/Delete controls, Inline Project Budget editor, and live Circuit Breaker Trip/Reset controls.
- **Phase 6 — Distribution & Developer Experience (`@arbitergate/dashboard`, `@arbitergate/sdk`, Full-Stack Docker):**
  - Added `@arbitergate/dashboard` (`apps/dashboard`, `scope:dashboard`): Angular 22.3 zoneless signals Admin Console with Overview & live project-scoped Trace Inspector, Interactive Routing Simulator (presets + outage fault injection), Live Buffered/SSE Inference Playground, Models & Circuit Breakers grid, and three-tier Policies explorer.
  - Added `@arbitergate/sdk` (`packages/sdk`, `scope:sdk`): zero-dependency TypeScript client for Node.js 22+ and browsers covering OpenAI-compatible buffered/SSE completions, routing simulation, and Control Plane APIs.
  - Added explicit CORS header handling (`CORS_ALLOWED_ORIGINS`, exposing `x-arbiter-*` telemetry headers) in `@arbitergate/gateway`.
  - Added multi-stage Dockerfiles (`apps/gateway/Dockerfile`, `apps/dashboard/Dockerfile` + Nginx `/api/*` SSE proxy) and `docker compose --profile app up --build` full-stack deployment.
- **Phase 5 — Hybrid Intelligence & Benchmarks B/D/E:**
  - Added `DeterministicTaskClassifier` (`@arbitergate/core`) with zero-cost sub-millisecond task & complexity classification (`97.5%` Macro-F1, `0.011 ms` P50) wired into `RoutingEngine` for auto-classified `evaluation_driven` routing while preserving Threat Model T-02 prompt-injection isolation (`PolicyEngine` continues receiving strictly trusted context).
  - Added verifiable **Safe Model Escalation** (`executeWithSafeEscalation`, ADR-0005): buffered-only deterministic triggers (`invalid_json`, `schema_mismatch`, `invalid_tool_call`, `length_truncation`, `empty_response`) bounded by `maxHops`, remaining deadline, atomic budget reservation, and strictly policy-compliant fallback candidates (`0` cloud escalations under `sensitivity=restricted`).
  - Added experimental project-scoped exact/semantic response cache (`InMemoryResponseCache`, opt-in via `RESPONSE_CACHE_ENABLED=true`) with strict tenant/model/policy partitioning, confidential/restricted bypass, LRU+TTL eviction, and measured false-hit rate.
  - Added dashboard-ready project-scoped Control Plane read endpoints (`GET /v1/policies`, `GET /v1/gateway/overview`) and optional `ARBITERGATE_PROJECT_BUDGETS_JSON` env configuration.
  - Added reproducible Benchmarks B, D, and E (`pnpm bench:b`, `pnpm bench:d`, `pnpm bench:e`) and published measured reports in `benchmarks/reports/`.
- **Phase 4 — Observability, EvalLoom Integration & MVP `v0.1.0` Benchmarks:**
  - Added OpenTelemetry (`@opentelemetry/api` + `@opentelemetry/sdk-trace` + OTLP HTTP exporter) instrumentation in `@arbitergate/gateway` separating `arbitergate.gateway_overhead_ms`, `arbitergate.upstream_latency_ms`, and streaming `arbitergate.ttft_ms` (`gen_ai.stream.first_token`) alongside `gen_ai.*` and `arbitergate.routing.*` attributes.
  - Added optional fail-open `@arbitergate/evalloom` (`integrations/evalloom`, `scope:integration`) with bounded-queue batch span export, edge secret/PII redaction, and `EvalLoomProfileLoader` supporting both standalone JSON files and EvalLoom HTTP sync with graceful stale-cache fallback.
  - Added executable examples (`examples/basic-client`, `examples/hybrid-routing`, `examples/evalloom-closed-loop`).
  - Added reproducible Benchmark A (`pnpm bench:a`) and Benchmark C (`pnpm bench:c`) scripts and published measured reports in `benchmarks/reports/` (`0.14–0.24 ms` internal P99 gateway overhead; `1.06x` bounded retry amplification and `0` policy violations under outage).
- **Phase 3 — Resilience, Budgets & Security Hardening (`@arbitergate/core`, `@arbitergate/persistence`):**
  - Added per-provider `ProviderCircuitBreaker` (`CLOSED` / `OPEN` / `HALF_OPEN`, rolling P95 latency tracking, `ModelHealthPort` adapter) and `ResilientExecutor` (bounded retries with exponential backoff + jitter, global request deadline propagation, and strictly policy-safe pre-first-chunk fallback).
  - Added `@arbitergate/persistence` (`scope:persistence`) with PostgreSQL 18 Drizzle ORM schema & explicit SQL migration (`0001_initial_schema.sql` covering `projects`, `api_keys`, `models`, `policies`, `usage_records`, `routing_decisions`, `budgets`, `budget_reservations`), transactional `PostgresBudgetStore`, project-scoped `RoutingAuditRepository`, and Valkey 8 (`ioredis`) atomic Lua `ValkeyRateLimiter` & `ValkeyBudgetStore`.
  - Wired resilience, per-project rate limiting, atomic pre-flight budget reservation/settlement/release, fail-open telemetry emission, and tenant-isolated `GET /v1/projects/:projectId/budget` into `@arbitergate/gateway`.
  - Added comprehensive Threat Model security & fault-injection test suite (`T-01` through `T-10`) verifying 20-request concurrency budget safety (max 5 executed), `0` policy violations under outage, bounded retry amplification, cross-project `403` isolation, Pino log & error secret redaction, mid-stream safety, and telemetry fail-open (54 passing tests).
- **Phase 2 — Intelligent Routing & Policy Engine (`@arbitergate/core`):**
  - Added zero-infrastructure `@arbitergate/core` package (`scope:core`) with `ModelRegistry` (explicit capabilities, execution locality tier, and versioned USD cost estimation) and domain ports (`ModelHealthPort`, `EvaluationProfilePort`, `TelemetrySinkPort`).
  - Implemented declarative `PolicyEngine` with strict three-tier precedence (`hard_constraint` > `soft_preference` > `default_strategy`), load-time conflict validation (contradictory execution/provider/model rules, duplicate IDs), and prompt-injection isolation (Threat Model T-02).
  - Implemented 9-stage deterministic `RoutingEngine` supporting `explicit`, `priority`, `lowest-cost`, `lowest-latency`, `capability-based`, `local-first`, and `evaluation_driven` strategies with fail-closed `422`/`503` enforcement and policy-safe fallback ordering.
  - Wired `RoutingEngine` into `@arbitergate/gateway` with on-demand `RoutingDecisionTrace` (`x-arbiter-explain: true` in buffered JSON & SSE response headers) and `POST /v1/routing/simulate` dry-run endpoint documented in OpenAPI 3.1.
  - Verified Phase 2 acceptance criteria: `0` cloud calls under restricted-data local outage and deterministic parity between simulator and live router (35 passing tests).
- **Phase 1 — Monorepo Bootstrap & Gateway Foundation:**
  - Bootstrapped Nx 24 + pnpm 10 + TypeScript 6.0 strict monorepo with ESLint 10 (`@nx/enforce-module-boundaries`), Vitest 5, GitHub Actions CI (`.github/workflows/ci.yml`), and Docker Compose (`postgres:18-alpine` + `valkey/valkey:8-alpine`).
  - Added `@arbitergate/contracts` with Zod 4 schemas for OpenAI-compatible Chat Completions (buffered & SSE chunks), `ModelDescriptor`, `RoutingPolicy`, `RoutingDecisionTrace`, `EvaluationProfile`, and normalized provider errors.
  - Added `@arbitergate/providers` with zero vendor SDKs: native `fetch` adapters for OpenAI-compatible / DeepSeek, Anthropic (`/v1/messages`), and Ollama (`/api/chat`, `/api/tags`), supporting buffered + streaming responses, `AbortSignal` propagation, redirect blocking, SSRF URL guard, and secret-redacted error normalization.
  - Added `@arbitergate/gateway` (Fastify 5 + `fastify-type-provider-zod`) exposing `GET /health`, `GET /ready`, `GET /v1/models`, `POST /v1/chat/completions` (buffered & safe SSE streaming), OpenAPI 3.1 documentation (`/docs`), Pino secret redaction, and SHA-256 timing-safe API key authentication.
  - Verified end-to-end OpenAI JS SDK compatibility (buffered, streaming, tool-call relay) across cloud providers and local Ollama (24 passing tests).
- **Phase 0 — Discovery, Governance & Architecture Foundation:**
  - Established project identity (**ArbiterGate**, `@arbitergate/*`) after competitive and naming conflict analysis.
  - Added open-source governance (`LICENSE` Apache-2.0, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, issue & PR templates).
  - Authored core architecture documentation (`overview.md`, `routing-engine.md`, `threat-model.md`, `benchmarks.md`).
  - Recorded Architecture Decision Records `ADR-0001` through `ADR-0006`.
  - Defined incremental Milestone 0–6 roadmap and acceptance criteria in `docs/EVOLUTION.md`.
