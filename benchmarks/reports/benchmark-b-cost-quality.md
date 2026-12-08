# Benchmark B — Cost vs Quality (Calibrated Dry-Run Simulation)

> **Execution Mode:** `CALIBRATED_SIMULATION (dry-run routing policy & escalation simulator — NOT live LLM inference)`

- **Generated:** 2026-12-08T23:07:15.615Z
- **Dataset:** `stratified-400-calibrated-v2.0.0` (400 stratified prompts across classification, JSON-schema extraction, coding, reasoning)
- **Environment:** Node v22.23.1 · win32 10.0.26200 (x64) · AMD Ryzen 5 7600 6-Core Processor              

## Strategy Comparison

| Strategy | Pass Rate | Total Cost (USD) | Cost Savings vs Premium | P95 Latency (ms) | Escalation Rate | Misrouting Regret |
|---|---:|---:|---:|---:|---:|---:|
| `always-premium` | 97.3% (389/400) | $2.37600 | 0.0% | 1920 ms | 0.0% | 0.0% |
| `always-economy` | 90.8% (363/400) | $0.18309 | 92.3% | 1080 ms | 0.0% | 6.5% |
| `always-local` | 76.0% (304/400) | $0.01692 | 99.3% | 640 ms | 0.0% | 21.3% |
| `rule-based` | 91.5% (366/400) | $1.95968 | 17.5% | 1920 ms | 0.0% | 5.8% |
| `local-first+escalation` | 80.5% (322/400) | $0.08412 | 96.5% | 640 ms | 5.0% | 16.8% |
| `evaluation-driven+escalation` | 95.3% (381/400) | $1.20755 | 49.2% | 1920 ms | 2.0% | 2.0% |

## Methodology & Honest Limitations

- DRY-RUN SIMULATION ONLY: Uses real ArbiterGate RoutingEngine, DeterministicTaskClassifier, EvaluationProfile, and executeWithSafeEscalation, but model outputs are simulated via stratified difficulty quantiles (N=400, 100 per category) calibrated to reference pass-rate curves and published token pricing.
- This dry-run validates routing & escalation mechanics without API spend; it MUST NOT be cited as empirical proof of real LLM quality. Run `pnpm bench:b -- --live` with real API keys and local Ollama to measure live models.

## Running Against Real Models (`--live`)

```bash
# Requires ANTHROPIC_API_KEY, DEEPSEEK_API_KEY (or OPENAI_API_KEY), and local Ollama qwen2.5:7b in .env
pnpm bench:b -- --live
```
