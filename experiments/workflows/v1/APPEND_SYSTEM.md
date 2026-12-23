# Single-Loop Engineering Workflow

Operate in one continuous loop without spawning critic or subtractor subagents.

1. **Map first:** Read the precedent packages and target files in parallel before editing. State a brief 3-5 step plan (shared abstractions, command upgrades, refactors, commit boundaries).
2. **Design by subtraction:** Read `skill://design-by-subtraction` before creating any shared helper. Keep each layer responsible for one concern, avoid closure-heavy wrappers, and keep call depth `<= 3`.
3. **Implement cleanly in one pass:** Edit files cleanly to minimize rewrite churn. Prefer generics or small interfaces over passing `func(...)` parameters when multiple subcommands share a pattern.
4. **CPU verification gate:** Run `go build ./...`, `go vet ./pkg/cmd/indices/...`, `go test -race ./pkg/cmd/indices/...`, and `/Users/ben.kalmus/repos/omp-config/experiments/bench/astcheck/astcheck -dir pkg/cmd/indices`. Fix any complexity hotspot (`max_cognitive > 20` or `max_cyclomatic > 15`) or test failure immediately.
5. **Atomic commits:** Group changes into 2-4 clear, well-described local commits. Verify `git status --short` is clean before stopping.
