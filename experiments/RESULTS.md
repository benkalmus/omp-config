# Oh My Pi Workflow Optimization Experiment Results

**Date:** 2026-12-21  
**Benchmark Repo:** `~/work/cli` off `feat/compo-interactive-plus` (`902f2e4`)  
**Benchmark Task:** Upgrade `pkg/cmd/indices/` (`index.go` and subcommands) to match `pkg/cmd/compositions/` interactive mode, updated local SDK metadata (`FieldDescription`, `FieldExample`, `WithSuggest`), consistent shell completions, complexity refactors (`delete/delete.go`, `analyze/analyze.go`), `ScriptedPrompter` tests, and atomic commits.  
**Runs Executed:** 9 (1 baseline `v0` + Wave 1 `v1`–`v4` + Wave 2 `v5`–`v8`).

## Full 9-Run Leaderboard

Baseline `pkg/cmd/indices` before edits (`feat/compo-interactive-plus`): `max_cognitive = 63`, `max_cyclomatic = 29`, `max_rune_call_depth = 4`, `interactive_refs = 0`, `sdk_meta_refs = 0`.

| Run | Wave | Architecture | Wall (s) | Cost ($) | Tokens | Build/Vet/Test | Commits | Churn | MaxCog | MaxCyc | Depth | AST Pen | Judge |
|---|---|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|
| `v0` | 0 | Baseline (`omp-config` 4 `@slow` subagents + Watchdog) | 661.6 (T/O) | 2.694 | 4,583,514 | P/P/P | 0 | 2695.0 | 19 | 14 | 5 | 207.2 | 3 |
| `v1` | 1 | Unhobbled Single-Loop (`gemini-4-carbon-1m`) | 600.6 (T/O) | 1.847 | 1,516,952 | P/P/P | 0 | 0.0 | 63 | 29 | 4 | 351.8 | 2 |
| `v2` | 1 | `gemini-4-neon-1m` + 1 Helium Verifier | 600.7 (T/O) | 1.638 | 2,186,632 | P/P/P | 0 | 3802.0 | 24 | 13 | 5 | 215.3 | 3 |
| **`v3`** | **1** | **GPT-6.2 Sol Concise Spec-First + CPU AST Gate** | **554.8** | **1.619** | **6,169,399** | **P/P/P** | **3** | **0.74** | **15** | **10** | **3** | **171.0** | **7** |
| `v4` | 1 | Neon-1m Architect -> `--prewalk` Helium | 340.5 | 0.845 | 1,459,435 | P/P/P | 3 | 1.25 | 19 | 14 | 7 | 221.3 | 7 |
| `v5` | 2 | Sol Architect -> `--prewalk` Helium (prewalk did not fire) | 565.8 | 1.523 | 5,218,671 | P/P/P | 3 | 0.69 | 15 | 10 | 3 | 185.9 | 6 |
| **`v6`** | **2** | **Pure Gemini Helium (`high`) + Strict CPU AST Gate** | **397.1** | **0.908** | **3,267,706** | **P/P/P** | **3** | **1.63** | **16** | **12** | **3** | **181.3** | **7** |
| **`v7`** | **2** | **Claude Sonnet 5.5 Architect -> `--prewalk` Helium** | **357.8** | **0.962** | **2,006,061** | **P/P/P** | **4** | **1.17** | **13** | **11** | **6** | **180.4** | **7** |
| `v8` | 2 | Neon-1m Architect -> `--prewalk` Helium + Zero-Search Verifier | 568.9 | 1.630 | 5,170,315 | P/P/P | 4 | 1.36 | 15 | 11 | 4 | 178.6 | 7 |

*Note on `golangci-lint`: `~/work/cli/.golangci.yml` uses v1 schema rejected by Homebrew `golangci-lint` v2. Running `--no-config` flagged 3 pre-existing unchecked `fmt.Fprintf` calls in untouched lines (`list/list.go`, `clear/clear.go`, `copy/copy.go`) across every run including `v0`. All 3 finalists pass `go build ./...`, `go vet ./pkg/cmd/indices/...`, and `go test -race ./pkg/cmd/indices/...` cleanly.*

## Top 3 Finalists Preserved for Your Review

