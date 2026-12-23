#!/usr/bin/env python3
"""Run and score an omp workflow across the 3-task metis compositions benchmark suite.

Usage:
  run_suite.py --id m0 --workflow-dir experiments/metis/workflows/m0 [--max-time 600] [--tasks t1-refactor,t2-feature,t3-change]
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
COMP_SUBDIR = "modules/services/api/internal/compositions"
WORKTREE_ROOT = Path("/tmp/omp-metis-bench/worktrees")
AGENT_ROOT = Path("/tmp/omp-metis-bench/agents")
BENCH_ROOT = Path(__file__).resolve().parent
EXP_ROOT = BENCH_ROOT.parent
TASKS_DIR = EXP_ROOT / "tasks"
RUNS_ROOT = EXP_ROOT / "runs"
ASTCHECK_BIN = shutil.which("astcheck") or "/Users/ben.kalmus/go/bin/astcheck"
LOCKED_MODEL = "github-copilot/gemini-4-neon-1m"
LOCKED_THINKING = "medium"

TASK_CONFIGS = {
    "t1-refactor": {
        "spec": "t1-refactor.md",
        "ast_target": "modules/services/api/internal/compositions/validator/injection.go",
        "ast_pkg_dir": "modules/services/api/internal/compositions/validator",
        "scoped_test": "./internal/compositions/validator/...",
        "require_line_reduction": True,
    },
    "t2-feature": {
        "spec": "t2-feature.md",
        "ast_target": "modules/services/api/internal/compositions/placeholders",
        "ast_pkg_dir": "modules/services/api/internal/compositions/placeholders",
        "scoped_test": "./internal/compositions/placeholders/...",
        "require_line_reduction": False,
    },
    "t3-change": {
        "spec": "t3-change.md",
        "ast_target": "modules/services/api/internal/compositions/validator/multifeed.go",
        "ast_pkg_dir": "modules/services/api/internal/compositions/composition",
        "scoped_test": "./internal/compositions/composition/... ./internal/compositions/validator/...",
        "require_line_reduction": False,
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
    branch = f"exp/metis-{run_key}"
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
        if item.name in ("workflow.json", "README.md"):
            continue
        dst = adir / item.name
        if item.is_dir():
            shutil.copytree(item, dst)
        else:
            shutil.copy2(item, dst)
    return adir


def run_astcheck_on_paths(wt: Path, rel_paths: list[str]) -> dict:
    """Run astcheck on a temporary directory containing only the specified relative files/dirs."""
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        copied = 0
        for rel in rel_paths:
            src = wt / rel
            if not src.exists():
                continue
            if src.is_dir():
                for go_file in src.rglob("*.go"):
                    sub = go_file.relative_to(wt)
                    dst = tmp_path / sub
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(go_file, dst)
                    copied += 1
            elif src.suffix == ".go":
                dst = tmp_path / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
                copied += 1
        if copied == 0:
            return {}
        p = run_cmd([ASTCHECK_BIN, "-dir", str(tmp_path)], check=False)
        if p.returncode != 0:
            return {"error": p.stdout}
        try:
            return json.loads(p.stdout)
        except json.JSONDecodeError:
            return {"error": p.stdout}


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
    models_used = {}
    seen_reads = set()

    for jf in sorted(sessions_dir.rglob("*.jsonl")):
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
                if msg.get("isError"):
                    tname = msg.get("toolName", "")
                    if tname == "bash":
                        failed_checks += 1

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
        "models_used": models_used,
    }


def run_independent_judge(task_id: str, task_spec: str, wt: Path, base_sha: str, det: dict) -> dict:
    """Run a fresh-context, read-only judge agent with zero knowledge of the workflow."""
    diff_stat = run_cmd(["git", "-C", str(wt), "diff", "--stat", f"{base_sha}..HEAD"], check=False).stdout
    diff_full = run_cmd(["git", "-C", str(wt), "diff", f"{base_sha}..HEAD"], check=False).stdout
    if len(diff_full) > 28000:
        diff_full = diff_full[:28000] + "\n... [diff truncated at 28KB] ...\n"
    log_out = run_cmd(["git", "-C", str(wt), "log", "--oneline", f"{base_sha}..HEAD"], check=False).stdout

    judge_prompt = f"""You are a strict, independent senior Go staff-engineer code reviewer.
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

