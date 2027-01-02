Add Go-equivalent quality enforcement to Python, TypeScript, and JavaScript

 Goal statement

 Extend the existing generic quality harness so Python and TypeScript/JavaScript receive the same deterministic value as Go without requiring the agent to edit or inspect unrelated files. Preserve the current LanguageAdapter, post-edit guard, snapshot, baseline diff, and commit-gate
 architecture. Implement separate Python and TypeScript analyzers that emit one shared normalized report.

 Objective

 Bring Python and TS/JS analysis to Go-level parity in correctness, determinism, and integration, with phased reference scope so the agent examines only the work relevant to the edited task.

 ────────────────────────────────────────────────────────────────────────────────

 Objectives and acceptance criteria

 O1. Shared quality report contract

 Make the existing report schema compatible across all languages.

 Acceptance criteria

 - hooks/lib/quality.ts gains additive, optional fields needed for raw analyzer metrics:
   - callDepth
   - callees
   - closures
   - maxNestingDepth
 - Report metadata records:
   - language
   - analyzer and analyzer version
   - file scope used for analysis
   - reference corpus used for private-symbol resolution
   - project configuration/profile used for diagnostics
 - Adding the new fields does not change behavior of the Go adapter or current gate decisions before Python/TS enforcement is enabled.
 - Suppression identity stays compatible with existing diff counts.
   - Tool source may record source: "ruff" | "pyright" | "tscheck" | "eslint" ....
   - Source tagging must not silently double-count suppression findings.
 - Commit-gate universal finding semantics remain additive for existing rule categories.

 Functional requirements

 - FR-O1-01: Existing Go snapshot/diff tests preserve current outputs and blocking behavior.
 - FR-O1-02: The report format documents which metrics are advisory and which can block a commit.
 - FR-O1-03: Missing optional metrics emit zero, not fabricated values, and rule findings can name the analyzer that produced them.
 - FR-O1-04: Report failure includes analyzer name, command, exit status, and a bounded message.

 ────────────────────────────────────────────────────────────────────────────────

 O2. Python Go-parity analyzer

 Rewrite tools/pycheck from approximate checks into a module-level analyzer capable of enforcing the same design rules deterministically.

 Acceptance criteria

 - Python functions expose equivalent metrics for:
   - cyclomatic complexity
   - cognitive complexity
   - nesting depth
   - parameter count
   - exported/private status
   - direct pass-through wrapper
   - callees and call depth where supported
   - closures
 - Python parameter-bag detection matches the Go semantic:
   - unexported/private field-only class, protocol, record, or dataclass-like structure;
   - no methods, executable properties, serialization decorators, or configured DI/marker decorators;
   - exactly one direct signature occurrence;
   - no result type occurrence;
   - no repeated local or external construction pattern that indicates normal use.
 - Python pass-through detection resolves module-level references enough to distinguish a wrapper called once from a useful helper.
 - Python dead-private detection uses module symbol resolution, not global bare-name counting.
 - Python import context captures:
   - import x
   - import x as y
   - from x import y
   - from x import y as z
   - relative imports
   - re-export markers such as __all__
 - Private symbols referenced only by test files outside the touched unit are not falsely reported as unused once the configured test reference scope is present.
 - Class methods, closures, decorators, @classmethod, @staticmethod, dunder methods, and decorated callbacks are handled by the resolver.
 - Suppression directives cover:
   - # noqa
   - # ruff: noqa
   - # type: ignore
   - # pyright: ignore
   - # mypy: ignore-errors
   - config-relative ignored comments that mention the same tool name and target
 - Test skips cover:
   - pytest.skip
   - pytest.xfail
   - pytest.importorskip
   - @pytest.mark.skip
   - @pytest.mark.skipif
   - @pytest.mark.xfail
   - positional and keyword parametrize ids
   - pytest.param(id="...")
   - unittest skip decorators
   - unittest.SkipTest where statically visible
 - Python .pyi stubs are supported or explicitly fail with a clear unsupported-file error. No silent empty success on .pyi.
 - pycheck is rebuilt or refreshed by the same freshness mechanism used for astcheck, or has an equivalent explicit installation hook.
 - Missing Ruff, Pyright, or Python produces a universal error when the Python config is active, with the exact executable and expected installation path.

 Functional requirements

 - FR-O2-01: Python rules run deterministically with no network, telemetry, or external service calls.
 - FR-O2-02: Ambient global Python libraries and virtual environments are not traversed for callbacks unless explicitly configured.
 - FR-O2-03: Post-edit analysis is shallow for touched files/directories by default.
 - FR-O2-04: Baseline and current reports use the same reference corpus every time.
 - FR-O2-05: Pyright mode is reported in every Python analysis:
   - default: Basic errors block
   - opt-in Strict: warnings from configured categories block
   - no project config: Basic with explicit advisory context
 - FR-O2-06: Ruff’s blocking profile is stored in project config or a documented adapter profile, not silently selected from ambient global Ruff config.
 - FR-O2-07: Newly added blocking findings first run advisory mode. They may block after the Python pilot is accepted.

 ────────────────────────────────────────────────────────────────────────────────

 O3. TypeScript and JavaScript analyzer

 Create a new deterministic analyzer rather than implementing TS logic in the hook.

 Acceptance criteria

 - tools/tscheck supports:
   - .ts
   - .tsx
   - .mts
   - .cts
   - .js
   - .jsx
   - .mjs
   - .cjs
 - Ignores generated and dependency material:
   - node_modules
   - vendor
   - dist, build, .next, coverage
   - declaration/generated output where identifiable
   - external libraries unless explicitly included
 - Analyzer CLI mirrors the Go/Python interface:
   - -dir <unit>
   - -file <file>
   - -shallow
   - -diff HEAD
   - -staged
   - -root <entry> in Phase B where implemented
 - Analyzer uses the TypeScript compiler API or an equivalent pinned semantic parser, not ad hoc regex or untracked global npx packages.
 - The analyzer runs with no downloads or compiler installs during the hook or commit gate.
 - Typescript projects are discovered from:
   - package.json
   - tsconfig*.json
   - jsconfig*.json
   - repository adapter config
 - If a project declares TypeScript and no declared compiler exists, commit analysis fails with a hard error that names:
   - the missing command
   - the expected local command path
   - the expected installation step
 - JavaScript-only projects do not require a TypeScript compiler unless the project explicitly declares one.
 - TS/JS private semantics use:
   - module exports as primary privacy boundary;
   - underscore-leading convention as configurable fallback, for JS or explicit project style;
   - export default consistently classified as exported.
 - TS modules classify:
   - interfaces
   - type aliases
   - classes with only decorated/simple field properties
   - namespaces and merged declarations
   - declaration files
   - function, method, class property, and decorator signatures
   - JSX/TSX component and hook boundaries
 - Single-use parameter-bag detection applies to:
   - non-exported interfaces
   - non-exported type aliases with object properties
   - non-exported classes with only field properties and no methods/call signatures
 - TS/JS wrappers include:
   - named function declarations
   - const helper = () =>
   - arrow function expressions
   - class methods
   - curried wrapper forms when statically direct
   - re-exports only when they provide a named one-call forwarding wrapper
 - TS/JS dead-private detection uses exports and module graph, not “name starts with underscore” alone.
 - Test suppression checks include:
   - // eslint-disable*
   - /* eslint-disable* */
   - // biome-ignore
   - // @ts-ignore
   - // @ts-expect-error
   - // @ts-nocheck
   - local/project suppressions reported with source tags
 - Test skip checks include:
   - .skip
   - .todo
   - .only
   - xit
   - it.skip, test.skip, describe.skip
   - conditional test registrations where decidable
   - project-configured custom wrappers
 - TS test naming does not enforce Go-style dash-case globally in Phase A.
   - Spaced subtest detection may be enabled only through explicit adapter configuration.
   - .only, .skip, and .todo remain detectable.

 Functional requirements

 - FR-O3-01: Files in node_modules and declared dependency directories are never traversed for source-reference expansion by default.
 - FR-O3-02: Analyzer resolves path aliases, baseUrl, paths, and package.json.exports when a local project config exists.
 - FR-O3-03: Analyzer does not visit untracked library input or global type stubs when doing reference discovery.
 - FR-O3-04: TSX syntax is parsed, not stripped before parsing.
 - FR-O3-05: .d.ts files are supported when they define module-private boundary or declarations that affect signatures; generated declaration files are excluded from the edit gate but may be included in Phase B with explicit opt-in.
 - FR-O3-06: Missing project-local compiler fails the gate only when TypeScript is declared; missing external lint tools do not crash the analyzer.
 - FR-O3-07: TS/JS rules classify as advisory until the first pilot is accepted; then they can block through explicit gate mode after the false-positive cap is met.
 - FR-O3-08: TS/JS gates do not download dependencies or invoke npx package resolution.

 ────────────────────────────────────────────────────────────────────────────────

 O4. Reference-corpus and phased scope

 Implement small-diff safety first. Do not make the agent chase repository-wide relationships during ordinary work.

 Acceptance criteria

 Phase A, required on first release

 - Analyzer loads only touched unit files and configured test-support files that belong to the unit.
 - Base report and current report use exactly the same corpus.
 - Post-edit runs analyze direct edited files or the touched shallow unit only.
 - Private-symbol rules that require broader references return advisory findings when the corpus cannot prove safety.
 - No hook/gate traversal of entire repositories, global packages, installed libraries, or unrelated test roots by default.

 Phase B, opt-in full references

 - Analyzer accepts an optional reference corpus:
   - unit default
   - package or workspace-package
   - repo explicit opt-in only
 - Snapshot mode copies or indexes the same reference corpus at HEAD, index, and worktree.
 - Unit filter -file <target> changes which functions are reported, not which files are read for references.
 - Repositories can restrict reference roots, for example:
   - src/**
   - packages/foo/**
   - tests/**
 - Build outputs, generated code, dependency roots, and virtual environments remain excluded even in repo mode.
 - Full-repository mode fails clearly with analyzer name and timeout when a large workspace makes analysis impractical.
 - Reference mode is reported in the result; it is never silently selected from ambient machine state.

 Functional requirements

 - FR-O4-01: Added helper in src/foo.py referenced only by tests/test_foo.py reports referenced, not dead, when the configured test corpus includes tests/.
 - FR-O4-02: Added helper referenced only by an ignored venv/library reports unavailable/no classification for that reference, not “used,” and does not turn into a false new dead-private finding.
 - FR-O4-03: Baseline helper referenced only by out-of-scope files remains consistent between base/current reports; no finding appears solely because current worktree can see more files than baseline.
 - FR-O4-04: Repo-wide mode does no source modification and does not generate cache files inside the repository.
 - FR-O4-05: Full-reference mode reports elapsed analysis time and files loaded in advisory/diagnostic output.

 ────────────────────────────────────────────────────────────────────────────────

 O5. Cross-language conformance and pilot

 Build one shared fixture corpus and run all analyzers against it.

 Acceptance criteria

 - Cross-language fixtures are checked in, not generated during tests.
 - Fixture categories cover:
   - cyclomatic complexity
   - cognitive complexity
   - nested closures/lambdas
   - plain ternary/conditional-expression branches
   - boolean chains
   - try/catch/except
   - pass-through wrappers
   - same wrapper called more than once
   - exported wrappers
   - private helpers referenced by callbacks
   - interface/type/class/record parameter bags
   - local direct uses repeated more than once
   - serialization and framework-marked boundaries
   - suppression directives
   - test skip and todo equivalents
   - skipped/odno tests
   - namespaces/merged TS declarations
 - Language-specific fixtures cover:
   - Python: from imports, aliases, relative imports, dataclasses, protocols, overloads, __all__, nested classes
   - TS: .tsx, declaration merging, default exports, named exports, export =, dynamic imports, tsconfig path aliases
 - Adapter tests still mock process failures for Ruff/Pyright/TS command errors where useful, but every analyzer has real integration coverage for at least one minimal fixture.
 - Existing Go tests pass unchanged semantically.
 - Advisory Python/TS findings are reported as advisory before any rule can block.
 - Pilot acceptance requires:
   - no false positive blocks in clean fixture corpus
   - zero crashes on target pilot repositories
   - documented known limits
   - initial blocking rules only after pilot sign-off

 ────────────────────────────────────────────────────────────────────────────────

 O6. Documentation and operations

 Update docs so the generic harness accurately reflects language coverage and semantics.

 Acceptance criteria

 - README states:
   - supported languages
   - pycheck and tscheck installation
   - Pyright/Ruff defaults
   - missing-tool behavior
   - analysis scope
   - advisory/block transition workflow
   - how to enable repo-wide reference scope
 - Phase boundaries are documented:
   - Phase A: touched-file/small-diff scope
   - Phase B: explicit package/repo reference scope
 - make install-tools installs or refreshes Python and TS analyzers, or prints a clear platform-specific step.
 - /gate behavior after adding new findings is documented.
 - Docs do not call Python or TS support complete if any semantic blocker is missing.
 - Docs contain no promise that ambient npx packages or global linters are trusted.

 ────────────────────────────────────────────────────────────────────────────────

 Delivery checklist

 Stage 1: Contract and fixtures

 - [ ] Extend shared report schema additively.
 - [ ] Define privacy, reference scope, and tool-failure semantics once.
 - [ ] Add shared complexity/wrapper/cross-calls fixtures.
 - [ ] Add Go as baseline oracle without changing enforced Go behavior.

 Stage 2: Python parity

 - [ ] Build Python module/symbol index.
 - [ ] Upgrade complexity, wrapper, parameter-bag, dead-private parity.
 - [ ] Expand suppression and skip coverage.
 - [ ] Add pycheck freshness/install behavior.
 - [ ] Add package/test reference discovery behind explicit option.

 Stage 3: TS/JS analyzer

 - [ ] Create tools/tscheck.
 - [ ] Implement .ts/.tsx/.js/.jsx and config discovery.
 - [ ] Apply Go-style design metrics.
 - [ ] Integrate suppression, skip, and optional naming detection.
 - [ ] Register analyzer in shared adapter list.
 - [ ] Add local tsc/lint routing for rule findings without network resolution.

 Stage 4: Adoption

 - [ ] Run existing unit tests.
 - [ ] Run conformance fixtures for all languages.
 - [ ] Pilot advisory findings on two real projects.
 - [ ] Promote accepted findings to blocking mode.
 - [ ] Document scope and limits.

 Global acceptance criteria

 1. node --test passes with unchanged Go test expectations or intentional, reviewed updates.
 2. A clean Go, Python, and TS fixture each produces zero advisory and zero blocking findings.
 3. A forbidden violation in each language produces the same finding category and gate behavior.
 4. A deleted-private-helper test detects consumers correctly in package mode.
 5. A base snapshot cannot see outside-unit files that the worktree sees unless both are configured to use the same reference corpus.
 6. No file in node_modules, a Python virtual environment, build output, cache output, or generated library source is analyzed unless explicitly configured.
 7. Missing declared compiler blocks the gate for declared TS projects.
 8. Tool failures produce actionable universal findings rather than silent success.
 9. New Python/TS rules land advisory first and require pilot acceptance to become blockers.
 10. No existing Go gate or guard behavior regresses.

 Elements explicitly out of scope

 - Global dash-case enforcement for TS/JS tests in Phase A.
 - Automatic full-repo analysis on every post-edit or commit.
 - Importing and running arbitrary user lint configs at hook time.
 - Downloading dependencies during hook or gate execution.
 - Making every public API enforce call_depth <= 3; that requires explicit -root configuration.
 - Fixing individually reported legacy findings without a tailorable ratchet/baseline mechanism.

 ────────────────────────────────────────────────────────────────────────────────

 Stage 5 (iter44+): Fallback Elimination, Refactoring Subtraction, Cross-Package Hygiene & Fast-Iteration Evaluation

 Goal statement

 Close the remaining quality gap between smaller/faster coding models (`haiku-med`) and frontier baselines (`opus-high`) across real multi-file cutovers, hotspot refactors, and cross-package changes. Enforce clean cutovers and net complexity subtraction deterministically across Go, Python, and TypeScript, while iterating on a de-confounded bimodal fallback classifier (`fallback-v2`) and a fast `600s` benchmark loop.

 ────────────────────────────────────────────────────────────────────────────────

 Pillars and Iteration Plan

 P1. Polyglot Fallback & Compatibility-Shim Elimination (Option A)

 - Deterministic AST extractors in `tools/astcheck`, `tools/pycheck`, and `tools/tscheck` emit:
   - `symbol_refs` / `symbolRefs` (partitioned `prod_refs`, `test_refs`, `completeness: "exact" | "open"` with `_`-prefixed internal TS support and dynamic-escape tracking).
   - `delegates_to` / `delegatesTo` (default-injecting shim detection).
   - `dead-param-fallback` (`error` when unexported and every in-unit caller passes an explicit non-empty value; `advisory` otherwise).
   - `fallback-error-catch` (swallowed error branches that invoke a non-logging alternative function, excluding Go trailing-`error` propagation, `status.Error*`, `connect.NewError`, and Promise `reject(err)`).
   - `fallback-dual-field` (two distinct field/env/map sources chained in `cmp.Or`, `or`, `??`/`||`, or empty-guard branches).
 - Diff-level rules in `omp/.omp/agent/hooks/lib/fallback-rules.ts`:
   - `test-pinned-dead-code` (`prod_refs` dropped `>= 1 -> 0` while `test_refs >= 1`, deferred mid-edit, enforced at commit).
   - `legacy-compat-shim` (previously non-trivial function hollowed into a default-injecting wrapper around a newly added function).
   - `DiffProvenance` (`NEW` / `HEAD` / `UNKNOWN`) tags attached to `fallback-error-catch` and `fallback-dual-field`.
 - Trusted vs. derived intent extraction (`omp/.omp/agent/hooks/lib/intent-context.ts`):
   - Extracts authoritative intent from user turns, `ask` answers, `@file` mentions, SHA-256-bound approved plans (`ApprovedPlanTracker`), goals, loops, and compaction summaries while excluding agent-authored commit messages and unapproved plans.
 - Bimodal fallback ONNX classifier (`fallback:*` route in `tools/adjudicator/adjudicator_worker.py`):
   - Runs in a separate ONNX artifact (`fallback_adjudicator_int8.onnx`), leaving the `dup-code` model (`adjudicator_int8.onnx`, `v2-codeberta-onnx`) untouched (`0` regression).
   - Defaults to `fallbackMode: "shadow"` with per-run `OMP_ADJUDICATOR_SHADOW_LOG` JSONL telemetry until `fallback-v2` clears all 4 generalization gates:
     1. Trained and evaluated exclusively on real analyzer-emitted AST fallback findings from external Go/Python/TS repos (no synthetic templates, no commit-subject prefix shortcuts).
     2. Counterfactual 3-prompt flip test on identical code hunks (implicit cutover -> `unrequested_fallback`, explicit negation -> `unrequested_fallback`, explicit resilience -> `intended_resilience`).
     3. Strict repo-disjoint holdout with unit-tested benchmark SHA + path blocklist (`a3` holdout permanently sealed).
     4. Independent `>= 95%` per-head precision at live operating threshold before enabling promotion or suppression.
   - Model checkpoints: `train_fallback.py` requires explicit `--out-dir` and archives `pytorch_fp32` (`save_pretrained`), `fp32` ONNX, `int8` ONNX, tokenizer, calibration, split JSONLs, hyperparameters, seed, and SHA-256 hashes in `tools/adjudicator/model-manifest.json`.

 P2. Refactoring, Net Subtraction & Hotspot Elimination

 - Enforce flat structure on added/refactored code (`cyclomatic <= 10`, `cognitive <= 15`, `call depth <= 3`, unexported `param_count <= 6`, `single_use_count == 0`, `pass_through_count == 0`).
 - Catch incomplete refactors via `untouched-named-hotspot` (named hotspots in user intent left unrefactored at commit time), `mode-param`, `single-caller-leaf`, and `new-struct-sprawl`.
 - Track net package deltas (`production_lines`, `total_cyclomatic`, `total_cognitive`, `func_count`) before -> after every refactor and require genuine branch unification over leaf micro-slicing.
 - Scale headless late-hotspot relaxation proportionally to `OMP_MAX_TIME_S` (`82%` of budget, e.g., `492s` under `600s` cap).

 P3. Cross-Package & Caller Integrity

 - Cross-package `dup-code` detection across touched Go directories (plus `tools/` and `hooks/`).
 - `untested-caller-package` (`[86%]`): catches modified `cognitive >= 2` production files whose paired test file (`*_test.go`) or caller package was left untouched.
 - Zero-edit commit retry ban: repeating `git commit` on unchanged files without fixing or providing a structured per-item waiver (`Allow-Advisory: <rule>:<symbol> <reason>` for heuristic advisories, `Allow-Fallback: <rule>:<symbol> <reason>` for explicitly requested fallback advisories) blocks again. Objective defects remain unwaivable in headless mode.
 - Post-commit `Amend-Reason:` enforcement on headless follow-up amends.

 P4. Fast-Iteration Benchmarking & Parallel Execution Loop

 - Fast-iteration benchmark wave (`bench-v5/runner.py`): `opus-high` vs `haiku-med`, `--max-time 600` (`10 min`), `--workers 2`, across `a1, a4, a6, a7, a8, m1, m2` (`a2` excluded from `600s` cap since frontier clean baseline needs `817s`; `a3` remains sealed holdout).
 - Harness isolation: Stream 1 always runs against a frozen detached `--source-dir` worktree of the pushed `algolia` commit, with per-run `GOBIN` and a no-op `stow` shim so `m2` cannot pollute the host.
 - Load isolation: Stream 2 runs low-CPU `nice -n 15` single-process external-repo AST mining during the `600s` wave, and runs MPS/CPU `fallback-v2` training + ONNX evaluation only after the wave settles.
 - Evaluation, Forensic Analytics, Double-Blind Judges & Continuous Granular Scoring (`tools/gobench/{suite.py,analyze.py}` + `bench-v5/runner.py`):
   - **Continuous `0–100` granular scoring (replacing coarse bool/integer pass-fail):** Every run is scored on continuous `0–100` sub-scales (`delivered_score`, complexity-subtraction ratio, `cog2_patch_block_cov_pct`, `added_test_lines_per_diff_block`, wall-time efficiency, and normalized judge rubric) exported to `analysis/runs_granular.csv` so small improvements and regressions are measurable even when binary gates pass.
   - **Double-blind position-swapped pairwise judges (`compare_pair`):** Blinded A/B evaluation swaps candidate order (`A vs B` and `B vs A`) to eliminate position bias, strips model/arm identifiers, excludes truncated/timed-out runs from head-to-head deltas, and requires multi-sample consensus (`--judge-samples 2`).
   - **Partial-worktree & timeout forensics:** Runs with `0` commits (e.g., hitting the `600s` cap) still evaluate uncommitted worktree state (`partial_worktree`: build, test, cognitive delta, patch coverage, cutover checks) alongside session transcript forensics (`gate_blocks`, `guard_fires`, `cost_usd`, `Allow-Fallback:` trailer audits, and `fallback_shadow.jsonl` telemetry) so every failure mode maps to a concrete root cause.

 P5. Benchmark Task Creation & Suite Expansion (`bench-v5`)

 - Maintain a balanced, realistic multi-repo benchmark suite covering cutovers, requested fallbacks, cross-package refactors, and polyglot analyzer work:
   - `a1`, `a4`: existing Go refactoring and cross-file subtraction tasks (`a2` reserved for uncapped/long-budget runs; `a3` permanently sealed as holdout).
   - `a6`: implicit cutover task (switching implementations without explicitly mentioning fallback; tests unrequested fallback elimination and `test-pinned-dead-code` / `legacy-compat-shim`).
   - `a7`: explicit-negation cutover task (spec explicitly bans fallback/compat shims; tests hard cutover cleanliness and `forbidden_patterns`).
   - `a8`: explicit-resilience fallback task (spec explicitly requires fallback behavior; tests that deterministic gates + `Allow-Fallback:` / `fallback-v2` do not false-block requested resilience).
   - `m1`: cross-package subtraction / shared-abstraction refactor task.
   - `m2`: `omp-config` Go + Node polyglot cutover (`HygieneDirective` unification in `tools/astcheck` + consumer conformance tests), running inside a per-run `GOBIN` + no-op `stow` sandbox with rebuilt snapshot `astcheck` verification.
 - Task creation contract for every new task added to `bench-v5/{manifests,tasks}/`:
   - Pin an immutable `base_sha` and verify baseline build/vet/test/coverage green before adding to any wave.
   - Define deterministic `forbidden_patterns` / `required_patterns` (`evaluate_cutover_checks`) and `extra_commands` where cross-language consumers exist.
   - Keep task specifications written as realistic engineering requests (never leaking internal gate names or prompt-engineering hints).

 ────────────────────────────────────────────────────────────────────────────────

 Deferred TODOs

 - [ ] **UI rule-name visibility (`omp/.omp/agent/hooks/post/quality-gate.ts`):** Include the triggered rule name(s) directly on the 1-line `[quality-gate] Advisory review` header (e.g. `[quality-gate] Advisory review (3 >= 80%: untested-caller-package):`) so collapsed TUI tool blocks show which rule fired without expanding. Consider concise TUI surfacing for high-signal post-commit advisories.
