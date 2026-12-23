# Engineering Rules

- Read precedent files first (`pkg/cmd/compositions/`, `pkg/interactive/`) before designing abstractions.
- Flat Go code: guard clauses, early returns, `gocyclo <= 10`, `gocognit <= 15`, Cobra `RunE` call depth `<= 3`.
- Prefer small interfaces or generics over higher-order `func(...)` parameters and closures; delete 1-line pass-through wrappers.
- Write deterministic tests with `ScriptedPrompter` that assert full observable outcomes and fail if the logic is reverted.
- Commit in 2-4 clean, atomic local commits.
