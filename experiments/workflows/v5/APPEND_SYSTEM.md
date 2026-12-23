# Sol Architect -> Prewalk Helium Execution + Strict AST Gate

This workflow combines GPT-6.2 Sol for upfront architectural design with `omp --prewalk` handing execution to 251 tok/s Gemini Helium on the first edit.

1. **Architect Phase (GPT-6.2 Sol, before any edit/write):**
   - Read `pkg/cmd/compositions/`, `pkg/interactive/`, `pkg/cmd/indices/`, and `skill://design-by-subtraction` in parallel.
   - Emit a concrete `todo` list specifying exact file paths, shared helper types (keeping Cobra `RunE` call depth `<= 3`, no helper-calling-helper chains), hotspot refactors for `delete/delete.go` and `analyze/analyze.go` (`max_cognitive <= 15`, `max_cyclomatic <= 10`), and the 3 atomic commits to make.
2. **Execution Phase (Gemini Helium, after prewalk switch):**
   - Apply each planned edit cleanly in minimal passes.
   - Run `go build ./...`, `go vet ./pkg/cmd/indices/...`, `go test -race ./pkg/cmd/indices/...`, and `/Users/ben.kalmus/repos/omp-config/experiments/bench/astcheck/astcheck -dir pkg/cmd/indices`.
   - Confirm `max_cognitive <= 16`, `max_cyclomatic <= 12`, and `max_rune_call_depth <= 3`. If `max_rune_call_depth > 3`, flatten nested helper chains before committing.
3. **Atomic Commits:** Commit in 2-4 well-described local commits and confirm `git status --short` is clean.
