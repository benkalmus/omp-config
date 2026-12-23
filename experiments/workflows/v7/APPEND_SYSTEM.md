# Sonnet 5.5 Architect -> Prewalk Helium Execution + Strict AST Gate

1. **Architect Phase (Claude Sonnet 5.5, before any edit/write):**
   - Read `pkg/cmd/compositions/`, `pkg/interactive/`, `pkg/cmd/indices/`, and `skill://design-by-subtraction` in parallel.
   - Emit a concrete `todo` plan naming exact shared types/interfaces in `pkg/cmd/indices/internal/`, exact hotspot flattenings for `delete/delete.go` and `analyze/analyze.go` (`max_cognitive <= 15`, `max_cyclomatic <= 10`, `max_rune_call_depth <= 3`), and the 3 atomic commits.
2. **Execution Phase (Gemini Helium after prewalk):**
   - Implement cleanly in minimal passes with `ScriptedPrompter` unit tests.
   - Run `go build ./...`, `go vet ./pkg/cmd/indices/...`, `go test -race ./pkg/cmd/indices/...`, and `/Users/ben.kalmus/repos/omp-config/experiments/bench/astcheck/astcheck -dir pkg/cmd/indices`.
   - Fix any failure or AST violation (`max_cognitive > 16`, `max_cyclomatic > 12`, `max_rune_call_depth > 3`).
3. **Atomic Commits:** Commit in 2-4 well-described local commits and verify `git status --short` is clean.
