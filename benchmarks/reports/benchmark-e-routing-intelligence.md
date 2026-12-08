# Benchmark E — Routing Intelligence, Classification Overhead & Cache False-Hit Rate

- **Generated:** 2026-12-08T23:07:17.428Z
- **Host:** Node v22.23.1 · win32 10.0.26200 (x64) · AMD Ryzen 5 7600 6-Core Processor              

## 1. DeterministicTaskClassifier — In-Distribution vs Unseen Multilingual Holdout (EN / PT-BR / ES)

| Evaluation Split | Samples | Accuracy | Macro-F1 | Latency P50 | Latency P99 | Cost |
|---|---:|---:|---:|---:|---:|---:|
| In-Distribution Explicit (`stratified-80-explicit-v1.0.0`) | 80 | 97.5% | 97.5% | 0.007 ms | 0.029 ms | $0.00 |
| **Unseen Multilingual Holdout (`multilingual-holdout-80-v1.0.0`)** | **80** | **41.3%** | **42.3%** | 0.008 ms | 0.546 ms | $0.00 |

### Per-Category Breakdown on Unseen Multilingual Holdout (EN / PT-BR / ES)

| Category | Precision | Recall | F1 | Support |
|---|---:|---:|---:|---:|
| `classification` | 100.0% | 10.0% | 18.2% | 10 |
| `extraction` | 100.0% | 20.0% | 33.3% | 10 |
| `summarization` | 100.0% | 10.0% | 18.2% | 10 |
| `coding` | 80.0% | 40.0% | 53.3% | 10 |
| `reasoning` | 100.0% | 20.0% | 33.3% | 10 |
| `tool_calling` | 100.0% | 90.0% | 94.7% | 10 |
| `creative` | 100.0% | 40.0% | 57.1% | 10 |
| `general` | 17.9% | 100.0% | 30.3% | 10 |

## 2. Experimental Project-Scoped Response Cache (Hit Rate vs False-Hit Rate)

| Mode | Threshold | True Hit Rate (10 valid) | False Hits (10 adversarial near-misses) | False-Hit Rate |
|---|---:|---:|---:|---:|
| `exact` | 1.00 | 50.0% (5/10) | 0/10 | 0.0% |
| `semantic` | 0.92 | 100.0% (10/10) | 0/10 | 0.0% |
| `semantic` | 0.70 | 100.0% (10/10) | 7/10 | 41.2% |

## Honest Limitations

- The in-distribution split uses explicit task verbs and therefore represents an upper bound; the unseen multilingual holdout split (EN / PT-BR / ES natural implicit prompts) measures realistic out-of-distribution generalization.
- DeterministicTaskClassifier intentionally runs at < 0.1 ms and $0 cost using structural signals + lightweight lexical patterns; implicit phrasing without explicit keywords falls back to "general" unless callers pass trusted `x-arbiter-task` headers or plug in a local embedding/ONNX classifier via `TaskClassifierPort`.
- Semantic cache evaluation intentionally includes a looser threshold (0.70) alongside the strict default (0.92) to expose false-hit risk honestly on adversarial near-miss queries.
