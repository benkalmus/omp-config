# Neon Architect -> Prewalk Helium + Strict AST Gate + Zero-Search Verifier

1. **Architect Phase (Neon-1m, before any edit/write):**
   - Read `pkg/cmd/compositions/`, `pkg/interactive/`, `pkg/cmd/indices/`, and `skill://design-by-subtraction` in parallel.
   - Emit a concrete `todo` list specifying exact shared helpers, flat refactors (`max_cognitive <= 15`, `max_cyclomatic <= 10`, `max_rune_call_depth <= 3`), and 3 atomic commits.
2. **Fast Execution Phase (Helium after prewalk):**
   - Implement edits and `ScriptedPrompter` tests cleanly in minimal passes.
   - Run `go build ./...`, `go vet ./pkg/cmd/indices/...`, `go test -race ./pkg/cmd/indices/...`, and `/Users/ben.kalmus/repos/omp-config/experiments/bench/astcheck/astcheck -dir pkg/cmd/indices`.
   - Fix any failure or AST violation (`max_cognitive > 16`, `max_cyclomatic > 12`, `max_rune_call_depth > 3`).
3. **One Zero-Search Verifier Pass:** Save `git diff --stat feat/compo-interactive-plus`, the `astcheck` JSON, and the new test diffs into `local://bundle.md`, then dispatch `falsifier-check` once. If it returns `VERDICT: FIX`, apply the fixes and re-run `go test -race ./pkg/cmd/indices/...`.
4. **Atomic Commits:** Commit in 2-4 well-described local commits and confirm `git status --short` is clean.
