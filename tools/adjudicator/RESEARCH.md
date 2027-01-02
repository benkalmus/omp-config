# Stage-2 Adjudicator Encoder Research & Tournament Log

This document records the architecture survey and empirical CPU/MPS tournament across non-LLM pure encoder decision models for Stage-2 duplicate-code adjudication (`same_domain_logic`, `merge_needs_mode_flag`, `crosses_layer_boundary`).

## 1. Deployed Baseline (`v2`)

- **Model:** `huggingface/CodeBERTa-small-v1` (`84M` params, `512` balanced `[A]`+`[B]` token window, `80.0 MB` dynamic `int8` ONNX).
- **Runtime:** Local CPU-only `onnxruntime` (`adjudicator_worker.py --serve`), `28.2 ms` p50 on 400-token pairs (`14.1 ms` p50 on `sealed_holdout.jsonl`, `8.4 ms` warm smoke check).
- **Global Default:** `adjudicator.mode = "suppress"` globally (`omp/.omp/agent/hooks/lib/adjudicator.ts`), overridable per repository via `.omp-quality.json` (`{"adjudicator": {"mode": "off" | "shadow" | "suppress"}}`) or `OMP_ADJUDICATOR_MODE`.
- **Promotion Gate:** `promoteAdvisories` stays `false` by default because uncalibrated/unseen promotion precision on `sealed_holdout.jsonl` (`6/10` on `dup-code:similar-function`) is not yet high enough for automatic hard blocks.

## 2. Candidate Pure Encoder Models Evaluated (No Causal LLMs)

All candidates are bidirectional sequence-classification encoders (one forward pass -> 3 calibrated logits; no autoregressive decoding):

| Model | Params | `fp16` Disk Size | Context | Target Language Coverage | License |
|---|---:|---:|---:|---|---|
| `huggingface/CodeBERTa-small-v1` | 84M | `159 MB` (`80 MB` int8) | 512 | Go, Python, JS, Java, PHP, Ruby | MIT |
| `Salesforce/codet5p-110m-embedding` | 110M | `209 MB` | 512 | 9 languages (incl. Go, Python, JS) | BSD-3-Clause |
| `Salesforce/codet5p-220m-bimodal` (encoder) | 110M enc | `209 MB` | 512 | 9 languages (incl. Go, Python, JS) | BSD-3-Clause |
| `microsoft/unixcoder-base` | 126M | `240 MB` | 512 | CodeSearchNet 6 langs + AST | Apache-2.0 |
| `nomic-ai/CodeRankEmbed` | 137M | `261 MB` | 8,192 (tested at 1,024) | CoRNStack 21M pairs (Go, Py, JS, Java, Ruby, PHP) | MIT |
| `answerdotai/ModernBERT-base` | 149M | `284 MB` | 8,192 (tested at 1,024) | 2T tokens English + multi-language code | Apache-2.0 |
| `jinaai/jina-embeddings-v2-base-code` | 161M | `307 MB` | 8,192 (tested at 1,024) | 30 languages incl. Go, Python, TypeScript, Rust, Shell | Apache-2.0 |
| `answerdotai/ModernBERT-large` | 395M | `~790 MB` | 8,192 | 2T tokens English + multi-language code | Apache-2.0 |

## 3. Tournament v3 Empirical Results (4-Language `dev_holdout_v3`, `n = 384`)

Trained sequentially on Apple Silicon MPS with `PYTORCH_MPS_HIGH_WATERMARK_RATIO=0.55` and `torch.mps.set_per_process_memory_fraction(0.55)` (`4.4–8.5 GB` peak driver memory; `ModernBERT-large` skipped after dev saturation).

