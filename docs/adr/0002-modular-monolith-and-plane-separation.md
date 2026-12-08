# ADR-0002: Modular Monolith, Logical Data/Control Plane Separation & Minimal Package Topology

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

An inference gateway conceptually has two distinct operational workloads: a latency-sensitive **Data Plane** (inference proxying, policy/routing evaluation, streaming) and a governance-oriented **Control Plane** (projects, policies, model registry, budgets, health, simulator).

Splitting these into microservices or 10+ monorepo packages in v0.1.0 creates deployment friction, cross-package build churn, and operational overhead without delivering user value.

## Decision

1. Build ArbiterGate as a **Modular Monolith** in an Nx 24 + pnpm 10 monorepo with **logical separation** between Data Plane routes (`/v1/chat/completions`, `/v1/models`, `/v1/routing/simulate`) and Control Plane routes (`/v1/admin/*`).
2. Start with a **minimal 5-package workspace** (`contracts`, `core`, `providers`, `persistence`, `sdk`) plus `apps/gateway` and `integrations/evalloom`:
   - `@arbitergate/core` encapsulates `policies/`, `routing/`, `resilience/`, `metering/`, and `registry/` as cohesive internal domain modules with zero infrastructure dependencies.
   - Sub-packages (e.g. `@arbitergate/routing`) will only be extracted if an external standalone consumer requires independent publishing.
3. Enforce clean dependency direction statically via `@nx/enforce-module-boundaries` from Day 1.

## Consequences

- Single-process startup (`pnpm dev` or `docker compose up`) with sub-second test suites.
- Clean ports (`ProviderExecutionPort`, `StateStorePort`, `BudgetStorePort`, `TelemetrySinkPort`, `EvaluationProfilePort`) allow separating Data Plane and Control Plane into independent deployments later without rewriting domain logic.
