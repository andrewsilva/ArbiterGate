# Benchmark B — Cost vs Quality (Live Models)

> **Execution Mode:** `LIVE_MODELS (real provider HTTP calls with deterministic oracles)`

- **Generated:** 2026-12-08T23:24:45.730Z
- **Dataset:** `live-verifiable-12-v1.0.0` (12 stratified prompts across classification, JSON-schema extraction, coding, reasoning)
- **Environment:** Node v22.23.1 · win32 10.0.26200 (x64) · AMD Ryzen 5 7600 6-Core Processor              

## Strategy Comparison

| Strategy | Pass Rate | Total Cost (USD) | Cost Savings vs Premium | P95 Latency (ms) | Escalation Rate | Misrouting Regret |
|---|---:|---:|---:|---:|---:|---:|
| `always-premium` | 66.7% (8/12) | $0.02113 | 0.0% | 6259 ms | 0.0% | 0.0% |
| `always-economy` | 75.0% (9/12) | $0.00153 | 92.8% | 1635 ms | 0.0% | 8.3% |
| `rule-based` | 75.0% (9/12) | $0.01869 | 11.6% | 6259 ms | 0.0% | 0.0% |
| `evaluation-driven+escalation` | 66.7% (8/12) | $0.01811 | 14.3% | 6259 ms | 16.7% | 8.3% |

## Methodology & Honest Limitations

- Executed live against real models [anthropic/claude-sonnet-4-6, anthropic/claude-haiku-5-5, deepseek/deepseek-chat] using deterministic verifiable oracles (exact label, JSON Schema parse, code invariants, math answers).
- Skipped unavailable providers on this host: ollama/qwen2.5:7b (not reachable at http://127.0.0.1:11434).
- Sample size (12 prompts) is intentionally compact to keep live API spend minimal; expand with your domain EvalLoom dataset for statistical significance.

## Running Against Real Models (`--live`)

```bash
# Requires ANTHROPIC_API_KEY, DEEPSEEK_API_KEY (or OPENAI_API_KEY), and local Ollama qwen2.5:7b in .env
pnpm bench:b -- --live
```
