# Benchmark D — Hybrid Local vs Cloud Inference (Live Probes + Hybrid Routing)

> **Execution Mode:** `LIVE_SPEED_PROBES_PLUS_ROUTING_SIMULATION`

- **Generated:** 2026-12-08T23:24:06.582Z
- **Workload:** `enterprise-hybrid-100-v1.0.0` (100 requests: 30% `restricted` + 70% `public` across classification, extraction, coding, reasoning)
- **Host:** Node v22.23.1 · win32 10.0.26200 (x64) · AMD Ryzen 5 7600 6-Core Processor               (31.2 GB RAM)

## Live Measured Streaming Speed (`--live`)

| Model | Measured TTFT | Total Latency | Output Tokens | Measured Speed |
|---|---:|---:|---:|---:|
| `deepseek/deepseek-chat` | 881 ms | 1684 ms | 96 | 119.6 tok/s |
| `anthropic/claude-haiku-5-5` | 659 ms | 1089 ms | 23 | 53.5 tok/s |
| `anthropic/claude-sonnet-4-6` | 438 ms | 2660 ms | 44 | 19.8 tok/s |

## Tier Reference Profiles (Including Amortized Local Infrastructure Cost)

| Model | Tier | Format / API | Tokens/sec | TTFT | VRAM | Amortized Cost (In/Out per 1M) |
|---|---|---|---:|---:|---:|---:|
| `ollama/qwen2.5:7b` | local | Q4_K_M (GGUF local) | 68 tok/s | 145 ms | 5.4 GB | $0.04 / $0.08 |
| `deepseek/deepseek-chat` | cloud-economy | Cloud API (DeepSeek) | 52 tok/s | 410 ms | N/A | $0.27 / $1.1 |
| `anthropic/claude-sonnet-4-6` | cloud-premium | Cloud API (Anthropic) | 64 tok/s | 560 ms | N/A | $3 / $15 |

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

- DRY-RUN SIMULATION DISCLOSURE: Unless run with `--live`, throughput/VRAM/TTFT and quality numbers are calibrated reference models rather than live hardware measurements. Run `pnpm bench:d -- --live` to measure real TTFT and tokens/sec on your own Ollama + cloud providers.
- Local inference is explicitly costed using amortized workstation GPU + electricity pricing ($0.04 input / $0.08 output per 1M tokens) rather than falsely assuming $0.00.
