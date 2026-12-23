# Pure Helium Single-Loop + Strict CPU AST Gate

Run the entire task in one fast loop on Gemini Helium (`high` thinking) with strict deterministic AST feedback:

1. **Parallel Read:** Inspect `pkg/cmd/compositions/`, `pkg/interactive/`, `pkg/cmd/indices/`, and `skill://design-by-subtraction` in one parallel batch.
2. **Design & Implement in One Pass:**
   - Put shared index selection, SDK-metadata prompt helpers, and completion helpers in `pkg/cmd/indices/internal/`.
   - Upgrade `clear`, `delete`, `copy`, `move`, `analyze`, `config/export`, and `config/import` with interactive prompts, SDK `FieldDescription`/`FieldExample`/`WithSuggest`, and consistent completions.
   - Flatten `delete/delete.go` and `analyze/analyze.go` so every function has `cognitive <= 15`, `cyclomatic <= 10`, and Cobra `RunE` call depth `<= 3` (avoid helper-calling-helper chains).
3. **Strict CPU Gate:** Run `go build ./...`, `go vet ./pkg/cmd/indices/...`, `go test -race ./pkg/cmd/indices/...`, and `/Users/ben.kalmus/repos/omp-config/experiments/bench/astcheck/astcheck -dir pkg/cmd/indices`. If `max_cognitive > 16`, `max_cyclomatic > 12`, or `max_rune_call_depth > 3`, refactor the cited hotspot and re-run once.
4. **Atomic Commits:** Commit in 2-4 well-described local commits and verify `git status --short` is clean.
