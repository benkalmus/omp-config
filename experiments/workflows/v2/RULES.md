# Engineering Rules

- Inspect precedent code first; reuse existing types and interfaces before adding new helpers.
- Target `gocyclo <= 10`, `gocognit <= 15`, and Cobra `RunE` call depth `<= 3`.
- Avoid higher-order `func(...)` parameters, callbacks, and 1-line forwarding wrappers; prefer small interfaces or generics.
- Write unit tests with `ScriptedPrompter` that fail if the guarded behavior is reverted.
- Commit in 2-4 clean, atomic local commits.
