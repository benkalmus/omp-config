# Engineering Rules

- Read `pkg/cmd/compositions/` and `pkg/interactive/` first; reuse existing types and patterns.
- Flat Go code: guard clauses, early returns, `gocyclo <= 10`, `gocognit <= 15`, Cobra `RunE` call depth `<= 3`.
- Prefer concrete interfaces or generics over higher-order `func(...)` parameters, closures, and 1-line forwarding wrappers.
- Write deterministic unit tests with `ScriptedPrompter` that fail if the guarded behavior is reverted.
- Commit cleanly in 2-4 atomic local commits.
