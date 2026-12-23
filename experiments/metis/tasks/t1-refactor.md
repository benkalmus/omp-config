# Task t1-refactor: Refactor and Simplify `validator/injection.go`

Repository: `modules/services/api/internal/compositions/validator/`

## Objective
Refactor `modules/services/api/internal/compositions/validator/injection.go` to eliminate duplicated validation loops and flatten complexity while preserving 100% of existing behavior.

## Requirements
1. Reduce complexity so every function in `validator/injection.go` has:
   - `cyclomatic <= 10`
   - `cognitive <= 15`
   - entry-point call depth `<= 3`
   - zero one-line pass-through wrappers and zero `func(...)` parameters.
2. Achieve a **net reduction in production lines** in `validator/injection.go` (baseline: 283 lines) by subtracting duplicated source nil-config, source enablement, external-provider index, and injected-item checks rather than moving them unchanged into extra boilerplate.
3. **Strict behavioral invariance:** Preserve every existing validation error message, error type (including `cmperrors.IndexNotFoundError`), and check ordering verbatim. Do not add silent fallbacks, do not alter error strings, and do not add new exported symbols.
4. Keep existing tests passing and add/update table-driven tests with dash-case `t.Run` names only if a subtle invariant needs explicit coverage.
5. Verify with `go build ./...`, `go vet ./internal/compositions/...`, `go test -race ./internal/compositions/validator/...`, `go test ./internal/compositions/...`, and `astcheck -dir internal/compositions/validator`.
6. Land the completed change as **1 clean, atomic local commit** with a clear commit message and a clean `git status --short`.
