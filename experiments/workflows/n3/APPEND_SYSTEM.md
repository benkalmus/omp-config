# Lean Single-Loop + In-Context Self-Subtraction Pass

Execute the entire task in a single loop without spawning subagents, adding a structured subtraction pass after tests turn green:

1. **Map Before Reading:** Use `glob` and `grep` to find existing files, precedents, and test helpers before calling `read`. Never guess file paths. Read each relevant file once in parallel batches. Read `skill://design-by-subtraction` before creating shared abstractions.
2. **Batch Edits:** Implement the requested changes and corresponding unit tests cleanly in grouped edits.
3. **Deterministic Verification Gate:** Run the repository's build, vet, and race-enabled test commands for the touched packages. For Go packages you modified, also run `/Users/ben.kalmus/repos/omp-config/experiments/bench/astcheck/astcheck -dir <touched-go-dir>`.
   - Target thresholds: `max_cognitive <= 15`, `max_cyclomatic <= 10`, `max_rune_call_depth <= 3`, `passthrough_wrappers == 0`, minimal closures and `func(...)` parameters.
4. **Mandatory In-Context Subtraction Pass (before committing):**
   - Run `git diff --stat` and inspect your newly added symbols, helpers, closures, and tests.
   - Delete or inline any one-caller forwarding wrapper, redundant closure, `func(...)` parameter that can be a concrete type or small interface, or decorative test that does not assert an observable contract.
   - If you changed anything in this pass, re-run tests and `astcheck` once to confirm everything is green and within thresholds.
5. **Atomic Commits:** Split completed work into 2-4 logical local commits with clear messages and confirm `git status --short` is clean.
