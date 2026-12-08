# ADR-0003: Technology Stack, Runtime Versions & Minimal Dependency Policy

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

ArbiterGate must deliver low single-digit millisecond gateway overhead, native SSE streaming, strong runtime schema validation at untrusted HTTP boundaries, clean interoperability with EvalLoom, and straightforward open-source contributor onboarding.

## Decision

Standardize on the following verified, permissive-licensed stack (aligned with EvalLoom where beneficial):

| Layer | Technology | Rationale |
| --- | --- | --- |
| Language & Runtime | TypeScript 6.0 (`strict`) on Node.js 22+ LTS | Native `fetch`, `AbortSignal`, Web Streams, fast startup, strong type safety, shared ecosystem with EvalLoom. |
| Monorepo & Packages | Nx 24 + pnpm 10 | Fast task caching, strict ESLint module boundary enforcement. |
| HTTP Framework | Fastify 5 + `fastify-type-provider-zod` | Low overhead, native Pino redacting logger, OpenAPI 3.1 via `@fastify/swagger`. |
| Runtime Contracts | Zod 4 | Single source of truth for HTTP validation, policies, and OpenAPI schemas. |
| Relational Store | PostgreSQL 18 + Drizzle ORM | Strong transactional guarantees, explicit SQL migrations, zero magic runtime behavior. |
| Ephemeral / Coordination Store | **Valkey 8** (BSD-3) via `ioredis` | Open-source Redis-compatible store without restrictive licensing; powers rate limiting, circuit-breaker coordination, and atomic budget reservation. |
| Telemetry | OpenTelemetry (`gen_ai.*`) + optional `@evalloom/sdk` | Vendor-neutral observability without lock-in. |
| Provider HTTP | Native Node.js `fetch` (zero vendor SDKs) | Minimal attack surface, full control over timeouts, SSRF guards, cancellation, and SSE streams. |
| Testing & Benchmarks | Vitest 5 + `autocannon` / `k6` | Fast unit/functional/contract/fault-injection suites and reproducible load benchmarks. |

## Trade-offs & Limitations

- Node.js/Fastify will not beat Go (Bifrost) or C++ (Envoy) at extreme raw RPS (> 20k RPS/core). Because upstream LLM inference latency is typically 300 ms–10,000 ms, a `< 3 ms` P99 gateway overhead is operationally negligible while offering far faster iteration on policy, routing, and TypeScript contract safety.
- Zero vendor LLM SDKs (`openai`, `@anthropic-ai/sdk`, etc.) will be installed in the core gateway runtime.
