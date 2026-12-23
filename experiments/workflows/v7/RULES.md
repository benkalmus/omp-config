# Engineering Rules

- Read `pkg/cmd/compositions/` and `pkg/interactive/` first; reuse existing types and interfaces before adding new ones.
- Flat Go code: guard clauses, early returns, `gocyclo <= 10`, `gocognit <= 15`, Cobra `RunE` call depth `<= 3`.
- Prefer concrete interfaces or generics over higher-order `func(...)` parameters, closures, and 1-line forwarding wrappers.
- Write unit tests with `ScriptedPrompter` that assert full observable outcomes and fail if the logic is reverted.
- Commit cleanly in 2-4 atomic local commits.
