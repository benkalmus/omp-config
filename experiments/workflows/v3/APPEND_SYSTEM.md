# Concise Spec-First + TDD Single-Loop (GPT-6.2 Sol)

Work in one concise, high-precision loop with zero subagent overhead:

1. **Parallel Discovery:** Read all relevant files in `pkg/cmd/compositions/`, `pkg/interactive/`, and `pkg/cmd/indices/` in parallel. Read `skill://design-by-subtraction`.
2. **Design Before Editing:** Write a compact 10-line internal spec naming exact shared types/interfaces, which functions will be refactored to bring `gocognit <= 15` and `gocyclo <= 10`, and the commit split. Do not write throwaway drafts; edit each file cleanly once to minimize churn.
3. **TDD + Refactor:** Write or update unit tests using `ScriptedPrompter` alongside production edits. Eliminate repeated `survey/v2` and index-resolution boilerplate, avoid higher-order `func(...)` wrappers, and keep Cobra `RunE` call depth `<= 3`.
4. **CPU Verification Gate:** Run `go build ./...`, `go vet ./pkg/cmd/indices/...`, `go test -race ./pkg/cmd/indices/...`, and `/Users/ben.kalmus/repos/omp-config/experiments/bench/astcheck/astcheck -dir pkg/cmd/indices`. Resolve every error or complexity hotspot (`max_cognitive > 18` or `max_cyclomatic > 14`) before committing.
5. **Atomic Commits:** Commit in 2-4 logical, well-described commits and confirm `git status --short` is clean.
