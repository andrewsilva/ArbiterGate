# Benchmark E — Routing Intelligence, Classification Overhead & Cache False-Hit Rate

- **Generated:** 2026-12-08T21:38:04.743Z
- **Classifier Dataset:** `stratified-80-v1.0.0` (80 labeled prompts across 8 categories)
- **Host:** Node v22.23.1 · win32 10.0.26200 (x64) · AMD Ryzen 5 7600 6-Core Processor              

## 1. DeterministicTaskClassifier Quality & Latency Overhead

- **Overall Accuracy:** 97.5% · **Macro-F1:** 97.5%
- **Classification Latency:** P50 `0.011 ms` · P95 `0.029 ms` · P99 `0.245 ms` · **Cost:** `$0.00`

| Category | Precision | Recall | F1 | Support |
|---|---:|---:|---:|---:|
| `classification` | 100.0% | 100.0% | 100.0% | 10 |
| `extraction` | 100.0% | 100.0% | 100.0% | 10 |
| `summarization` | 100.0% | 100.0% | 100.0% | 10 |
| `coding` | 100.0% | 100.0% | 100.0% | 10 |
| `reasoning` | 100.0% | 100.0% | 100.0% | 10 |
| `tool_calling` | 100.0% | 80.0% | 88.9% | 10 |
| `creative` | 100.0% | 100.0% | 100.0% | 10 |
| `general` | 83.3% | 100.0% | 90.9% | 10 |

## 2. Experimental Project-Scoped Response Cache (Hit Rate vs False-Hit Rate)

| Mode | Threshold | True Hit Rate (10 valid) | False Hits (10 adversarial near-misses) | False-Hit Rate |
|---|---:|---:|---:|---:|
| `exact` | 1.00 | 50.0% (5/10) | 0/10 | 0.0% |
| `semantic` | 0.92 | 100.0% (10/10) | 0/10 | 0.0% |
| `semantic` | 0.70 | 100.0% (10/10) | 7/10 | 41.2% |

## Honest Limitations

- DeterministicTaskClassifier uses zero-cost structural + weighted lexical heuristics (< 0.1 ms, $0 cost); ambiguous domain-specific phrasing without keywords falls back to "general" unless explicit x-arbiter-task is supplied.
- Semantic cache evaluation intentionally includes a looser threshold (0.70) alongside the default strict threshold (0.92) to demonstrate false-hit risk honestly on adversarial near-miss queries.
