# EvalLoom Closed-Loop Routing Example (ADR-0006)

Demonstrates the optional fail-open closed loop between **ArbiterGate** and **EvalLoom**:

1. Loads a versioned `EvaluationProfile` ([evaluation-profile.example.json](evaluation-profile.example.json)) via `EvalLoomProfileLoader` (works 100% standalone without a live EvalLoom server).
2. Routes `classification` requests using `strategy: evaluation_driven` (`minPassRate: 0.92`, `optimizeFor: cost`), eliminating under-performing models (`EVAL_PASS_RATE_BELOW_THRESHOLD`) and selecting the cheapest model that meets quality gates.
3. Emits redacted `gen_ai.*` + `arbitergate.routing.*` spans through `EvalLoomTelemetrySink` — proving fail-open resilience even when EvalLoom is offline.

## Run

```bash
pnpm exec tsx examples/evalloom-closed-loop/index.ts
```
