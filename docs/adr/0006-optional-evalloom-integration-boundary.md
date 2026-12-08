# ADR-0006: Optional Fail-Open Integration with EvalLoom & Closed-Loop `EvaluationProfile`

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

ArbiterGate is designed to operate completely standalone while also serving as the live inference layer alongside [EvalLoom](https://github.com/andrewsilva/EvalLoom). Tightly coupling ArbiterGate to EvalLoom's database or internal services would violate standalone usability and introduce an availability dependency on the evaluation platform.

## Decision

1. **Strict Port-Based Decoupling (`integrations/evalloom`):**
   - `@arbitergate/core` defines two infrastructure-agnostic ports: `TelemetrySinkPort` and `EvaluationProfilePort`.
   - `integrations/evalloom` implements both ports as an optional plugin wired only when `EVALLOOM_ENDPOINT` and `EVALLOOM_API_KEY` are configured.
2. **Outbound Telemetry (`TelemetrySinkPort`):**
   - Uses `@evalloom/sdk` (`captureMode: 'redacted'` by default), inheriting its fail-open bounded queue, edge PII/secret redaction, and `gen_ai.*` OpenTelemetry semantics.
   - Attaches `arbitergate.routing.*` attributes (decision ID, strategy, policy IDs, eliminated count, fallback attempts, gateway overhead ms) so EvalLoom can inspect routing behavior and promote traces into regression datasets.
   - EvalLoom downtime can never fail or slow down live inference.
3. **Inbound Closed-Loop Evidence (`EvaluationProfilePort`):**
   - Consumes a versioned `EvaluationProfile` mapping `(modelId, taskCategory)` -> `(passRate, avgScore, p95LatencyMs, avgCostPer1kTokensUsd, sampleSize, source)`.
   - Supports loading from a local versioned JSON file (standalone) or periodically polling EvalLoom's experiment API (`GET /v1/projects/:projectId/experiments`) into an in-memory cache with graceful stale-cache fallback.

## Consequences

- Zero required dependency on EvalLoom for standalone ArbiterGate users.
- Users running both platforms unlock a verifiable closed loop: **EvalLoom measures model quality per task -> ArbiterGate routes production traffic using those measurements -> ArbiterGate streams redacted execution traces back to EvalLoom for continuous regression gating.**
