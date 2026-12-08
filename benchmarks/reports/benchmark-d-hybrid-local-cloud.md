# Benchmark D — Hybrid Local vs Cloud Inference

- **Generated:** 2026-12-08T21:38:03.445Z
- **Workload:** `enterprise-hybrid-100-v1.0.0` (100 requests: 30% `restricted` + 70% `public` across classification, extraction, coding, reasoning)
- **Host:** Node v22.23.1 · win32 10.0.26200 (x64) · AMD Ryzen 5 7600 6-Core Processor               (31.2 GB RAM)

## Tier Reference Profiles (Including Amortized Local Infrastructure Cost)

| Model | Tier | Format / API | Tokens/sec | TTFT | VRAM | Amortized Cost (In/Out per 1M) |
|---|---|---|---:|---:|---:|---:|
| `ollama/qwen2.5:7b` | local | Q4_K_M (GGUF local) | 68 tok/s | 145 ms | 5.4 GB | $0.04 / $0.08 |
| `deepseek/deepseek-chat` | cloud-economy | Cloud API (DeepSeek) | 52 tok/s | 410 ms | N/A | $0.27 / $1.1 |
| `anthropic/claude-sonnet-4-5` | cloud-premium | Cloud API (Anthropic) | 64 tok/s | 560 ms | N/A | $3 / $15 |

## Hybrid Policy-Driven Routing Outcome (100 Mixed Requests)

| Metric | Value |
|---|---:|
| Routed to Local Ollama | 45% |
| Routed to Cloud Economy (DeepSeek) | 35% |
| Routed to Cloud Premium (Claude) | 20% |
| Restricted Data Cloud Leaks | **0** (0% violations) |
| Hybrid Total Cost (Amortized Local + Cloud) | $0.18170 (61.9% cheaper than Cloud-Only Premium) |
| Hybrid Avg Quality vs Local-Only Avg Quality | 90.2% vs 79.3% |

## Honest Limitations

- Local inference is explicitly costed using amortized workstation GPU + electricity pricing ($0.04 input / $0.08 output per 1M tokens) rather than falsely assuming $0.00.
- Throughput/VRAM/TTFT profiles represent calibrated reference figures for Qwen 2.5 7B Q4_K_M on mid-tier 8–12GB consumer GPU alongside published cloud API tiers; real local measurements depend on your Ollama hardware.