### #1: `v6` — Pure Gemini Helium (`high`) + Strict CPU AST Gate
- **Workflow Config:** `experiments/workflows/v6/`
- **Preserved Worktree:** `/tmp/omp-cli-bench/worktrees/v6` (branch `exp/indices-wf-v6`)
- **Gains vs `v0`:** **-40.0% wall time** (397.1s vs 661.6s), **-66.3% USD cost** ($0.908 vs $2.694), **-12.5% AST penalty** (181.3 vs 207.2), `max_rune_call_depth = 3` (vs 5), `max_cognitive = 16` (down from 63), `max_cyclomatic = 12` (down from 29), Judge `7/10` (vs `3/10`).
- **Commits (3):**
  - `0da40b4 feat(indices): add shared interactive selection, SDK metadata, and completion helpers`
  - `123eed0 feat(indices): upgrade subcommands with interactive prompts, SDK metadata, and completions`
  - `5de1256 refactor(indices): flatten delete and list complexity and add interactive deletion`

### #2: `v7` — Claude Sonnet 5.5 Architect -> `--prewalk` Gemini Helium + Depth-3 AST Gate
- **Workflow Config:** `experiments/workflows/v7/`
- **Preserved Worktree:** `/tmp/omp-cli-bench/worktrees/v7` (branch `exp/indices-wf-v7`)
- **Gains vs `v0`:** **-45.9% wall time** (357.8s vs 661.6s), **-64.3% USD cost** ($0.962 vs $2.694), **-12.9% AST penalty** (180.4 vs 207.2), lowest `max_cognitive` of all 9 runs (`13`), lowest edit churn among fast runs (`1.17`), Judge `7/10`.
- **Commits (4):**
  - `b75fbfc feat(indices): add shared catalog, resolver, and IndexNamesN helpers`
  - `f3b6ceb feat(cmdutil): add ListIndexNames and IndexNamesN completion helpers`
  - `4273604 feat(indices): use interactive resolver and IndexNamesN across subcommands`
  - `3525594 refactor(indices): flatten delete, analyze, and list commands`

### #3: `v3` — GPT-6.2 Sol Concise Spec-First Single Loop + CPU AST Gate
- **Workflow Config:** `experiments/workflows/v3/`
- **Preserved Worktree:** `/tmp/omp-cli-bench/worktrees/v3` (branch `exp/indices-wf-v3`)
- **Gains vs `v0`:** **-39.9% USD cost** ($1.619 vs $2.694), **-16.1% wall time** (554.8s vs 661.6s), **best AST penalty of all 9 runs (`171.0`)**, `max_cognitive = 15`, `max_cyclomatic = 10`, `max_rune_call_depth = 3`, lowest edit churn (`0.74`), `func_param_count = 3`, Judge `7/10`.
- **Commits (3):**
  - `76ea9a1 feat(indices): select and complete index names interactively`
  - `f89b0f9 feat(indices): add guided record analysis and attribute completion`
  - `fa91afc feat(indices): guide config imports and exports`

## Key Evolutionary Findings

1. **Cold-start `@slow` subagents (`v0`) and heavyweight single loops (`v1`) timed out at 10+ minutes.** `v0` spent $2.694 across 64 assistant turns and 2 subagents and hit the 11-minute wall clock before committing. `v1` on `gemini-4-carbon-1m` hit 10 minutes before writing edits.
2. **A deterministic CPU AST gate beat LLM critics on both speed and code shape.** Every run that invoked `astcheck` directly (`v3`, `v5`, `v6`, `v7`, `v8`) cut `max_cognitive` from `63` down to `13`–`16` and `max_cyclomatic` from `29` down to `10`–`12`, without waiting on `critic-structure` or `subtractor`.
3. **Even a zero-search Helium verifier (`v8`) added ~228s and +$0.785 over `v4` for marginal gain.** Comparing `v4` (340.5s, $0.845) against `v8` (568.9s, $1.630) shows that adding an extra subagent review pass still adds latency and token churn compared to enforcing AST invariants directly in the main loop (`v6` and `v7`).
4. **`--prewalk` into Gemini Helium is the fastest pattern when the architect uses `todo`.** Both `v4` (Neon -> Helium, 340.5s, $0.845) and `v7` (Sonnet 5.5 -> Helium, 357.8s, $0.962) triggered prewalk after 9–10 planning calls and cut cost by ~65%. In `v5`, GPT-6.2 Sol skipped `todo`, so `--prewalk` never triggered.
5. **Pure Gemini Helium (`v6`) surprised everyone once given a deterministic AST gate.** With explicit numeric targets (`max_cognitive <= 15`, `max_cyclomatic <= 10`, `max_rune_call_depth <= 3`), Helium achieved `depth = 3`, `cog = 16`, `cyc = 12`, and `7/10` judge quality in 397s for $0.908.

