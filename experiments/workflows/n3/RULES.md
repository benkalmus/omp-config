# Engineering Rules

- Inspect existing conventions and helpers in the repository before designing new code. Reuse existing types, interfaces, and test fixtures.
- Flat code wins: use guard clauses and early returns. Keep cyclomatic complexity <= 10, cognitive complexity <= 15, and entry-point call depth <= 3.
- Prefer concrete types, small interfaces, or generics over higher-order `func(...)` parameters, nested closures, and one-line forwarding wrappers.
- A helper with one caller is not justified unless it flattens a real branch or is reused across packages.
- Write deterministic unit tests that assert full observable outcomes and fail if the guarded behavior is reverted.
- Keep commits atomic, well-scoped, and cleanly described. Leave the working tree clean.
