# ArbiterGate Benchmarks

Reproducible, versioned, and honest benchmark suites implementing [docs/architecture/benchmarks.md](../docs/architecture/benchmarks.md).

## Running Locally

```bash
pnpm build
pnpm bench:a   # Benchmark A — Gateway Overhead (Data Plane, buffered & SSE)
pnpm bench:b   # Benchmark B — Cost vs Quality (Closed-Loop EvalLoom + Safe Escalation)
pnpm bench:c   # Benchmark C — Resilience & Fault Injection (T-01, T-06, T-08)
pnpm bench:d   # Benchmark D — Hybrid Local vs Cloud Inference (Amortized Local Cost & Privacy)
pnpm bench:e   # Benchmark E — Routing Intelligence, Classification Overhead & Cache False-Hit Rate
```

Measured reports are written to `benchmarks/reports/`.
