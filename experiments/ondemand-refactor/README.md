# Ondemand refactor benchmark

Pinned-base benchmark for local coding models on `ondemand-plugin`'s types and matcher comparer boundary.

## What it fixes from the metis-tier sweep

- One pinned base SHA per task, verified before every run.
- Build, vet, lint, race tests, coverage, metrics-check, and target-package metric deltas run against a clean detached snapshot of the committed candidate HEAD. A dirty candidate worktree is recorded as dirty and does not skip tests.
- `metrics-check` uses the pinned base `metrics/baseline.json`, so editing the baseline cannot hide a regression. Baseline edits are recorded separately.
- Coverage uses the measured pinned-base coverage and the repository's 2.0-point loss threshold.
- Timed-out or incomplete runs are marked incomplete and capped in composite scoring; they cannot outrank a complete run.
- Candidate runs allow only local `llama-cpp/` models. Session telemetry fails the run if a paid or non-candidate model appears, or if API cost is nonzero.
- Verification uses only `openrouter/deepseek/deepseek-v4.1-flash-1214`, with no frontier judge or advisor.

## Run

```bash
cd experiments/ondemand-refactor/bench
python3 run_refactor_suite.py \
  --candidates qwen4,inkling,muse,flint \
  --tasks types-matcher-simplification \
  --max-time 1200
```

Candidate keys and local presets are defined in `run_refactor_suite.py` (`qwen4`, `inkling`, `muse`, `flint`, `tess`). The workflow snapshot is `workflows/lean-loop/`.

## Scoring

Hard gates: pinned base, one or more commits, clean tree, production Go change, build, vet, lint, race tests, coverage within 2.0 points, `metrics-check` against the base baseline, target packages not growing in prod LOC or cognitive complexity, core boundary reduction, and local-model-only telemetry.

Complete runs score `judge_total / 12 * 60 + 20 gate points + up to 20 time points`. Incomplete runs are capped at 25. The DeepSeek judge scores the diff on behavioral fidelity, boundary ownership, abstraction restraint, API ergonomics, test quality, and minimalism hygiene, plus two adversarial design-by-subtraction questions.

Each run writes `runs/<candidate>/<task>/result.json`, `candidate.diff`, `stdout.log`, and session transcripts. `runs/summary-latest.json` holds the latest batch summary.
