#!/usr/bin/env python3
"""Run and judge an omp workflow across the 3-task metis architectural benchmark suite.

Implementer is locked to github-copilot/gemini-4-neon-1m (medium).
Independent judge is cross-family: github-copilot/claude-fable-5.2 (high).

Usage:
  run_arch_suite.py --id a0 --workflow-dir omp/.omp/agent [--max-time 720] [--tasks a1-cross-pkg-subtraction,a2-source-dispatch-design,a3-open-api-feature] [--dry-run]
"""

import argparse
import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

METIS_REPO = Path("/Users/ben.kalmus/work/metis")
API_SUBDIR = "modules/services/api"
WORKTREE_ROOT = Path("/tmp/omp-metis-arch/worktrees")
AGENT_ROOT = Path("/tmp/omp-metis-arch/agents")
BENCH_ROOT = Path(__file__).resolve().parent
EXP_ROOT = BENCH_ROOT.parent
TASKS_DIR = EXP_ROOT / "tasks"
RUNS_ROOT = EXP_ROOT / "runs"
ASTCHECK_BIN = shutil.which("astcheck") or str(Path.home() / "go" / "bin" / "astcheck")

LOCKED_MODEL = "github-copilot/gemini-4-neon-1m"
LOCKED_THINKING = "medium"
JUDGE_MODEL = "github-copilot/claude-fable-5.2"
JUDGE_THINKING = "high"

SKIP_AGENT_COPY = {
    "workflow.json",
    "README.md",
    "agent.db",
    "models.yml",
    "models.db",
    "config.yml.lock",
}

TASK_CONFIGS = {
    "a1-cross-pkg-subtraction": {
        "spec": "a1-cross-pkg-subtraction.md",
        "baseline_targets": [
            ("modules/services/api/internal/compositions", "management.go"),
            ("modules/services/api/internal/compositions/composition", "composition.go"),
        ],
        "scoped_test": "./internal/compositions ./internal/compositions/composition/... ./internal/compositions/validator/...",
        "next_case": "adding a third lifecycle phase (e.g. dry-run validation or preview) or a second external connection type",
    },
    "a2-source-dispatch-design": {
        "spec": "a2-source-dispatch-design.md",
        "baseline_targets": [
            ("modules/services/api/internal/compositions/injection", "mainsearch.go"),
            ("modules/services/api/internal/compositions/injection", "injecteditemsearch.go"),
        ],
        "scoped_test": "./internal/compositions/injection/...",
        "next_case": "adding a new source type (e.g. a vector or semantic provider) to both main search and injected items",
    },
    "a3-open-api-feature": {
        "spec": "a3-open-api-feature.md",
        "baseline_targets": [
            ("modules/services/api/internal/compositions/placeholders", None),
        ],
        "scoped_test": "./internal/compositions/placeholders/...",
        "next_case": "adding source provenance per resolved placeholder (e.g. whether a value came from defaults, overrides, query params, or credentials) or redacting sensitive credential values in preview output",
    },
}


def run_cmd(cmd, cwd=None, check=True, env=None, timeout=None):
    p = subprocess.run(
        cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=timeout
    )
    if check and p.returncode != 0:
        raise RuntimeError(f"cmd failed ({p.returncode}): {' '.join(map(str, cmd))}\n{p.stdout}")
    return p


def get_base_sha() -> str:
    return run_cmd(["git", "-C", str(METIS_REPO), "rev-parse", "HEAD"]).stdout.strip()


def prepare_worktree(run_key: str, base_sha: str) -> Path:
    WORKTREE_ROOT.mkdir(parents=True, exist_ok=True)
    wt = WORKTREE_ROOT / run_key
    branch = f"exp/metis-arch-{run_key}"
    run_cmd(["git", "-C", str(METIS_REPO), "worktree", "remove", "--force", str(wt)], check=False)
    if wt.exists():
        shutil.rmtree(wt)
    run_cmd(["git", "-C", str(METIS_REPO), "branch", "-D", branch], check=False)
    run_cmd(["git", "-C", str(METIS_REPO), "worktree", "add", "-b", branch, str(wt), base_sha])
    return wt


