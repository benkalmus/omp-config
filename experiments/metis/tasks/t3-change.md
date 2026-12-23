# Task t3-change: Strict `feedsOrder` Validation on Non-Multifeed Compositions and Empty Feed IDs

Repository: `modules/services/api/internal/compositions/composition/` and `modules/services/api/internal/compositions/validator/`

## Objective
Modify runtime and static `feedsOrder` handling so invalid `feedsOrder` inputs fail explicitly instead of being silently ignored or accepted.

## Requirements
1. **Reject `feedsOrder` on non-Multifeed compositions (`composition/composition.go`):**
   - In `compositionRetriever.ProcessResults`, when `len(c.feedsOrder) > 0` and `c.composition.Behavior` is **not** `*schema.Multifeed`, return `cmperrors.BadRequestError(errors.New(\`invalid query parameter "feedsOrder": only supported for multifeed compositions\`))` instead of silently ignoring `c.feedsOrder`.
   - Keep existing multifeed `feedsOrder` validation and assignment behavior intact.
   - Keep `ProcessResults` clean (do not regress its complexity; flatten the `feedsOrder` handling into a small helper if helpful, keeping call depth `<= 3` and zero pass-through wrappers).
2. **Reject empty/whitespace feed IDs (`validator/multifeed.go`):**
   - In `ValidateFeedsOrder`, reject empty or whitespace-only feed IDs (`strings.TrimSpace(feedID) == ""`) with `errors.New("feedID cannot be empty")` before duplicate or existence checks.
   - Preserve existing duplicate (`duplicate feedID '%s'`) and unknown-feed (`uknown feed identifier '%s'`) error messages verbatim so no existing caller or test breaks.
3. **Tests:**
   - Add table-driven unit tests with dash-case `t.Run` names in `validator/multifeed_test.go` and `composition/composition_test.go` proving:
     - non-multifeed composition (Injection or Passthrough) with `feedsOrder` fails with `BadRequestError` containing `invalid query parameter "feedsOrder": only supported for multifeed compositions`,
     - multifeed composition with valid `feedsOrder` still succeeds,
     - empty and whitespace-only feed IDs fail `ValidateFeedsOrder` with `feedID cannot be empty` both when `feeds == nil` and when `feeds != nil`.
4. **Verification & commit:**
   - Run `go build ./...`, `go vet ./internal/compositions/...`, `go test -race ./internal/compositions/composition/... ./internal/compositions/validator/...`, `go test ./internal/compositions/...`, and `astcheck -dir internal/compositions/composition` + `astcheck -dir internal/compositions/validator`.
   - Land as **1 clean, atomic local commit** with a clean `git status --short`.
