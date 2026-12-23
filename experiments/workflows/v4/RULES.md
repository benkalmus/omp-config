# Engineering Rules

- Inspect `pkg/cmd/compositions/` and `pkg/interactive/` first.
- Keep functions flat (`gocyclo <= 10`, `gocognit <= 15`, Cobra `RunE` call depth `<= 3`).
- Prefer concrete interfaces or generics over higher-order `func(...)` parameters and 1-line forwarding wrappers.
- Write deterministic tests with `ScriptedPrompter` that assert full observable outcomes.
- Commit in 2-4 clean, atomic local commits.