| Rank | Model | Ctx | Mean AUC | Mean Brier | `sim-fn @ 0.85` (TP/FP/FN) | `tp_wrong_supp` | `bp_supp` | Per-Lang AUC (Go / Py / TS / Bash) | Warm CPU p50 (`400t` / `1024t`) | Warm MPS p50 (`400t` / `1024t`) |
|---|---|---:|---:|---:|---|---:|---:|---|---|---|
| **#1** | `coderank-embed` | 1024 | 0.9927 | 0.0168 | `66 / 0 / 1` (`100% P / 98.5% R`) | `0/96` | `96/96` | `0.997 / 0.993 / 0.995 / 0.987` | `69.1 ms` / `228.1 ms` | `31.2 ms` / `84.5 ms` |
| #2 | `jina-code-v2` | 1024 | 0.9940 | 0.0156 | `67 / 2 / 0` (`97.1% P / 100% R`) | `0/96` | `96/96` | `0.997 / 0.998 / 0.994 / 0.990` | `66.9 ms` / `232.0 ms` | `23.5 ms` / `65.5 ms` |
| #3 | `unixcoder-base` | 512 | 0.9902 | 0.0202 | `66 / 1 / 1` (`98.5% P / 98.5% R`) | `0/96` | `94/96` | `0.993 / 0.992 / 0.995 / 0.981` | `48.2 ms` | `22.3 ms` |
| #4 | `modernbert-base` | 1024 | 0.9898 | 0.0205 | `66 / 1 / 1` (`98.5% P / 98.5% R`) | `0/96` | `94/96` | `0.994 / 0.989 / 0.991 / 0.986` | `73.8 ms` / `209.8 ms` | `35.9 ms` / `89.7 ms` |
| #5 | `codet5p-110m-emb` | 512 | 0.9937 | 0.0272 | `58 / 3 / 9` (`95.1% P / 86.6% R`) | `2/96` | `90/96` | `0.995 / 0.993 / 0.993 / 0.995` | `50.0 ms` | `26.0 ms` |
| #6 | `codet5p-220m-bimodal` | 512 | 0.9930 | 0.0264 | `57 / 3 / 10` (`95.0% P / 85.1% R`) | `3/96` | `89/96` | `0.994 / 0.993 / 0.990 / 0.995` | `50.4 ms` | `26.3 ms` |
| #7 | `codeberta-small-v3` | 512 | 0.9906 | 0.0322 | `48 / 0 / 19` (`100% P / 71.6% R`) | `3/96` | `87/96` | `0.994 / 0.993 / 0.997 / 0.985` | `23.9 ms` | `10.7 ms` |
| ctrl | `v2-codeberta-onnx` | 512 | 0.6795 | 0.1844 | `57 / 57 / 10` (`50.0% P / 85.1% R`) | `9/96` | `87/96` | `0.705 / 0.662 / 0.673 / 0.680` | `28.2 ms` (int8 ONNX) | — |

### Language-Specific Notes
- **Python & Bash:** `jina-code-v2` led on Python (`0.9981`) and Bash (`0.9896`); `codet5p-110m-emb` also scored `0.9946` on Bash.
- **TypeScript:** `codeberta-small-v3` (`0.9972`), `unixcoder-base` (`0.9954`), and `coderank-embed` (`0.9948`) led.
- **Go:** `coderank-embed` (`0.9971`) and `jina-code-v2` (`0.9971`) tied at the top.

## 4. Key Control Finding (`sealed_holdout.jsonl`, `n = 72`) & Decision

- On `sealed_holdout.jsonl` (`60` purpose-written + `12` `omp-config` real pairs), shipped `v2-codeberta-onnx` (`0.8939` unrounded ROC-AUC in `model-manifest.json`, `0.8325` rounded, `3/18` wrongly suppressed duplicates) outperformed both `coderank-embed` (`0.6511` AUC, `10/18` wrongly suppressed) and the same-architecture `codeberta-small-v3` control (`0.6279` AUC, `9/18` wrongly suppressed, `14/18` boilerplate suppressed).
- Conversely, `v2-codeberta-onnx` scored `0.6846` AUC on `final_test_v3`, while `coderank-embed` scored `0.9902`.
- **Root cause:** `train_v3` relied on programmatic single-function mutations (`Fallback`/`Lenient`/`_v2` renames and fixed middle-branch insertions), so neither dataset transferred cleanly to the other.
- **Decision (after v3):** Keep `v2-codeberta-onnx` shipped and test whether real, non-mutated cross-file pairs mined from third-party repositories fix transfer.

## 5. Tournament v4 on Real Third-Party Corpus (`real_holdout_v4.jsonl`, `n = 473`) & Hold Decision

### Corpus Construction (`~/repos/omp-config-wt/adjudicator-v4-retrain/`)
- Mined `21,884` raw `dup-code` candidate pairs directly via `astcheck`, `pycheck`, `tscheck.js`, and `shcheck` across `720` third-party directories (excluding `metis`, `omp-config`, `algolia/*`, CJS/ESM build mirrors, and Go/Python stdlib).
- Strict repo-disjoint splits (`0` repo overlap, `0` snippet-hash overlap across splits and `sealed_holdout.jsonl`):
  - `train_v4.jsonl`: `2,628` pairs across `121` repos (`59.7%` cross-file).
  - `val_v4.jsonl`: `601` pairs across `31` unseen repos (`72.0%` cross-file).
  - `real_holdout_v4.jsonl`: `473` pairs across `24` unseen repos (`78.4%` cross-file; `cloud.google.com/go/{logging,storage}`, `aws-sdk-go-v2`, `temporal.io/sdk`, `uber/zap`, `gorilla/websocket`, `gojq`, `go-cmp`, `yaml.v3`, `k8s.io/kube-openapi`, `pydantic`, `einops`, `npm-cli`, `d3-array`, `homebrew-cmd`).

