# ADR-0001: Naming (`ArbiterGate`), Positioning & Competitive Differentiation

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

The initial project concept used the working title *Nexus Gateway*. Market and registry discovery surfaced direct naming collisions with at least three existing open-source AI/LLM gateway projects (`AlphaBitCore/Nexus Gateway`, `NEXUS AI Gateway` at `nexusai.run`, and `Nexus-Router/nexus` by Grafbase in Rust), as well as Sonatype Nexus in enterprise DevOps.

Simultaneously, generic multi-provider LLM proxying is now crowded:
- **LiteLLM** (Python) dominates raw provider breadth (140+ providers) and virtual-key spend controls.
- **Bifrost** (Go) optimizes for raw sub-millisecond binary proxy throughput.
- **Portkey** (TypeScript) covers fallback chains, guardrails, and observability with a commercial control plane.
- **RouteLLM** (LMSYS) focuses on ML routing classifiers as a library rather than a full governance gateway.
- **Agent Router / Envoy AI Gateway** serves Kubernetes/CNCF service-mesh platform teams.

## Decision

1. **Adopt `ArbiterGate` (`@arbitergate/*`)** as an independent, conflict-free open-source product name.
   - Chosen over *GateLoom* so external adopters immediately perceive ArbiterGate as a standalone infrastructure component rather than a sub-plugin of EvalLoom, while preserving clear ecosystem synergy.
   - *Arbiter* accurately expresses the product's core identity: an impartial, deterministic inference arbiter that enforces policies and explains every routing decision.
2. **Focus differentiation on three gaps left open by commodity proxies:**
   - **Explainable Policy-Driven Routing:** Structured, deterministic `RoutingDecisionTrace` on every request and dry-run simulation.
   - **Closed-Loop Evaluation-Driven Routing:** Routing backed by versioned empirical task-category quality/cost/latency evidence (`EvaluationProfile`, optionally synced from EvalLoom).
   - **Local-First Hybrid Governance & Safe Model Escalation:** Strict fail-closed privacy constraints combined with verifiable deterministic model cascading.

## Consequences

- Clean namespace on GitHub (`andrewsilva/ArbiterGate`) and npm (`@arbitergate/*`).
- Product scope stays disciplined: we will not chase "150 provider wrappers" or raw Go/C++ micro-benchmark wars; instead we benchmark `< 3 ms` P99 gateway overhead alongside provable cost savings, policy compliance, and zero-regression quality.
