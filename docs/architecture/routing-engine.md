# ArbiterGate — Routing & Policy Engine Specification

## 1. Deterministic 9-Stage Decision Pipeline

Every inference request passes through a strictly ordered, deterministic pipeline inside `@arbitergate/core`. **No LLM is ever called to generate routing explanations.**

```text
1. Validate & Normalize Request   (Zod 4 schema -> InferenceRequest + extracted signals)
2. Resolve Applicable Policies    (project + env + sensitivity + task + explicit overrides)
3. Enforce Hard Constraints       (fail-closed: privacy/locality, approved models, max cost/latency)
4. Capability Filtering           (context window, streaming, tool_calling, structured_output)
5. Operational Health Filtering   (exclude circuit-OPEN and disabled models)
6. Candidate Scoring              (strategy: explicit | priority | lowest-cost | lowest-latency | local-first | eval-driven)
7. Select Primary + Fallback List (ordered list of policy-compliant candidates only)
8. Emit RoutingDecisionTrace      (structured, deterministic audit artifact)
9. Execute & Guard                (timeout, cancellation, policy-safe fallback, optional safe escalation)
```

### Critical Invariants
1. **Fail-Closed Policy Enforcement:** If zero models survive Steps 3–5, ArbiterGate returns an explicit `422 Unprocessable Entity` (or `503 Service Unavailable` when all compliant models have open circuit breakers) with structured reason codes — **never silently relaxing a mandatory policy to fulfill a request.**
2. **Policy-Safe Fallback:** Fallback candidates are drawn *only* from models that already passed Steps 3–5. A restricted local-only request can **never** fall back to a cloud provider.
3. **Streaming Safety:** Once the first SSE chunk has been flushed to the client, **neither fallback nor model escalation is permitted**. Mid-stream errors emit a normalized terminal SSE error event and close cleanly.

---

## 2. Declarative Policy Engine

Policies are validated with Zod at load time and divided into three strict precedence tiers:

1. **`hard_constraint` (Highest Precedence — Intersected):** All matching hard constraints must be satisfied simultaneously. Conflicting hard constraints (e.g., `execution: local` AND `allowedProviders: [anthropic]`) are flagged at validation time and fail closed at runtime.
2. **`soft_preference` (Ordered by Priority):** Influences scoring strategy or preferred provider/model weighting among surviving candidates.
3. **`default_strategy` (Lowest Precedence):** Project-level fallback strategy (e.g., `lowest-cost` or `local-first`).

### Conceptual Policy Schema

```yaml
version: '1.0'
policies:
  - id: restricted-local-only
    tier: hard_constraint
    priority: 100
    when:
      sensitivity: restricted
    require:
      execution: local
      maxCostUsd: 0.01

  - id: prod-tool-calling
    tier: hard_constraint
    priority: 90
    when:
      environment: production
      requiresToolCalling: true
    require:
      capabilities:
        - tool_calling

  - id: triage-eval-driven
    tier: soft_preference
    priority: 50
    when:
      taskCategory: classification
    prefer:
      strategy: evaluation_driven
      minPassRate: 0.95
      optimizeFor: cost
```

**Prompt Injection Isolation:** Policy inputs (`projectId`, `environment`, `sensitivity` metadata) come strictly from authenticated API key context and trusted HTTP headers/metadata — **never** from user prompt text or model outputs.

---

## 3. Explainable `RoutingDecisionTrace` Contract

Every routed execution (and every `POST /v1/routing/simulate` dry-run call) produces a deterministic `RoutingDecisionTrace`:

```json
{
  "decisionId": "dec_01J...",
  "requestId": "req_01J...",
  "timestamp": "2026-12-08T18:00:00.000Z",
  "strategy": "evaluation_driven",
  "taskCategory": "classification",
  "sensitivity": "restricted",
  "selected": {
    "modelId": "ollama/qwen2.5:7b",
    "provider": "ollama",
    "execution": "local",
    "estimatedCostUsd": 0.00004,
    "score": 0.94
  },
  "fallbackOrder": ["ollama/llama3.2"],
  "appliedPolicies": [
    { "id": "restricted-local-only", "tier": "hard_constraint", "effect": "filtered_cloud_providers" },
    { "id": "triage-eval-driven", "tier": "soft_preference", "effect": "ranked_by_eval_profile_and_cost" }
  ],
  "eliminatedCandidates": [
    { "modelId": "anthropic/claude-sonnet-5-5", "reason": "POLICY_EXECUTION_LOCAL_REQUIRED", "policyId": "restricted-local-only" },
    { "modelId": "deepseek/deepseek-chat", "reason": "POLICY_EXECUTION_LOCAL_REQUIRED", "policyId": "restricted-local-only" }
  ],
  "evaluationProfileVersion": "evalloom-exp-175948",
  "decisionLatencyMs": 0.42
}
```

---

## 4. Safe Model Escalation (Phase 5)

Escalation allows a request to start on an economy or local model and upgrade to a stronger **policy-compliant** candidate only when **verifiable deterministic criteria** fail:

- Allowed triggers:
  - Invalid JSON or JSON Schema mismatch when `response_format` is specified
  - Malformed or schema-invalid tool call arguments
  - Deterministic contract check failure (empty output, truncation via `finish_reason: length`)
- Prohibited triggers:
  - Relying solely on self-reported LLM confidence scores
  - Escalating after streaming chunks have already been sent to the client
- Guardrails:
  - Global request deadline (`AbortSignal`) and max escalation hops (default: `1`)
  - Remaining request/project budget check before firing the escalated call
  - Escalation target must already satisfy all active `hard_constraint` policies

---

## 5. Closed-Loop `EvaluationProfile` Contract

To decouple live routing from any specific evaluation vendor while enabling native EvalLoom integration, the Router consumes a versioned `EvaluationProfile`:

```ts
export interface ModelTaskEvaluationMetric {
  modelId: string;
  taskCategory: TaskCategory;
  passRate: number;          // 0.0 .. 1.0
  avgScore: number;          // 0.0 .. 1.0
  p95LatencyMs: number;
  avgCostPer1kTokensUsd: number;
  sampleSize: number;
  measuredAt: string;        // ISO-8601
  source: string;            // e.g. "evalloom:experiment:175948"
}
```

In `evaluation_driven` strategy:
1. Filter surviving models that meet `minPassRate` (and minimum `sampleSize`, e.g. `>= 5`) for the request's `taskCategory`.
2. Rank qualifying models by the configured objective (`cost`, `latency`, or weighted `score / cost`).
3. If no evaluation data exists for the `taskCategory`, deterministically fall back to the policy's secondary strategy and record `fallbackReason: "NO_EVAL_PROFILE_FOR_TASK"` in `RoutingDecisionTrace`.