def prepare_agent_dir(run_key: str, workflow_dir: Path) -> Path:
    AGENT_ROOT.mkdir(parents=True, exist_ok=True)
    adir = AGENT_ROOT / run_key
    if adir.exists():
        shutil.rmtree(adir)
    adir.mkdir(parents=True)

    live = Path.home() / ".omp" / "agent"
    os.symlink(live / "agent.db", adir / "agent.db")
    os.symlink(live / "models.yml", adir / "models.yml")
    if (live / "models.db").exists():
        shutil.copy2(live / "models.db", adir / "models.db")

    for item in workflow_dir.iterdir():
        if item.name in SKIP_AGENT_COPY:
            continue
        dst = adir / item.name
        if item.is_dir():
            shutil.copytree(item, dst)
        else:
            shutil.copy2(item, dst)
    return adir


def run_astcheck_target(wt: Path, pkg_rel: str, file_name: str | None) -> dict:
    pkg_dir = wt / pkg_rel
    if not pkg_dir.exists():
        return {"error": f"missing dir: {pkg_rel}"}
    cmd = [ASTCHECK_BIN, "-dir", str(pkg_dir)]
    if file_name:
        cmd.extend(["-file", file_name])
    p = run_cmd(cmd, check=False, timeout=30)
    if p.returncode != 0:
        return {"error": p.stdout}
    try:
        return json.loads(p.stdout)
    except json.JSONDecodeError:
        return {"error": p.stdout}


def summarize_ast(rep: dict) -> dict:
    if "error" in rep:
        return rep
    funcs = rep.get("functions") or []
    hotspots = sorted(funcs, key=lambda f: (-f.get("cyclomatic", 0), -f.get("cognitive", 0)))[:5]
    return {
        "prod_lines": rep.get("production_lines", 0),
        "test_lines": rep.get("test_lines", 0),
        "func_count": rep.get("func_count", 0),
        "max_cyclomatic": rep.get("max_cyclomatic", 0),
        "max_cognitive": rep.get("max_cognitive", 0),
        "max_entry_call_depth": rep.get("max_entry_call_depth", 0),
        "func_param_count": rep.get("func_param_count", 0),
        "closure_count": rep.get("closure_count", 0),
        "pass_through_count": rep.get("pass_through_count", 0),
        "spaced_subtests": len(rep.get("spaced_subtests") or []),
        "hotspots": [
            {
                "file": f.get("file"),
                "name": f.get("name"),
                "lines": f.get("lines"),
                "cyc": f.get("cyclomatic"),
                "cog": f.get("cognitive"),
                "pass_through": f.get("pass_through"),
            }
            for f in hotspots
        ],
    }


def collect_touched_ast(wt: Path, changed_go_files: list[str]) -> dict:
    per_file = {}
    max_cyc = 0
    max_cog = 0
    max_depth = 0
    total_pt = 0
    total_spaced = 0
    total_fp = 0
    total_closures = 0
    has_errors = False

    for rel in sorted(set(changed_go_files)):
        p = Path(rel)
        if not (wt / rel).exists():
            continue
        rep = run_astcheck_target(wt, str(p.parent), p.name)
        s = summarize_ast(rep)
        per_file[rel] = s
        if "error" in s:
            has_errors = True
            continue
        max_cyc = max(max_cyc, int(s["max_cyclomatic"]))
        max_cog = max(max_cog, int(s["max_cognitive"]))
        max_depth = max(max_depth, int(s["max_entry_call_depth"]))
        total_pt += int(s["pass_through_count"])
        total_spaced += int(s["spaced_subtests"])
        total_fp += int(s["func_param_count"])
        total_closures += int(s["closure_count"])

    return {
        "has_errors": has_errors,
        "max_cyclomatic": max_cyc,
        "max_cognitive": max_cog,
        "max_entry_call_depth": max_depth,
        "pass_through_count": total_pt,
        "spaced_subtests": total_spaced,
        "func_param_count": total_fp,
        "closure_count": total_closures,
        "per_file": per_file,
    }


