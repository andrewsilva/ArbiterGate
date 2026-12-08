# Hybrid Routing Example (Local Ollama + Cloud Privacy Governance)

Demonstrates ArbiterGate's deterministic **9-stage Routing & Policy Engine** across cloud (`anthropic`, `deepseek`) and local (`ollama`) models:

1. Public/internal request with `strategy: lowest-cost` selects the cheapest qualifying model.
2. `sensitivity: restricted` request enforces the fail-closed `restricted-local-only` hard constraint — eliminating all cloud providers with `POLICY_EXECUTION_LOCAL_REQUIRED`.
3. Simulated local Ollama outage (`unavailableModels`) proves fail-closed `503` refusal with `0` cloud fallback calls.

## Run

```bash
pnpm exec tsx examples/hybrid-routing/index.ts
```
