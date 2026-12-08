# ArbiterGate Benchmarks

Reproducible, versioned, and honest benchmark suites implementing [docs/architecture/benchmarks.md](../docs/architecture/benchmarks.md).

## Running Locally

```bash
pnpm build
pnpm bench:a            # Benchmark A — Gateway Overhead (Live local HTTP, buffered & SSE)
pnpm bench:b            # Benchmark B — Cost vs Quality (Calibrated N=400 dry-run simulation)
pnpm bench:b -- --live  # Benchmark B — Real live models from .env with deterministic oracles
pnpm bench:c            # Benchmark C — Resilience & Fault Injection (Live local HTTP: T-01, T-06, T-08)
pnpm bench:d            # Benchmark D — Hybrid Local vs Cloud (Calibrated dry-run simulation)
pnpm bench:d -- --live  # Benchmark D — Real streaming TTFT & tok/s probes from .env
pnpm bench:e            # Benchmark E — Classifier (In-Dist + Unseen Multilingual Holdout) & Cache False-Hit Rate
```

Measured reports are written to `benchmarks/reports/`.