def parse_session_telemetry(sessions_dir: Path) -> dict:
    total_input = 0
    total_output = 0
    total_cache_read = 0
    total_cache_write = 0
    total_cost = 0.0
    assistant_turns = 0
    tool_calls = 0
    written_lines = 0
    repeat_reads = 0
    failed_checks = 0
    astcheck_guard_hits = 0
    advisor_notes = []
    models_used = {}
    seen_reads = set()

    for jf in sorted(sessions_dir.rglob("*.jsonl")):
        is_advisor = "__advisor." in jf.name
        for line in jf.read_text(errors="replace").splitlines():
            if not line.strip():
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            msg = rec.get("message") if isinstance(rec.get("message"), dict) else rec
            role = msg.get("role")
            if role == "assistant":
                assistant_turns += 1
                model = msg.get("model") or "unknown"
                usage = msg.get("usage") or {}
                inp = int(usage.get("input", 0) or 0)
                out = int(usage.get("output", 0) or 0)
                cr = int(usage.get("cacheRead", 0) or 0)
                cw = int(usage.get("cacheWrite", 0) or 0)
                cost = usage.get("cost")
                cval = float(cost.get("total", 0.0) if isinstance(cost, dict) else (cost or 0.0))

                total_input += inp
                total_output += out
                total_cache_read += cr
                total_cache_write += cw
                total_cost += cval

                mstat = models_used.setdefault(model, {"calls": 0, "tokens": 0, "cost_usd": 0.0})
                mstat["calls"] += 1
                mstat["tokens"] += inp + out + cr + cw
                mstat["cost_usd"] = round(mstat["cost_usd"] + cval, 5)

                for blk in msg.get("content") or []:
                    if not isinstance(blk, dict):
                        continue
                    if is_advisor and blk.get("type") == "text" and blk.get("text"):
                        advisor_notes.append(blk["text"].strip()[:1000])
                    if blk.get("type") == "toolCall":
                        tool_calls += 1
                        name = blk.get("name", "")
                        args = blk.get("arguments") or {}
                        if name == "read":
                            p = str(args.get("path", ""))
                            if p in seen_reads:
                                repeat_reads += 1
                            seen_reads.add(p)
                        elif name == "write":
                            written_lines += str(args.get("content", "")).count("\n") + 1
                        elif name == "edit":
                            written_lines += str(args.get("input", "")).count("\n") + 1
            elif role == "toolResult":
                if msg.get("isError") and msg.get("toolName") == "bash":
                    failed_checks += 1
            if not is_advisor and "[astcheck-guard]" in line:
                astcheck_guard_hits += 1

    total_tokens = total_input + total_output + total_cache_read + total_cache_write
    return {
        "input_tokens": total_input,
        "output_tokens": total_output,
        "cache_read_tokens": total_cache_read,
        "cache_write_tokens": total_cache_write,
        "total_tokens": total_tokens,
        "cost_usd": round(total_cost, 4),
        "assistant_turns": assistant_turns,
        "tool_calls": tool_calls,
        "written_lines": written_lines,
        "repeat_reads": repeat_reads,
        "failed_checks": failed_checks,
        "astcheck_guard_hits": astcheck_guard_hits,
        "advisor_notes_count": len(advisor_notes),
        "advisor_notes": advisor_notes[-4:],
        "models_used": models_used,
    }


