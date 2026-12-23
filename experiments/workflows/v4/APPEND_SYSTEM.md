# Architect-Plan -> Prewalk Fast-Execution Workflow

This harness uses `omp --prewalk`: the strong architect model (`gemini-4-neon-1m`) reads the codebase and creates the exact todo plan, then `omp` automatically hands implementation to `gemini-helium` (251 tok/s) on the first edit.

1. **Architect Phase (before any edit/write):**
   - Read `pkg/cmd/compositions/`, `pkg/interactive/`, `pkg/cmd/indices/`, and `skill://design-by-subtraction` in parallel.
   - Emit a concrete `todo` list specifying exact file paths, shared helper signatures (interfaces/generics, no HOF wrappers), which hotspot functions in `delete/delete.go` and `analyze/analyze.go` to flatten, and the 2-4 atomic commits to create.
2. **Fast Execution Phase (after prewalk switches to Helium):**
   - Execute each planned edit cleanly in minimal passes.
   - Run `go build ./...`, `go vet ./pkg/cmd/indices/...`, `go test -race ./pkg/cmd/indices/...`, and `/Users/ben.kalmus/repos/omp-config/experiments/bench/astcheck/astcheck -dir pkg/cmd/indices`.
   - Fix any test failure or complexity hotspot (`max_cognitive > 20` or `max_cyclomatic > 15`).
3. **Atomic Commits:** Commit in 2-4 clean local commits and confirm `git status --short` is clean.