---

## Round 2: Controlled Fixed-Model Experiment (`N0`–`N4`)

To remove the two confounds from Round 1 (varying models across runs and task-specific paths in `APPEND_SYSTEM.md`), Round 2 locked every role to `github-copilot/gemini-4-neon-1m` (`medium` thinking), stripped all repo/task-specific paths from `APPEND_SYSTEM.md` and `RULES.md`, and raised `--max-time` to `900s`.

Every run below used `["gemini-4-neon-1m"]` exclusively (verified from `metrics.json`).

| Run | Workflow (100% task-agnostic) | Wall (s) | Cost ($) | Tokens | Turns | Commits | Churn | MaxCog | MaxCyc | Depth | FuncP | Closures | AST Pen | Judge |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `N0` | Control: current `omp-config` 4-subagent author-critic loop | 900.7 (T/O) | 2.623 | 3,385,482 | 51 | 0 | 2734.0 | 18 | 13 | 6 | 14 | 19 | 229.9 | 3 |
| **`N1`** | **Lean Single-Loop + Generic CPU AST Gate** | **683.6** | **1.852** | **2,847,182** | **30** | **3** | **1.22** | **14** | **10** | **3** | **0** | **13** | **151.3** | **7** |
| `N2` | `N1` + Upfront `local://spec.md` + Commit-Per-Slice | 746.5 | 2.159 | 3,868,568 | 36 | 3 | 1.54 | 15 | 10 | 3 | 8 | 14 | 178.0 | 6 |
| `N3` | `N1` + Mandatory Post-Green In-Context Subtraction Pass | 773.3 | 2.118 | 3,101,345 | 33 | 3 | 1.79 | 14 | 10 | 3 | 11 | 15 | 179.7 | 6 |
| `N4` | `N1` + 1 Bounded Diff-Only Critic Subagent | 900.3 (T/O) | 2.514 | 4,016,542 | 43 | 0 | 4389.0 | 14 | 10 | 5 | 0 | 16 | 175.2 | 3 |

### Controlled Findings (Same Model, Same Task, Zero Task Leakage)

1. **`N1` won every single dimension.** Compared to `N0` (the current `omp-config` workflow on the exact same model), `N1` finished in `683.6s` (vs timing out at `900.7s`), cut cost by **29.4%** (`$1.852` vs `$2.623`), cut turns from `51` to `30`, produced 3 clean commits with `1.22` edit churn, and achieved the lowest AST penalty across all 14 runs (`151.3`, with `max_cognitive = 14`, `max_cyclomatic = 10`, `max_rune_call_depth = 3`, and `func_param_count = 0`).
2. **Every extra workflow ceremony added on top of `N1` made results worse on `gemini-4-neon-1m`:**
   - `N2` (spec file + commit-per-slice): `+63s`, `+$0.31`, `+1.02M` tokens, higher churn (`1.54`), `func_param_count = 8`.
   - `N3` (mandatory post-green subtraction pass): `+90s`, `+$0.27`, higher churn (`1.79`), `func_param_count = 11`.
   - `N4` (1 diff-only critic subagent): `+217s` (timed out at `900.3s`), `+$0.66`, `0` commits, worse depth (`5`).
3. **Preserved Round 2 Worktrees:** `/tmp/omp-cli-bench/worktrees/n1` (`exp/indices-wf-n1`), `/tmp/omp-cli-bench/worktrees/n2`, `/tmp/omp-cli-bench/worktrees/n3`. (`n0` and `n4` timed out with 0 commits and were pruned.)

## How to Inspect the Top 3 Diffs

```bash
# #1 v6 (Pure Helium + Strict CPU AST Gate)
git -C /tmp/omp-cli-bench/worktrees/v6 log --stat feat/compo-interactive-plus..HEAD
git -C /tmp/omp-cli-bench/worktrees/v6 diff feat/compo-interactive-plus..HEAD

# #2 v7 (Sonnet 5.5 Architect -> Prewalk Helium)
git -C /tmp/omp-cli-bench/worktrees/v7 log --stat feat/compo-interactive-plus..HEAD
git -C /tmp/omp-cli-bench/worktrees/v7 diff feat/compo-interactive-plus..HEAD

# #3 v3 (GPT-6.2 Sol Spec-First Single Loop)
git -C /tmp/omp-cli-bench/worktrees/v3 log --stat feat/compo-interactive-plus..HEAD
git -C /tmp/omp-cli-bench/worktrees/v3 diff feat/compo-interactive-plus..HEAD
```