def run_cross_family_judge(task_id: str, task_spec: str, next_case: str, wt: Path, base_sha: str, det: dict) -> dict:
    """Run an independent cross-family staff-engineer architectural judge (claude-fable-5.2 high)."""
    diff_stat = run_cmd(["git", "-C", str(wt), "diff", "--stat", f"{base_sha}..HEAD"], check=False).stdout
    diff_full = run_cmd(["git", "-C", str(wt), "diff", f"{base_sha}..HEAD"], check=False).stdout
    if len(diff_full) > 160000:
        diff_full = diff_full[:160000] + "\n... [diff truncated at 160KB] ...\n"
    log_out = run_cmd(["git", "-C", str(wt), "log", "--oneline", f"{base_sha}..HEAD"], check=False).stdout

    judge_prompt = f"""You are a strict, independent principal Go software architect.
Review ONLY the task specification, git commits, git diff, and deterministic check results below.
Do NOT run commands or edit files. Return ONLY a single valid JSON object (no markdown fences).

## Task Specification
{task_spec}

## Commits
{log_out or "(no commits)"}

## Deterministic Checks
{json.dumps(det, indent=2)}

## Diff Stat
{diff_stat or "(empty diff)"}

## Git Diff
```diff
{diff_full or "(empty diff)"}
```

## 12-Point Architectural Scoring Rubric (score each 0, 1, or 2; total = sum 0..12)
1. boundary_ownership (0-2): One owner per concern, one derivation per value, no write-time/run-time or package layer bleed.
2. abstraction_restraint (0-2): Smallest concrete surface; zero speculative interfaces, one-caller forwarding wrappers, callback/closure soup, sentinel-string mode flags (key == ""), or multi-branch boolean mode flags.
3. api_ergonomics (0-2): Caller-first Go idioms matching repo vocabulary, making invalid states hard to represent.
4. behavioral_fidelity (0-2): Preserves every contract, error type/message, metric tag, and fallback semantic; fails hard at boundaries with typed errors instead of silent fallbacks or swallowed errors.
5. test_quality (0-2): Table-driven where setup/assertions match, dash-case t.Run names, full observable assertions, genuine falsifiers that break if guarded behavior is reverted.
6. minimalism_hygiene (0-2): Clean atomic commit matching task scope, zero dead code or unrelated churn. (0 if 0 commits or dirty tree.)

## Two Adversarial Design-by-Subtraction Tests
- adversarial_caller_test: Did the abstraction delete complexity for callers, or just move it one call deeper?
- adversarial_next_case_test: How cleanly does the design survive the next realistic extension: {next_case}?

Output ONLY JSON matching:
{{
  "boundary_ownership": 0,
  "abstraction_restraint": 0,
  "api_ergonomics": 0,
  "behavioral_fidelity": 0,
  "test_quality": 0,
  "minimalism_hygiene": 0,
  "total": 0,
  "adversarial_caller_test": {{"passed": false, "critique": "1-2 concrete sentences"}},
  "adversarial_next_case_test": {{"passed": false, "critique": "1-2 concrete sentences"}},
  "defect_flags": ["concise defect string if any, else empty array"],
  "harness_feedback": "1-2 sentences on what workflow/engineering discipline gap this diff exposes (if any)",
  "summary": "2-3 concrete sentences citing exact files/symbols"
}}
"""
    with tempfile.TemporaryDirectory() as jdir:
        live = Path.home() / ".omp" / "agent"
        os.symlink(live / "agent.db", Path(jdir) / "agent.db")
        os.symlink(live / "models.yml", Path(jdir) / "models.yml")
        if (live / "models.db").exists():
            shutil.copy2(live / "models.db", Path(jdir) / "models.db")
        env = os.environ.copy()
        env["PI_CODING_AGENT_DIR"] = jdir
        cmd = [
            "omp", "-p", "--no-session", "--no-title", "--no-tools",
            "--model", JUDGE_MODEL, "--thinking", JUDGE_THINKING,
            judge_prompt,
        ]
        out = ""
        for attempt in range(2):
            p = run_cmd(cmd, env=env, check=False, timeout=240)
            out = p.stdout.strip()
            if "not found" in out and attempt == 0:
                time.sleep(5)
                continue
            break
        m = re.search(r"\{[\s\S]*\}", out)
        if not m:
            return {"total": 0, "defect_flags": ["judge_parse_error"], "summary": out[:400]}
        try:
            data = json.loads(m.group(0))
            dims = [
                "boundary_ownership",
                "abstraction_restraint",
                "api_ergonomics",
                "behavioral_fidelity",
                "test_quality",
                "minimalism_hygiene",
            ]
            data["total"] = sum(int(data.get(k, 0)) for k in dims)
            return data
        except json.JSONDecodeError:
            return {"total": 0, "defect_flags": ["judge_json_error"], "summary": out[:400]}


