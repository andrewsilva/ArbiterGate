# ArbiterGate — Benchmark & Experiment Plan

All benchmarks in ArbiterGate must be **reproducible, versioned, and honest**: every published result must include hardware, OS, Node.js version, model identifiers, dataset version, sample size, and explicit limitations. No synthetic or cherry-picked numbers are ever presented as real measurements.

---

## Benchmark A — Gateway Overhead (Data Plane)

- **Goal:** Quantify exact latency and memory overhead introduced by ArbiterGate compared to direct upstream calls.
- **Tooling:** `autocannon` (Node-native) or `k6` against a deterministic local mock upstream (eliminating internet variance) for both buffered (`stream: false`) and SSE (`stream: true`) requests.
- **Matrix:** Concurrency `1`, `10`, `50`, `200` with policy evaluation + decision trace enabled.
- **Metrics:** Gateway overhead `P50 / P95 / P99` (ms), TTFT delta (ms), requests/sec, RSS/heap delta (MB), CPU%.
- **Target Engineering Budget:** `< 3 ms` P99 gateway overhead on local Node.js 22 (confirming TypeScript/Fastify overhead is < 0.3% of typical 1,000 ms LLM inference latency).

## Benchmark B — Cost vs Quality (Closed-Loop with EvalLoom)

- **Goal:** Prove empirically that **Evaluation-Driven & Policy-Driven Routing** cuts inference cost dramatically without regressing quality compared to single-model baselines.
- **Strategies Compared:**
  1. `always-premium` (e.g. `claude-sonnet-5-5`)
  2. `always-economy` (e.g. `deepseek-chat`)
  3. `always-local` (e.g. local Ollama `qwen2.5:7b`)
  4. `rule-based` (task-category policies)
  5. `evaluation-driven` (using real EvalLoom `EvaluationProfile` + Safe Model Escalation)
- **Metrics:** Task pass rate (evaluated via EvalLoom deterministic + `llm_judge`), total USD cost, P95 latency, escalation rate, and misrouting regret rate.

## Benchmark C — Resilience & Fault Injection

- **Goal:** Prove predictable recovery under real provider failure modes without retry storms or policy violations.
- **Injected Faults:** HTTP `429`, HTTP `500`, connection reset, upstream timeout, mid-stream SSE drop, malformed JSON, and privacy-restricted local outage.
- **Metrics:** Effective success rate, circuit breaker trip/recovery time, retry amplification factor (`total upstream attempts / total client requests`), policy violation count (must equal **`0`**).

## Benchmark D — Hybrid Local vs Cloud Inference

- **Goal:** Measure real trade-offs between local Ollama/vLLM inference and cloud APIs across task categories (classification, extraction, coding, reasoning) without pretending local inference is "free".
- **Recorded Metadata:** Exact model tag & quantization (e.g. `Q4_K_M`), CPU/GPU hardware, VRAM usage, tokens/sec, TTFT, quality score, and amortized infrastructure/energy cost notes alongside cloud API pricing.

## Benchmark E — Routing Intelligence & Classification Overhead (Phase 5)

- **Goal:** Compare deterministic rule-based classification vs lightweight local classifier vs LLM classification on stratified dev/calibration/test splits.
- **Metrics:** Per-category precision/recall/F1, classification latency & cost overhead, routing regret, and net cost savings after accounting for classifier overhead.
