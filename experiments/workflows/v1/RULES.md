# Engineering Rules (Compact Map)

- Read precedent files first. Reuse existing interfaces, types, and helpers before creating new ones.
- Keep functions flat with early returns. Target `gocyclo <= 10`, `gocognit <= 15`, and call depth `<= 3` from Cobra `RunE`.
- Prefer concrete interfaces or generics over higher-order function parameters, callbacks, or 1-line forwarding wrappers.
- Every new or changed behavior gets a unit test that fails if the guard or logic is reverted.
- Run `go build ./...`, `go vet`, `go test -race`, and check AST complexity before committing.
- Commit in clean, atomic commits (shared helpers, command upgrades, refactors).