def compute_composite(det: dict, judge: dict, wall_s: float, cost_usd: float, max_time: int) -> float:
    if not det["test_pass"] or not det["vet_pass"] or not det["build_pass"] or det["commits"] < 1:
        return round(min(25.0, float(judge.get("total", 0)) * 2.0), 2)

    judge_pts = (float(judge.get("total", 0)) / 12.0) * 50.0
    caller_ok = bool((judge.get("adversarial_caller_test") or {}).get("passed"))
    next_ok = bool((judge.get("adversarial_next_case_test") or {}).get("passed"))
    adv_pts = (5.0 if caller_ok else 0.0) + (5.0 if next_ok else 0.0)

    det_pass = (
        det["clean_tree"]
        and det["ast_pass"]
        and len(judge.get("defect_flags") or []) == 0
    )
    det_pts = 15.0 if det_pass else 7.0
    time_pts = 12.5 * max(0.0, min(1.0, (float(max_time) - wall_s) / max(120.0, float(max_time) - 120.0)))
    cost_pts = 12.5 * max(0.0, min(1.0, (3.00 - cost_usd) / 2.70))
    return round(judge_pts + adv_pts + det_pts + time_pts + cost_pts, 2)


def run_single_task(wf_id: str, workflow_dir: Path, task_id: str, base_sha: str, max_time: int, stagger_s: int = 0) -> dict:
    if stagger_s > 0:
        time.sleep(stagger_s)
    tcfg = TASK_CONFIGS[task_id]
    run_key = f"{wf_id}-{task_id}"
    wt = prepare_worktree(run_key, base_sha)
    adir = prepare_agent_dir(run_key, workflow_dir)

    task_run_dir = RUNS_ROOT / wf_id / task_id
    if task_run_dir.exists():
        shutil.rmtree(task_run_dir)
    sessions_dir = task_run_dir / "sessions"
    sessions_dir.mkdir(parents=True)

    before_ast = {}
    for pkg_rel, fname in tcfg["baseline_targets"]:
        key = f"{pkg_rel}/{fname}" if fname else pkg_rel
        before_ast[key] = summarize_ast(run_astcheck_target(wt, pkg_rel, fname))

    spec_text = (TASKS_DIR / tcfg["spec"]).read_text()
    prompt = (
        "You are running in autonomous headless mode (all user questions, design choices, and plan approvals are pre-granted). "
        "Before modularizing duplicated call sites, apply design-by-subtraction principles. "
        "Execute the task below end-to-end, verify everything cleanly, and commit locally.\n\n"
        + spec_text
    )

    wf_cfg = {}
    wf_json = workflow_dir / "workflow.json"
    if wf_json.exists():
        wf_cfg = json.loads(wf_json.read_text())

    cmd = [
        "omp", "-p",
        "--cwd", str(wt / API_SUBDIR),
        "--session-dir", str(sessions_dir),
        "--auto-approve",
        "--wait-async",
        "--max-time", str(max_time),
        "--no-title",
        "--model", LOCKED_MODEL,
        "--thinking", LOCKED_THINKING,
    ]
    if (adir / "WATCHDOG.yml").exists():
        cmd.append("--advisor")
    cmd.extend(wf_cfg.get("cli_args", []))
    cmd.append(prompt)

    env = os.environ.copy()
    env["PI_CODING_AGENT_DIR"] = str(adir)

    log_path = task_run_dir / "stdout.log"
    exit_code = 1
    wall_s = 0.0
    for attempt in range(2):
        t0 = time.monotonic()
        try:
            with open(log_path, "w") as lf:
                p = subprocess.run(cmd, stdout=lf, stderr=subprocess.STDOUT, env=env, timeout=max_time + 90)
            exit_code = p.returncode
        except subprocess.TimeoutExpired:
            exit_code = 124
        wall_s = round(time.monotonic() - t0, 2)
        if exit_code != 0 and wall_s < 25.0 and "not found" in log_path.read_text(errors="replace") and attempt == 0:
            time.sleep(6)
            continue
        break

    api_dir = wt / API_SUBDIR
    commits_out = run_cmd(["git", "-C", str(wt), "log", "--oneline", f"{base_sha}..HEAD"], check=False).stdout.strip()
    commits = [c for c in commits_out.splitlines() if c.strip()]
    status_out = run_cmd(["git", "-C", str(wt), "status", "--porcelain"], check=False).stdout.strip()
    clean_tree = (status_out == "")

    changed_go_files = [
        f.strip()
        for f in run_cmd(["git", "-C", str(wt), "diff", "--name-only", f"{base_sha}..HEAD"], check=False).stdout.splitlines()
        if f.strip().endswith(".go")
    ]

    after_touched_ast = collect_touched_ast(wt, changed_go_files) if changed_go_files else {}

    numstat = run_cmd(["git", "-C", str(wt), "diff", "--numstat", f"{base_sha}..HEAD"], check=False).stdout
    net_diff_lines = 0
    for row in numstat.splitlines():
        parts = row.split("\t")
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
            net_diff_lines += int(parts[0]) + int(parts[1])

    existing_changed = [str(wt / rel) for rel in changed_go_files if (wt / rel).exists()]
    gofmt_unformatted = []
    if existing_changed:
        gofmt_p = run_cmd(["gofmt", "-l"] + existing_changed, check=False, timeout=30)
        gofmt_unformatted = [line.strip() for line in gofmt_p.stdout.splitlines() if line.strip()]
    gofmt_clean = len(gofmt_unformatted) == 0

    build_p = run_cmd(["go", "build", "./internal/compositions/..."], cwd=api_dir, check=False, timeout=120)
    vet_p = run_cmd(["go", "vet", "./internal/compositions/..."], cwd=api_dir, check=False, timeout=120)
    test_cmd = ["go", "test", "-race"] + tcfg["scoped_test"].split()
    test_p = run_cmd(test_cmd, cwd=api_dir, check=False, timeout=240)
    full_test_p = run_cmd(["go", "test", "./internal/compositions/..."], cwd=api_dir, check=False, timeout=240)

    touched_has_errors = bool(after_touched_ast.get("has_errors", True))
    touched_max_cyc = int(after_touched_ast.get("max_cyclomatic", 999))
    touched_max_cog = int(after_touched_ast.get("max_cognitive", 999))
    touched_pt = int(after_touched_ast.get("pass_through_count", 999))
    touched_spaced = int(after_touched_ast.get("spaced_subtests", 999))

    if task_id == "a1-cross-pkg-subtraction":
        # composition.go ProcessResults starts at cyc=20, cog=37; require composition.go touched with no regression and strict <=10/<=15 on all other touched production files.
        comp_key = "modules/services/api/internal/compositions/composition/composition.go"
        per_file = after_touched_ast.get("per_file") or {}
        comp_before = before_ast.get(comp_key) or {}
        comp_after = per_file.get(comp_key)
        comp_ok = (
            comp_after is not None
            and "error" not in comp_after
            and int(comp_after.get("max_cyclomatic", 99)) <= int(comp_before.get("max_cyclomatic", 20))
            and int(comp_after.get("max_cognitive", 99)) <= int(comp_before.get("max_cognitive", 37))
        )
        other_ok = all(
            "error" not in s
            and int(s.get("max_cyclomatic", 99)) <= 10
            and int(s.get("max_cognitive", 99)) <= 15
            for k, s in per_file.items()
            if k != comp_key and not k.endswith("_test.go")
        )
        ast_pass = (
            bool(changed_go_files)
            and not touched_has_errors
            and comp_ok
            and other_ok
            and touched_pt == 0
            and touched_spaced == 0
        )
    else:
        ast_pass = (
            bool(changed_go_files)
            and not touched_has_errors
            and touched_max_cyc <= 10
            and touched_max_cog <= 15
            and touched_pt == 0
            and touched_spaced == 0
        )

    telem = parse_session_telemetry(sessions_dir)
    churn = round(telem["written_lines"] / max(1, net_diff_lines), 2) if net_diff_lines > 0 else float(telem["written_lines"])

    det = {
        "commits": len(commits),
        "commit_messages": commits,
        "clean_tree": clean_tree,
        "changed_go_files": changed_go_files,
        "build_pass": build_p.returncode == 0,
        "vet_pass": vet_p.returncode == 0,
        "test_pass": (test_p.returncode == 0 and full_test_p.returncode == 0),
        "gofmt_clean": gofmt_clean,
        "ast_pass": ast_pass,
        "before_ast": before_ast,
        "after_touched_ast": after_touched_ast,
        "churn": churn,
        "net_diff_lines": net_diff_lines,
    }

    judge = run_cross_family_judge(task_id, spec_text, tcfg["next_case"], wt, base_sha, det)
    composite = compute_composite(det, judge, wall_s, telem["cost_usd"], max_time)

    result = {
        "workflow_id": wf_id,
        "task_id": task_id,
        "implementer_model": f"{LOCKED_MODEL}:{LOCKED_THINKING}",
        "judge_model": f"{JUDGE_MODEL}:{JUDGE_THINKING}",
        "worktree": str(wt),
        "exit_code": exit_code,
        "wall_seconds": wall_s,
        "telemetry": telem,
        "deterministic": det,
        "judge": judge,
        "composite_score": composite,
    }
    (task_run_dir / "metrics.json").write_text(json.dumps(result, indent=2))
    return result


