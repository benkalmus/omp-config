# Routed Implementation + Single Fast Verifier Workflow

1. **Read & plan in parallel:** Inspect `pkg/cmd/compositions/`, `pkg/interactive/`, and `pkg/cmd/indices/` in one parallel batch. Read `skill://design-by-subtraction`.
2. **Implement & refactor cleanly:** Upgrade `pkg/cmd/indices/` and refactor complexity hotspots (`delete/delete.go`, `analyze/analyze.go`, etc.) directly in one pass without spawning mid-flight subagents.
3. **CPU gate:** Run `go build ./...`, `go vet ./pkg/cmd/indices/...`, `go test -race ./pkg/cmd/indices/...`, and `/Users/ben.kalmus/repos/omp-config/experiments/bench/astcheck/astcheck -dir pkg/cmd/indices`. Fix any failure or hotspot before review.
4. **One fast-verifier pass:** Save `git diff feat/compo-interactive-plus` and the `astcheck` JSON summary to `local://review-bundle.md`, then dispatch `fast-verifier` once with that path. If it returns `VERDICT: FIX`, apply the concrete fixes and re-run `go test -race ./pkg/cmd/indices/...`. Do not dispatch a second verifier.
5. **Atomic commits:** Split changes into 2-4 clear, well-described local commits and ensure `git status --short` is clean.
