# Benchmark E — Routing Intelligence, Classification Overhead & Cache False-Hit Rate

- **Generated:** 2026-12-08T23:21:45.691Z
- **Host:** Node v22.23.1 · win32 10.0.26200 (x64) · AMD Ryzen 5 7600 6-Core Processor              

## 1. DeterministicTaskClassifier — In-Distribution vs Unseen Multilingual Holdout (EN / PT-BR / ES)

| Evaluation Split | Samples | Accuracy | Macro-F1 | Latency P50 | Latency P99 | Cost |
|---|---:|---:|---:|---:|---:|---:|
| In-Distribution Explicit (`stratified-80-explicit-v1.0.0`) | 80 | 97.5% | 97.5% | 0.008 ms | 0.035 ms | $0.00 |
| **Unseen Multilingual Holdout (`multilingual-holdout-80-v1.0.0`)** | **80** | **41.3%** | **42.3%** | 0.009 ms | 0.546 ms | $0.00 |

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

### Applied Research Baseline (Future Specialized Classifiers via `TaskClassifierPort`)

| Classifier Architecture | Unseen Multilingual Macro-F1 | Latency P50 | Status |
|---|---:|---:|---|
| Deterministic lexical + structural (current) | 42.3% | 0.009 ms | Measured |
| Embeddings + linear classifier | TBD | TBD | Planned research |
| Specialized ONNX classifier (MicroMind track) | TBD | TBD | Planned research |
| Small Language Model (local) | TBD | TBD | Planned research |
| Hybrid (deterministic fast-path + ONNX fallback) | TBD | TBD | Planned research |

## 2. Experimental Project-Scoped Response Cache (TPR, FDR & FPR)

- **TPR (True Positive Hit Rate):** `TP / N_pos` — valid duplicates/paraphrases served from cache.
- **FDR (False Discovery Rate among returned hits):** `FP / (TP + FP)` — fraction of served cache hits that were incorrect.
- **FPR (False Positive Rate on negatives):** `FP / N_neg` — fraction of `30` adversarial near-miss negatives wrongly accepted as hits.

| Mode | Threshold | TPR (`TP / N_pos`) | False Positives (`FP / N_neg`) | FDR (`FP / (TP+FP)`) | FPR (`FP / N_neg`) |
|---|---:|---:|---:|---:|---:|
| `exact` | 1.00 | 50.0% (5/10) | 0/30 | 0.0% | 0.0% (95% UCB ≤ 10.0%) |
| `semantic` | 0.92 | 100.0% (10/10) | 0/30 | 0.0% | 0.0% (95% UCB ≤ 10.0%) |
| `semantic` | 0.70 | 100.0% (10/10) | 14/30 | 58.3% | 46.7% |

## Honest Limitations

- The in-distribution split uses explicit task verbs and therefore represents an upper bound; the unseen multilingual holdout split (EN / PT-BR / ES natural implicit prompts) measures realistic out-of-distribution generalization.
- DeterministicTaskClassifier intentionally runs at < 0.1 ms and $0 cost using structural signals + lightweight lexical patterns; implicit phrasing without explicit keywords falls back to "general" unless callers pass trusted `x-arbiter-task` headers or plug in a specialized classifier via `TaskClassifierPort` (e.g., future MicroMind ONNX/embedding track).
- Cache safety metrics report BOTH False Discovery Rate (FDR = FP / (TP + FP), share of returned hits that were wrong) AND False Positive Rate (FPR = FP / N_neg, share of adversarial negatives wrongly accepted). Zero observed false positives on N=30 negatives is NOT a formal safety guarantee (rule-of-three 95% upper confidence bound on FPR is <= 10.0%).
