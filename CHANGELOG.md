# Changelog

All notable changes to **ArbiterGate** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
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
