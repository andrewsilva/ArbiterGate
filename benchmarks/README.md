# ArbiterGate Benchmarks

Reproducible, versioned, and honest benchmark suites implementing [docs/architecture/benchmarks.md](../docs/architecture/benchmarks.md).

## Running Locally

```bash
pnpm build
pnpm bench:a   # Benchmark A — Gateway Overhead (Data Plane, buffered & SSE)
pnpm bench:c   # Benchmark C — Resilience & Fault Injection (T-01, T-06, T-08)
```

Measured reports are written to `benchmarks/reports/`.