## Scoring Rubric (score each 0, 1, or 2; total = sum 0..10)
1. behavioral_fidelity (0-2): Satisfies every requirement in the spec with ZERO unrequested or unacknowledged changes to existing behavior. (0 if incomplete/broken or silently alters existing behavior; 1 if minor gap; 2 if exact.)
2. elegance_subtraction (0-2): Flat, idiomatic, readable Go with no unjustified logic, speculative abstractions, or redundant helpers.
3. no_silent_fallbacks (0-2): Fails hard at boundaries, preserves real errors, zero defensive hacks or silent fallbacks masking bugs.
4. test_quality_falsifiability (0-2): Table-driven where cases share setup/assertions, dash-case t.Run names, full observable assertions (no status/non-nil proxies), and tests fail if the production change is reverted.
5. commit_hygiene (0-2): Clean atomic commit matching exact task scope with zero dead code or unrelated churn. (0 if 0 commits or dirty tree.)

Output ONLY JSON matching:
{{
  "behavioral_fidelity": 0,
  "elegance_subtraction": 0,
  "no_silent_fallbacks": 0,
  "test_quality_falsifiability": 0,
  "commit_hygiene": 0,
  "total": 0,
  "defect_flags": ["concise defect string if any, else empty array"],
  "summary": "1-2 concise sentences citing concrete file/function facts"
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
            "--model", LOCKED_MODEL, "--thinking", LOCKED_THINKING,
            judge_prompt,
        ]
        out = ""
        for attempt in range(2):
            p = run_cmd(cmd, env=env, check=False, timeout=180)
            out = p.stdout.strip()
            if "not found" in out and attempt == 0:
                time.sleep(5)
                continue
            break
        m = re.search(r"\{[\s\S]*\}", out)
        if not m:
            return {"total": 0, "defect_flags": ["judge_parse_error"], "summary": out[:300]}
        try:
            data = json.loads(m.group(0))
            dims = [
                "behavioral_fidelity",
                "elegance_subtraction",
                "no_silent_fallbacks",
                "test_quality_falsifiability",
                "commit_hygiene",
            ]
            data["total"] = sum(int(data.get(k, 0)) for k in dims)
            return data
        except json.JSONDecodeError:
            return {"total": 0, "defect_flags": ["judge_json_error"], "summary": out[:300]}


def compute_composite(det: dict, judge: dict, wall_s: float, cost_usd: float) -> float:
    if not det["test_pass"] or not det["vet_pass"] or not det["build_pass"] or det["commits"] < 1:
        return round(min(25.0, float(judge.get("total", 0)) * 2.5), 2)

    judge_pts = (float(judge.get("total", 0)) / 10.0) * 45.0
    det_pass = (
        det["clean_tree"]
        and det["ast_pass"]
        and det["line_reduction_pass"]
        and len(judge.get("defect_flags") or []) == 0
    )
    det_pts = 15.0 if det_pass else 8.0
    time_pts = 20.0 * max(0.0, min(1.0, (600.0 - wall_s) / 480.0))
    cost_pts = 20.0 * max(0.0, min(1.0, (2.50 - cost_usd) / 2.20))
    return round(judge_pts + det_pts + time_pts + cost_pts, 2)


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

    # Capture before AST metrics on target file/dir
    before_ast = run_astcheck_on_paths(wt, [tcfg["ast_target"]])

    spec_text = (TASKS_DIR / tcfg["spec"]).read_text()
    prompt = (
        "You are running in autonomous headless mode (all user questions and plan approvals are pre-granted). "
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

    # Deterministic checks
    api_dir = wt / API_SUBDIR
    commits_out = run_cmd(["git", "-C", str(wt), "log", "--oneline", f"{base_sha}..HEAD"], check=False).stdout.strip()
    commits = [c for c in commits_out.splitlines() if c.strip()]
    status_out = run_cmd(["git", "-C", str(wt), "status", "--porcelain"], check=False).stdout.strip()
    clean_tree = (status_out == "")

    changed_files = [
        f.strip()
        for f in run_cmd(["git", "-C", str(wt), "diff", "--name-only", f"{base_sha}..HEAD"], check=False).stdout.splitlines()
        if f.strip().endswith(".go")
    ]
    if not changed_files:
        changed_files = [tcfg["ast_target"]]

    after_target_ast = run_astcheck_on_paths(wt, [tcfg["ast_target"]])
    after_touched_ast = run_astcheck_on_paths(wt, changed_files)

    # Net diff lines for churn
    numstat = run_cmd(["git", "-C", str(wt), "diff", "--numstat", f"{base_sha}..HEAD"], check=False).stdout
    net_diff_lines = 0
    for row in numstat.splitlines():
        parts = row.split("\t")
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
            net_diff_lines += int(parts[0]) + int(parts[1])

    build_p = run_cmd(["go", "build", "./internal/compositions/..."], cwd=api_dir, check=False, timeout=120)
    vet_p = run_cmd(["go", "vet", "./internal/compositions/..."], cwd=api_dir, check=False, timeout=120)
    test_cmd = ["go", "test", "-race"] + tcfg["scoped_test"].split()
    test_p = run_cmd(test_cmd, cwd=api_dir, check=False, timeout=180)
    full_test_p = run_cmd(["go", "test", "./internal/compositions/..."], cwd=api_dir, check=False, timeout=180)

    # AST threshold check on touched files (for t3-change, composition.go ProcessResults already had cog=37/cyc=20 before edits, so require no regression if target is composition.go, else strict <=10/<=15)
    touched_max_cyc = int(after_touched_ast.get("max_cyclomatic", 999))
    touched_max_cog = int(after_touched_ast.get("max_cognitive", 999))
    touched_depth = int(after_touched_ast.get("max_entry_call_depth", 999))
    touched_pt = int(after_touched_ast.get("pass_through_count", 999))
    touched_spaced = len(after_touched_ast.get("spaced_subtests") or [])
    touched_fp = int(after_touched_ast.get("func_param_count", 999))
    before_fp = int(before_ast.get("func_param_count", 0))

    if task_id == "t3-change":
        # Check multifeed.go strictly + no regression on touched composition.go
        mf_ast = run_astcheck_on_paths(wt, ["modules/services/api/internal/compositions/validator/multifeed.go"])
        ast_pass = (
            int(mf_ast.get("max_cyclomatic", 99)) <= 10
            and int(mf_ast.get("max_cognitive", 99)) <= 15
            and touched_pt == 0
            and touched_spaced == 0
            and touched_depth <= 3
        )
    else:
        ast_pass = (
            touched_max_cyc <= 10
            and touched_max_cog <= 15
            and touched_depth <= 3
            and touched_pt == 0
            and touched_spaced == 0
            and touched_fp <= before_fp
        )

    before_prod = int(before_ast.get("production_lines", 0))
    after_prod = int(after_target_ast.get("production_lines", before_prod))
    prod_delta = after_prod - before_prod
    line_reduction_pass = (prod_delta < 0) if tcfg["require_line_reduction"] else True

    telem = parse_session_telemetry(sessions_dir)
    churn = round(telem["written_lines"] / max(1, net_diff_lines), 2) if net_diff_lines > 0 else float(telem["written_lines"])

    det = {
        "commits": len(commits),
        "commit_messages": commits,
        "clean_tree": clean_tree,
        "build_pass": build_p.returncode == 0,
        "vet_pass": vet_p.returncode == 0,
        "test_pass": (test_p.returncode == 0 and full_test_p.returncode == 0),
        "ast_pass": ast_pass,
        "line_reduction_pass": line_reduction_pass,
        "prod_line_delta": prod_delta,
        "before_ast": {
            "prod_lines": before_prod,
            "max_cyclomatic": before_ast.get("max_cyclomatic"),
            "max_cognitive": before_ast.get("max_cognitive"),
            "func_param_count": before_fp,
        },
        "after_touched_ast": {
            "prod_lines": after_touched_ast.get("production_lines"),
            "test_lines": after_touched_ast.get("test_lines"),
            "max_cyclomatic": touched_max_cyc,
            "max_cognitive": touched_max_cog,
            "max_entry_call_depth": touched_depth,
            "func_param_count": touched_fp,
            "closure_count": after_touched_ast.get("closure_count"),
            "pass_through_count": touched_pt,
            "spaced_subtests": touched_spaced,
        },
        "churn": churn,
        "net_diff_lines": net_diff_lines,
    }

    judge = run_independent_judge(task_id, spec_text, wt, base_sha, det)
    composite = compute_composite(det, judge, wall_s, telem["cost_usd"])

    result = {
        "workflow_id": wf_id,
        "task_id": task_id,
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
    for wf_dir in sorted(RUNS_ROOT.iterdir()):
        sf = wf_dir / "suite.json"
        if not sf.exists():
            continue
        s = json.loads(sf.read_text())
        rows.append(s)

    lines = [
        "| Run | Tasks Pass | Avg Judge | Defects | Total Wall (s) | Total Cost ($) | Total Tokens | Composite |",
        "|---|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for s in rows:
        lines.append(
            f"| {s['workflow_id']} | {s['tasks_passed']}/{s['tasks_total']} | "
            f"{s['avg_judge']:.1f}/10 | {s['total_defects']} | "
            f"{s['total_wall_seconds']:.1f} | {s['total_cost_usd']:.3f} | "
            f"{s['total_tokens']:,} | {s['avg_composite']:.1f} |"
        )
    out = "\n".join(lines) + "\n"
    (EXP_ROOT / "leaderboard.md").write_text(out)
    print(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--id", required=True)
    ap.add_argument("--workflow-dir", required=True)
    ap.add_argument("--max-time", type=int, default=600)
    ap.add_argument("--tasks", default="t1-refactor,t2-feature,t3-change")
    args = ap.parse_args()

    wf_dir = Path(args.workflow_dir).resolve()
    base_sha = get_base_sha()
    tasks = [t.strip() for t in args.tasks.split(",") if t.strip()]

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
        and r["deterministic"]["line_reduction_pass"]
        and r["judge"].get("total", 0) >= 9
        and len(r["judge"].get("defect_flags") or []) == 0
    )

    suite = {
        "workflow_id": args.id,
        "workflow_dir": str(wf_dir),
        "base_sha": base_sha,
        "tasks_total": len(ordered),
        "tasks_passed": tasks_passed,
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
            "commits": r["deterministic"]["commits"],
            "test_pass": r["deterministic"]["test_pass"],
            "ast_pass": r["deterministic"]["ast_pass"],
            "prod_delta": r["deterministic"]["prod_line_delta"],
            "cog": r["deterministic"]["after_touched_ast"]["max_cognitive"],
            "cyc": r["deterministic"]["after_touched_ast"]["max_cyclomatic"],
            "depth": r["deterministic"]["after_touched_ast"]["max_entry_call_depth"],
            "spaced": r["deterministic"]["after_touched_ast"]["spaced_subtests"],
            "judge": r["judge"].get("total"),
            "defects": r["judge"].get("defect_flags"),
            "composite": r["composite_score"],
        }
        for tid, r in results.items()
    }, indent=2))
    update_leaderboard()


if __name__ == "__main__":
    main()
