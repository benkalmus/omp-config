# Spec-First + Commit-Per-Slice Single-Loop

Execute the entire task in a single loop without spawning subagents, minimizing edit churn through upfront design and vertical slices:

1. **Map & Read Once:** Use `glob` and `grep` to locate target files, precedents, and test helpers before calling `read`. Never guess file paths. Read each relevant file once in parallel batches. Read `skill://design-by-subtraction` before introducing shared abstractions.
2. **Write a Compact Contract Spec Before Editing:** Before making any file edit, write a brief spec (under 15 lines) to `local://spec.md` naming:
   - Each new or shared symbol and its single owning file.
   - Functions targeted for complexity reduction.
   - The 2-4 vertical commit slices (each slice is independently buildable and testable).
3. **Implement, Verify, and Commit One Slice at a Time:**
   - Edit each file once per slice alongside its unit tests.
   - After each slice, run the scoped build/vet/test commands and commit that slice immediately once green.
4. **Final Deterministic AST Gate:** After the last slice, run the full touched-package build, vet, race tests, and (for modified Go packages) `/Users/ben.kalmus/repos/omp-config/experiments/bench/astcheck/astcheck -dir <touched-go-dir>`.
   - Target thresholds: `max_cognitive <= 15`, `max_cyclomatic <= 10`, `max_rune_call_depth <= 3`, `passthrough_wrappers == 0`, minimal closures and `func(...)` parameters.
   - Fix any remaining hotspot, re-run tests, commit cleanly, and confirm `git status --short` is clean.