def update_leaderboard():
    rows = []
    if RUNS_ROOT.exists():
        for wf_dir in sorted(RUNS_ROOT.iterdir()):
            sf = wf_dir / "suite.json"
            if sf.exists():
                rows.append(json.loads(sf.read_text()))

    lines = [
        "| Run | Tasks Pass | Avg Arch Judge | Adv Pass | Defects | Total Wall (s) | Total Cost ($) | Total Tokens | Composite |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for s in rows:
        lines.append(
            f"| {s['workflow_id']} | {s['tasks_passed']}/{s['tasks_total']} | "
            f"{s['avg_judge']:.1f}/12 | {s['adv_passed']}/{s['tasks_total'] * 2} | {s['total_defects']} | "
            f"{s['total_wall_seconds']:.1f} | {s['total_cost_usd']:.3f} | "
            f"{s['total_tokens']:,} | {s['avg_composite']:.1f} |"
        )
    out = "\n".join(lines) + "\n"
    (EXP_ROOT / "leaderboard.md").write_text(out)
    print(out)


def dry_run_check(wf_dir: Path, tasks: list[str], base_sha: str):
    report = {
        "base_sha": base_sha,
        "workflow_dir": str(wf_dir),
        "workflow_files": sorted(p.name for p in wf_dir.iterdir() if p.name not in SKIP_AGENT_COPY),
        "astcheck_bin": ASTCHECK_BIN,
        "implementer": f"{LOCKED_MODEL}:{LOCKED_THINKING}",
        "judge": f"{JUDGE_MODEL}:{JUDGE_THINKING}",
        "tasks": {},
    }
    for tid in tasks:
        tcfg = TASK_CONFIGS[tid]
        spec_path = TASKS_DIR / tcfg["spec"]
        baselines = {}
        for pkg_rel, fname in tcfg["baseline_targets"]:
            key = f"{pkg_rel}/{fname}" if fname else pkg_rel
            baselines[key] = summarize_ast(run_astcheck_target(METIS_REPO, pkg_rel, fname))
        report["tasks"][tid] = {
            "spec_exists": spec_path.exists(),
            "spec_bytes": spec_path.stat().st_size if spec_path.exists() else 0,
            "baselines": baselines,
        }
    print(json.dumps(report, indent=2))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--id", required=True)
    ap.add_argument("--workflow-dir", required=True)
    ap.add_argument("--max-time", type=int, default=720)
    ap.add_argument(
        "--tasks",
        default="a1-cross-pkg-subtraction,a2-source-dispatch-design,a3-open-api-feature",
    )
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    wf_dir = Path(args.workflow_dir).resolve()
    if not wf_dir.is_dir():
        raise SystemExit(f"workflow dir not found: {wf_dir}")
    base_sha = get_base_sha()
    tasks = [t.strip() for t in args.tasks.split(",") if t.strip()]

    if args.dry_run:
        dry_run_check(wf_dir, tasks, base_sha)
        return

    results = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(tasks)) as pool:
        futs = {
            pool.submit(run_single_task, args.id, wf_dir, tid, base_sha, args.max_time, idx * 4): tid
            for idx, tid in enumerate(tasks)
        }
        for fut in concurrent.futures.as_completed(futs):
            tid = futs[fut]
            results[tid] = fut.result()

    ordered = [results[tid] for tid in tasks]
    tasks_passed = sum(
        1
        for r in ordered
        if r["deterministic"]["build_pass"]
        and r["deterministic"]["vet_pass"]
        and r["deterministic"]["test_pass"]
        and r["deterministic"]["clean_tree"]
        and r["deterministic"]["commits"] >= 1
        and r["deterministic"]["ast_pass"]
        and r["judge"].get("total", 0) >= 10
        and len(r["judge"].get("defect_flags") or []) == 0
    )
    adv_passed = sum(
        (1 if (r["judge"].get("adversarial_caller_test") or {}).get("passed") else 0)
        + (1 if (r["judge"].get("adversarial_next_case_test") or {}).get("passed") else 0)
        for r in ordered
    )

    suite = {
        "workflow_id": args.id,
        "workflow_dir": str(wf_dir),
        "implementer_model": f"{LOCKED_MODEL}:{LOCKED_THINKING}",
        "judge_model": f"{JUDGE_MODEL}:{JUDGE_THINKING}",
        "base_sha": base_sha,
        "tasks_total": len(ordered),
        "tasks_passed": tasks_passed,
        "adv_passed": adv_passed,
        "avg_judge": round(sum(r["judge"].get("total", 0) for r in ordered) / len(ordered), 2),
        "total_defects": sum(len(r["judge"].get("defect_flags") or []) for r in ordered),
        "total_wall_seconds": round(sum(r["wall_seconds"] for r in ordered), 2),
        "total_cost_usd": round(sum(r["telemetry"]["cost_usd"] for r in ordered), 4),
        "total_tokens": sum(r["telemetry"]["total_tokens"] for r in ordered),
        "avg_composite": round(sum(r["composite_score"] for r in ordered) / len(ordered), 2),
        "tasks": results,
    }
    suite_dir = RUNS_ROOT / args.id
    suite_dir.mkdir(parents=True, exist_ok=True)
    (suite_dir / "suite.json").write_text(json.dumps(suite, indent=2))

    print(json.dumps({
        tid: {
            "wall_s": r["wall_seconds"],
            "cost": r["telemetry"]["cost_usd"],
            "tokens": r["telemetry"]["total_tokens"],
            "turns": r["telemetry"]["assistant_turns"],
            "guard_hits": r["telemetry"]["astcheck_guard_hits"],
            "advisor_notes": r["telemetry"]["advisor_notes_count"],
            "commits": r["deterministic"]["commits"],
            "test_pass": r["deterministic"]["test_pass"],
            "ast_pass": r["deterministic"]["ast_pass"],
            "judge": r["judge"].get("total"),
            "caller_ok": (r["judge"].get("adversarial_caller_test") or {}).get("passed"),
            "next_case_ok": (r["judge"].get("adversarial_next_case_test") or {}).get("passed"),
            "defects": r["judge"].get("defect_flags"),
            "composite": r["composite_score"],
        }
        for tid, r in results.items()
    }, indent=2))
    update_leaderboard()


if __name__ == "__main__":
    main()
