# ArbiterGate

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Status](https://img.shields.io/badge/Status-Phases_0--6_Complete-10b981.svg)](docs/EVOLUTION.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0_strict-3178c6.svg)](docs/adr/0003-technology-stack-and-dependency-policy.md)

**Intelligent, policy-driven, explainable LLM routing infrastructure for local and cloud AI models.**

ArbiterGate is an open-source AI inference gateway built to route, govern, protect, and optimize LLM requests across commercial cloud providers (**Anthropic, OpenAI, DeepSeek, Google Gemini, OpenAI-compatible**) and local inference engines (**Ollama**, future **vLLM**).

Rather than acting as a blind API proxy, ArbiterGate acts as a deterministic **inference arbiter** built around three defensible engineering pillars:

1. **Explainable Policy-Driven Routing:** Every routing decision produces an auditable, deterministic `RoutingDecisionTrace` detailing mandatory constraints applied, eliminated candidates, scoring factors, and why the selected model won — never hallucinated post-hoc by another LLM.
2. **Closed-Loop Evaluation-Driven Routing:** Optionally integrates with [EvalLoom](https://github.com/andrewsilva/EvalLoom) so real measured task-category quality, latency, and cost profiles guide live routing decisions while exporting fail-open OpenTelemetry-aligned execution traces back for regression testing.
3. **Local-First Hybrid Governance & Safe Escalation:** Enforces hard privacy, capability, latency, and budget constraints before optimization, with policy-safe fallbacks, circuit breakers, and verifiable deterministic model escalation.

> **Current Stage:** **Phases 0–6 Complete** across 8 workspace projects — OpenAI-compatible Gateway, Policy/Routing Engine, Resilience & Security Hardening, OpenTelemetry, Optional EvalLoom Integration, Task Classifier, Safe Model Escalation, Project-Scoped Cache, `@arbitergate/sdk`, **Angular 22 Admin Dashboard**, Full-Stack Docker Compose, and Measured Benchmarks A–E. See [docs/EVOLUTION.md](docs/EVOLUTION.md).

---

## Quick Start (Local Development)

```bash
cp .env.example .env
pnpm install
pnpm build && pnpm typecheck && pnpm lint && pnpm test
pnpm dev               # Start Gateway on http://localhost:4000
pnpm dev:dashboard     # Start Angular 22 Admin Dashboard on http://localhost:4200
```

- **Angular 22 Admin Dashboard & Routing Simulator:** `http://localhost:4200` (proxies `/api/* → http://127.0.0.1:4000`)
- **OpenAPI 3.1 Swagger UI:** `http://localhost:4000/docs`
- **Health / Readiness:** `GET /health`, `GET /ready` (`?probe=true` for live provider checks)
- **OpenAI-Compatible API:** `GET /v1/models`, `POST /v1/chat/completions` (buffered & `stream: true` SSE, optional `x-arbiter-explain: true`)
- **Dry-Run Routing Simulator:** `POST /v1/routing/simulate` (deterministic `RoutingDecisionTrace` without upstream inference)
- **Full-Stack Docker Compose:** `docker compose --profile app up --build` (PostgreSQL 18 + Valkey 8 + Gateway + Dashboard)
- **Executable Examples:** `pnpm exec tsx examples/hybrid-routing/index.ts`, `pnpm exec tsx examples/evalloom-closed-loop/index.ts`
- **Measured Benchmarks (A–E):** `pnpm bench:a` ([A](benchmarks/reports/benchmark-a-overhead.md)), `pnpm bench:b` ([B](benchmarks/reports/benchmark-b-cost-quality.md)), `pnpm bench:c` ([C](benchmarks/reports/benchmark-c-resilience.md)), `pnpm bench:d` ([D](benchmarks/reports/benchmark-d-hybrid-local-cloud.md)), `pnpm bench:e` ([E](benchmarks/reports/benchmark-e-routing-intelligence.md))

---

## Architecture Documentation

- **[Architecture Overview](docs/architecture/overview.md)** — Logical Data Plane vs Control Plane separation, minimal modular-monolith topology, request lifecycle, and optional EvalLoom integration.
- **[Routing & Policy Engine Specification](docs/architecture/routing-engine.md)** — 9-stage deterministic routing pipeline, declarative policy precedence (`hard_constraint` > `soft_preference` > `default_strategy`), `RoutingDecisionTrace` schema, and `EvaluationProfile` contract.
- **[Threat Model](docs/architecture/threat-model.md)** — Security boundary analysis covering policy bypass, restricted data leakage on fallback, SSRF, concurrent budget exhaustion, retry storms, and secret redaction.
- **[Benchmark & Experiment Plan](docs/architecture/benchmarks.md)** — Reproducible methodology for Benchmarks A–E (Gateway Overhead, Cost vs Quality, Resilience, Hybrid Local/Cloud, Routing Intelligence).
- **[Architecture Decision Records (ADRs)](docs/adr/README.md)** — `ADR-0001` through `ADR-0006`.
- **[Engineering Evolution & Backlog](docs/EVOLUTION.md)** — Phased milestones (v0.1.0 MVP through Phase 6) with explicit acceptance criteria.

---

## Ecosystem Relationship

ArbiterGate operates **100% standalone** with zero required external platforms, while natively integrating as an optional companion to:

- **[EvalLoom](https://github.com/andrewsilva/EvalLoom)** — AI Agent Observability, Evaluation, Experimentation & Safe Replay. ArbiterGate handles *online inference routing & governance*; EvalLoom handles *offline evaluation, dataset management, regression gates & deep trace analysis*.

---

## Contributing & Security

Please read [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md) before opening a pull request or reporting a vulnerability.

## License

Licensed under the [Apache License 2.0](LICENSE).
