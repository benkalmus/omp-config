# Ondemand Refactor Benchmark Results

**Date:** 2026-12-23  
**Target:** `ondemand-plugin` at pinned base `2ca5f56e9475c3f8401fe881638e1ea563969a87`  
**Task:** `types-matcher-simplification` (`tasks/types-matcher-simplification.md`)  
**Verifier:** `openrouter/deepseek/deepseek-v4.1-flash-1214` (high), no frontier models or advisors

## Harness fixes

- Pin one base SHA and verify it on every run.
- Run build, vet, lint, race tests, coverage, metrics-check, and target metric deltas against a clean detached snapshot of the committed candidate HEAD. Dirty worktrees are recorded, not used to skip tests.
- Run `metrics-check` against the pinned base `metrics/baseline.json`; baseline edits are reported but cannot hide regressions.
- Measure base coverage from the pinned base and enforce the repository's 2.0-point loss limit.
- Reject non-local or paid candidate-model usage from session telemetry; restrict judging to DeepSeek v4.1 1214.
- Mark timed-out or incomplete runs incomplete and cap their composite score below complete runs.
- Pass the judge prompt through a temp file (`@path`) so large diffs do not hit the command-line argument limit.

Unit tests: 10 passed (`python3 -m unittest -v test_run_refactor_suite.py`).

## Results

Local candidate runs used `lean-loop` workflow snapshot with advisor disabled and only the listed `llama-cpp` model. Wall time is model runtime in seconds. Composite is the harness score: complete runs get up to 60 judge points, 20 gate points, and up to 20 time points; incomplete runs are capped at 25.

| Candidate | Status | Wall (s) | Turns / tokens | DeepSeek /12 | Composite | Target package delta | Notes |
|---|---|---:|---:|---:|---:|---|---|
| `qwen4-35b-a3b-balanced` | incomplete | 941.0 | 57 / 6.24M | 8 | 20.0 | types: +13 LOC, +2 cog, +4 cyc; compare: -4 LOC, -5 cog; store: -17 LOC, -1 cog | Gate failed `simplification_pass`; regenerated `metrics/baseline.json` with ~4004 lines of churn; coverage 70.1% |
| `inkling2mini-strata` | complete | 1197.27 | 87 / 7.61M | 7 | 55.09 | types: 0; compare: -4 LOC, -5 cog; store: -17 LOC, -1 cog | Coverage 70.0%; removed exported `SongWeights`; left baseline untouched |
| `muse-glimmer-1.5-strata` | complete | 739.3 | 51 / 3.84M | 10 | 85.36 | types: 0; compare: -4 LOC, -5 cog; store: -17 LOC, -1 cog | Coverage 70.1%; changed `IdentityFacets`/`FilterFacets` empty results from `[]Facet{}` to nil, flagged as an observable nil/empty regression |
| Reference patch (manual, excluded from composite scoring) | deterministic gates pass | n/a | n/a | 10 | n/a | types: 0 LOC; compare: -4 LOC, -5 cog; store: -17 LOC, -1 cog | Branch `refactor/types-matcher`, commit `e0aa23199e`; coverage 70.1%; not a harness run, so no wall/telemetry/composite |

All three local candidate runs used zero paid API budget (`telemetry.total_cost_usd == 0`). Flint was queued but skipped when the batch was stopped after Muse to bound runtime.

## Reference patch

Commit: `e0aa23199e1d750b802df75b876616a7e973a247` on `ondemand-plugin` branch `refactor/types-matcher`.

- Deleted `internal/store/facet_codecs.go`; store reads/writes use `types.UnmarshalFacets` and `types.MarshalFacets`.
- Removed unused `SongWeights`, redundant `keySimilarity` branch, and simplified invalid `CompareArtist` returns.
- Replaced double `HomeOutranks` sort comparator with shared `homeOrder`/`homeIdentityCompare` in `internal/types/home.go`.
- Added facet codec, store round-trip, admission, and invalid-artist comparison tests.
- Documented remaining weaknesses: `types.Query` optional-field bag (`internal/types/query.go:14`), separate `MatchesGroup`/`GroupFields` and `CompareFile`/`FileFields` composition paths (`internal/matcher/compare/album.go:15,33`; `compare.go:57,62`), and `Recording.ArtistKey` text fallback (`internal/types/entities.go:55`).

Verification on the reference commit:

- `make vet`, `make lint` (0 issues), `make build` passed.
- `make test-only`: 44 packages ok, race-clean.
- Coverage: 70.1% versus pinned base 70.0% (limit: max 2.0-point loss).
- `go run ./tools/complexity -check`: no baseline function grew; every new function below limits.
- DeepSeek judge: 10/12; sole remaining defect is unresolved comparer field-composition duplication. The manual reference is outside the harness scoring population because it has no model run wall time or telemetry, so it earns no composite score.

## Findings and remaining weaknesses

1. **Deterministic gates matter.** Qwen4's diff was judged 8/12 on code quality, but its `internal/types` growth and incomplete strict simplification gate capped it at 20.0. The harness correctly separated quality from completeness.
2. **Model differences are real but narrow.** Inkling completed at the time limit with a 7/12 review; Muse was fastest (739s) and tied the reference at 10/12, but introduced a nil/empty semantic change. Qwen4 produced the most churn (baseline regeneration) and did not satisfy the simplification gate.
3. **Facet codec is solved.** All candidates converged on one codec owner in `internal/types`; the reference patch adds integration and edge-case tests.
4. **Comparer boundary is not solved.** `MatchesGroup` and `GroupFields` still derive group identity through parallel paths; `CompareFile` and `FileFields` keep the same score/field split. DeepSeek flagged this for every candidate, including the reference patch.
5. **Repository hygiene issues found before/around the benchmark:**
   - `metrics/baseline.json` on the pinned base has stale drift relative to current code: `metrics-check` reports 54 new functions and 151 removed functions at base.
   - The ignored `.coverage.file` in the main checkout says 77.3% while the pinned base test run measures 70.0%; the reference worktree needs its local `.coverage.file` set to 70.0 for the pre-commit hook to compare against the actual base.
   - `types.Query` remains an 18-field optional bag (`docs/design-docs/43-architecture-review.md` A14), and `Recording.ArtistKey` remains ranking text fallback beside canonical `ArtistID`.