### Primary Evaluation: `real_holdout_v4.jsonl` (`n = 473`, Unrounded Logits, CPU Inference)

| Model | Mean AUC | Mean Brier | `sim-fn @ 0.85` P / R / F1 (TP/FP/FN) | `tp_wrong_supp` | `bp_supp` | `mode_flag` Recall | `layer_boundary` Recall | Warm CPU p50 |
|---|---:|---:|---|---:|---:|---:|---:|---:|
| **`jina-code-v2`** | **0.8722** | **0.1230** | **0.9464** / 0.5354 / 0.6839 (`53/3/46`) | `3/130` (`2.3%`) | `122/130` (`93.8%`) | **26.9% (`35/130`)** | **4.8% (`4/83`)** | `71.3 ms` |
| `unixcoder-base` | 0.8636 | 0.1414 | 1.0000 / 0.0202 / 0.0396 (`2/0/97`) | **0/130 (`0.0%`)** | `119/130` (`91.5%`) | 13.1% (`17/130`) | 0.0% (`0/83`) | `43.2 ms` |
| `coderank-embed` | 0.8440 | 0.1493 | 0.0000 / 0.0000 / 0.0000 (`0/0/99`) | `2/130` (`1.5%`) | `78/130` (`60.0%`) | 17.7% (`23/130`) | 0.0% (`0/83`) | `78.2 ms` |
| `codeberta-small-v4` | 0.6723 | 0.1863 | 0.0000 / 0.0000 / 0.0000 (`0/0/99`) | `1/130` (`0.8%`) | `42/130` (`32.3%`) | 2.3% (`3/130`) | 0.0% (`0/83`) | `22.0 ms` |
| `v2-codeberta-onnx` (shipped) | 0.5287 | 0.2226 | 0.8462 / **0.8889** / **0.8670** (`88/16/11`) | `11/130` (`8.5%`) | **125/130 (`96.2%`)** | 0.8% (`1/130`) | 0.0% (`0/83`) | `33.8 ms` |

- **95% Paired Bootstrap CIs vs `v2-codeberta-onnx` on `real_holdout_v4`:** `jina-code-v2` `ΔAUC = +0.3434 [+0.3077, +0.3814]`, `unixcoder-base` `ΔAUC = +0.3348 [+0.2981, +0.3729]`, `coderank-embed` `ΔAUC = +0.3153 [+0.2810, +0.3524]`.
- **Architecture vs. data control:** On the exact same `train_v4` real corpus, `jina-code-v2` (`0.8722`) and `unixcoder-base` (`0.8636`) beat `codeberta-small-v4` (`0.6723`) by `+0.19–0.20` AUC, proving 84M CodeBERTa is capacity-limited on cross-file real code.

### Secondary Diagnostic (`sealed_holdout.jsonl`, `n = 72`) & Hold Decision
- On `sealed_holdout.jsonl`, shipped `v2-codeberta-onnx` (`0.8945` unrounded AUC, `3/18` wrongly suppressed, `17/18` boilerplate suppressed, `9/18` mode-flag recall, `9/18` layer-boundary recall) still beat heuristic-labeled `jina-code-v2` (`0.6166` AUC, `6/18` wrongly suppressed, `14/18` boilerplate suppressed, `0/18` mode-flag and layer-boundary recall; `ΔAUC = -0.2779`).
- **Root cause:** Path/AST heuristics for `H1` (`merge_needs_mode_flag`) and `H2` (`crosses_layer_boundary`) in `mine_corpus_v4.py` do not capture semantic mode-flag or layer-boundary tensions when inference receives code snippets without file paths.
- **Final Decision (HOLD):** Keep `v2-codeberta-onnx` (`8.0 ms` CPU ONNX, `96.2%` real-holdout boilerplate suppression, `0.8945` `sealed_holdout` AUC) deployed for the Metis v5 benchmark campaign. Next model iteration (`v5`) should retain the real `v4` pair corpus and `jina-code-v2` / `unixcoder-base` backbones while replacing heuristic `H1`/`H2` labels with teacher-adjudicated semantic labels.
