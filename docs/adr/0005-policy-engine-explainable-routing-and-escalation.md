# ADR-0005: Declarative Policy Engine, Explainable Routing & Safe Model Escalation

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

Organizations hesitate to adopt automatic LLM routers because they behave like opaque black boxes, risk leaking sensitive data to unauthorized cloud endpoints during fallbacks, or rely on fragile LLM self-confidence estimates to cascade models.

## Decision

1. **Three-Tier Declarative Policy Precedence:**
   - `hard_constraint` (intersected, fail-closed) > `soft_preference` (priority-ordered) > `default_strategy`.
   - Policy evaluation uses strictly trusted context (project, API key scopes, trusted headers) — never prompt content.
   - Fallback lists and escalation targets are computed strictly from models surviving `hard_constraint` filtering.
2. **Deterministic `RoutingDecisionTrace`:**
   - Every routing decision outputs a structured explanation artifact capturing `selected`, `fallbackOrder`, `appliedPolicies`, `eliminatedCandidates` (with exact reason codes + policy IDs), `evaluationProfileVersion`, and `decisionLatencyMs`.
   - Exposed via `POST /v1/routing/simulate` (dry-run without executing inference), optional response header/metadata, and structured audit logs/telemetry.
   - **Prohibition:** Never invoke an LLM to generate or summarize routing explanations.
3. **Verifiable Safe Model Escalation (Phase 5):**
   - Cascading from a smaller/local model to a stronger model is triggered only by deterministic validators (invalid JSON/schema, invalid tool call payload, length truncation) and only in buffered mode before sending output to the client.
   - Always bounded by max hops (default `1`), remaining request deadline, remaining project budget, and active `hard_constraint` policies.

## Consequences

- Every routing decision is reproducible in unit tests and auditable by security/compliance teams.
- Misconfigured or overly restrictive policies fail loudly with actionable diagnostics instead of silently leaking data.
