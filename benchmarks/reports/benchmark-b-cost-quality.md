# Benchmark B — Cost vs Quality (Closed-Loop EvalLoom + Safe Model Escalation)

- **Generated:** 2026-12-08T21:38:19.196Z
- **Dataset:** `stratified-60-v1.0.0` (60 stratified prompts: 15 classification, 15 JSON-schema extraction, 15 coding, 15 reasoning)
- **Environment:** Node v22.23.1 · win32 10.0.26200 (x64) · AMD Ryzen 5 7600 6-Core Processor              

## Strategy Comparison

| Strategy | Pass Rate | Total Cost (USD) | Cost Savings vs Premium | P95 Latency (ms) | Escalation Rate | Misrouting Regret |
|---|---:|---:|---:|---:|---:|---:|
| `always-premium` | 91.7% (55/60) | $0.35640 | 0.0% | 1920 ms | 0.0% | 0.0% |
| `always-economy` | 95.0% (57/60) | $0.02746 | 92.3% | 1080 ms | 0.0% | 5.0% |
| `always-local` | 80.0% (48/60) | $0.00254 | 99.3% | 640 ms | 0.0% | 20.0% |
| `rule-based` | 81.7% (49/60) | $0.29395 | 17.5% | 1920 ms | 0.0% | 10.0% |
| `local-first+escalation` | 90.0% (54/60) | $0.02270 | 93.6% | 1590 ms | 10.0% | 10.0% |
| `evaluation-driven+escalation` | 91.7% (55/60) | $0.17710 | 50.3% | 1920 ms | 0.0% | 0.0% |

## Methodology & Honest Limitations

- Uses ArbiterGate real RoutingEngine, DeterministicTaskClassifier, EvaluationProfile, and executeWithSafeEscalation against deterministic seeded model outcome curves calibrated to published token pricing and amortized local GPU cost ($0.04/$0.08 per 1M tokens).
- Live production pass rates vary by prompt distribution and model version; plug in real EvalLoom experiment JSON via EVALUATION_PROFILE_FILE to reproduce on your own domain tasks.
