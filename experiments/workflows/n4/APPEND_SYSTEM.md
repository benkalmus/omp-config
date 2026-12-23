# Lean Single-Loop + 1 Bounded Diff-Only Critic

Execute the task in a clean loop, followed by one bounded read-only diff review:

1. **Map Before Reading:** Use `glob` and `grep` to find existing files, precedents, and test helpers before calling `read`. Never guess file paths. Read each relevant file once in parallel batches. Read `skill://design-by-subtraction` before creating shared abstractions.
2. **Batch Edits:** Implement the requested changes and corresponding unit tests cleanly in grouped edits.
3. **Deterministic Verification Gate:** Run the repository's build, vet, and race-enabled test commands for the touched packages. For Go packages you modified, also run `/Users/ben.kalmus/repos/omp-config/experiments/bench/astcheck/astcheck -dir <touched-go-dir>`.
   - Target thresholds: `max_cognitive <= 15`, `max_cyclomatic <= 10`, `max_rune_call_depth <= 3`, `passthrough_wrappers == 0`, minimal closures and `func(...)` parameters.
4. **One Bounded Diff-Only Critic Pass:**
   - Write `git diff` plus the `astcheck` output into `local://review-bundle.md`.
   - Dispatch `diff-critic` once with only `local://review-bundle.md`. Do not dispatch a second critic.
   - If `diff-critic` returns `VERDICT: FIX`, apply the valid `file:line` fixes and re-run the test + `astcheck` gate once.
5. **Atomic Commits:** Split completed work into 2-4 logical local commits with clear messages and confirm `git status --short` is clean.
