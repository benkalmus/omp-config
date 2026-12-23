#!/usr/bin/env python3
"""Blinded head-to-head code quality shootout: Mid-Low Tier vs Frontier diffs.

Uses TWO frontier judges across families:
  1. github-copilot/claude-opus-5.5-1m (high)
  2. github-copilot/gemini-4-carbon-1m (high)

Randomizes Candidate A / Candidate B assignment deterministically per (task, judge)
and reports unblinded win/tie/loss + concrete code-quality comparison.
"""

import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
ROUND1_TASKS_DIR = REPO_ROOT / "experiments/metis/tasks"
ROUND2_TASKS_DIR = REPO_ROOT / "experiments/metis-arch/tasks"

FRONTIER_JUDGES = [
    ("claude-opus-5.5", "github-copilot/claude-opus-5.5-1m", "high"),
    ("gemini-4-carbon", "github-copilot/gemini-4-carbon-1m", "high"),
]


def run_cmd(cmd, cwd=None, env=None, timeout=240):
    return subprocess.run(
        cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=timeout
    )


def get_worktree_diff(wt: Path, base_sha: str) -> tuple[str, str]:
    commits = int(run_cmd(["git", "-C", str(wt), "rev-list", "--count", f"{base_sha}..HEAD"]).stdout.strip())
    clean = run_cmd(["git", "-C", str(wt), "status", "--porcelain"]).stdout.strip() == ""
    if commits < 1 or not clean:
        raise ValueError(f"invalid candidate worktree {wt}: commits={commits}, clean_tree={clean}")
    stat = run_cmd(["git", "-C", str(wt), "diff", "--stat", f"{base_sha}..HEAD"]).stdout
    diff = run_cmd(["git", "-C", str(wt), "diff", f"{base_sha}..HEAD"]).stdout
    if len(diff) > 120000:
        diff = diff[:120000] + "\n... [truncated at 120KB] ...\n"
    return stat, diff


def invoke_judge(model: str, thinking: str, prompt: str) -> dict:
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
            "--model", model, "--thinking", thinking,
            prompt,
        ]
        out = ""
        for attempt in range(2):
            p = run_cmd(cmd, env=env, timeout=240)
            out = p.stdout.strip()
            if "not found" in out and attempt == 0:
                time.sleep(5)
                continue
            break
        m = re.search(r"\{[\s\S]*\}", out)
        if not m:
            return {"winner": "error", "rationale": out[:300]}
        try:
            return json.loads(m.group(0))
        except json.JSONDecodeError:
            return {"winner": "error", "rationale": out[:300]}


def resolve_base_sha(run_id: str, suite: str, is_frontier: bool, task_id: str) -> str:
    if not is_frontier:
        s = REPO_ROOT / "experiments/metis-tier/runs" / run_id / "summary.json"
        return json.loads(s.read_text())["base_sha"]
    if suite == "round1":
        p = REPO_ROOT / "experiments/metis-tier/runs/frontier-m5-claude" / f"{task_id}.json"
        return json.loads(p.read_text())["base_sha"]
    s = REPO_ROOT / "experiments/metis-arch/runs" / run_id / "suite.json"
    return json.loads(s.read_text())["base_sha"]


def compare_task(
    suite: str, task_id: str, mid_wt: Path, mid_base: str, frontier_wt: Path, frontier_base: str
) -> dict:
    spec_dir = ROUND1_TASKS_DIR if suite == "round1" else ROUND2_TASKS_DIR
    spec = (spec_dir / f"{task_id}.md").read_text()
    mid_stat, mid_diff = get_worktree_diff(mid_wt, mid_base)
    fr_stat, fr_diff = get_worktree_diff(frontier_wt, frontier_base)

    verdicts = []
    for judge_label, model, thinking in FRONTIER_JUDGES:
        # Deterministic per-(task, judge) flip so Candidate A isn't always mid
        h = int(hashlib.sha256(f"{task_id}:{judge_label}".encode()).hexdigest(), 16)
        mid_is_a = (h % 2) == 0
        if mid_is_a:
            a_stat, a_diff = mid_stat, mid_diff
            b_stat, b_diff = fr_stat, fr_diff
            map_win = {"A": "mid", "B": "frontier", "tie": "tie"}
        else:
            a_stat, a_diff = fr_stat, fr_diff
            b_stat, b_diff = mid_stat, mid_diff
            map_win = {"A": "frontier", "B": "mid", "tie": "tie"}

        prompt = f"""You are a strict principal Go architect performing a BLINDED head-to-head code review.
Compare Candidate A and Candidate B on the exact same task specification.
Do NOT run commands or edit files. Return ONLY valid JSON (no markdown fences).

Evaluate on:
1. Behavioral fidelity & edge-case correctness (preserving all contracts/errors)
2. Design-by-subtraction & Go idioms (flat, minimal, zero speculative wrappers or mode flags)
3. Test quality & falsifiability (table-driven, dash-case, exact assertions, no copy-paste bloat)
4. Maintainability & cleanliness (no line-golfing, no unrelated churn)

## Task Specification
{spec}

## Candidate A — Diff Stat
{a_stat}
## Candidate A — Git Diff
```diff
{a_diff}
```

## Candidate B — Diff Stat
{b_stat}
## Candidate B — Git Diff
```diff
{b_diff}
```

Output ONLY JSON:
{{
  "winner": "A" | "B" | "tie",
  "score_a": 0,
  "score_b": 0,
  "margin": "clear" | "slight" | "none",
  "rationale": "2-3 concrete sentences citing specific symbols/lines in A and B"
}}
(score_a and score_b are 0..10 overall engineering quality scores.)
"""
        raw = invoke_judge(model, thinking, prompt)
        raw_winner = raw.get("winner", "error")
        unblinded = map_win.get(raw_winner, "error")
        mid_score = raw.get("score_a") if mid_is_a else raw.get("score_b")
        fr_score = raw.get("score_b") if mid_is_a else raw.get("score_a")
        verdicts.append({
            "judge": judge_label,
            "mid_was": "A" if mid_is_a else "B",
            "winner": unblinded,
            "margin": raw.get("margin", ""),
            "mid_score": mid_score,
            "frontier_score": fr_score,
            "rationale": raw.get("rationale", ""),
        })

    return {"task_id": task_id, "verdicts": verdicts}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--suite", choices=["round1", "round2"], required=True)
    ap.add_argument("--mid-id", required=True, help="e.g. c1, c2, r2-c1")
    ap.add_argument("--frontier-id", default=None, help="default: m5 for round1, a3 for round2")
    ap.add_argument("--tasks", default=None, help="optional comma-separated task IDs")
    ap.add_argument("--out", type=Path, default=None)
    args = ap.parse_args()

    if args.suite == "round1":
        tasks = ["t1-refactor", "t2-feature", "t3-change"]
        fr_id = args.frontier_id or "m5"
        fr_root = Path("/tmp/omp-metis-bench/worktrees")
    else:
        tasks = ["a1-cross-pkg-subtraction", "a2-source-dispatch-design", "a3-open-api-feature"]
        fr_id = args.frontier_id or "a3"
        fr_root = Path("/tmp/omp-metis-arch/worktrees")
    if args.tasks:
        tasks = [t.strip() for t in args.tasks.split(",") if t.strip()]

    mid_root = Path("/tmp/omp-metis-tier/worktrees")
    def run_one(tid: str) -> dict:
        mid_wt = mid_root / f"{args.mid_id}-{tid}"
        fr_wt = fr_root / f"{fr_id}-{tid}"
        if not mid_wt.exists() or not fr_wt.exists():
            return {"task_id": tid, "error": f"missing worktree: {mid_wt} or {fr_wt}"}
        mid_base = resolve_base_sha(args.mid_id, args.suite, False, tid)
        fr_base = resolve_base_sha(fr_id, args.suite, True, tid)
        return compare_task(args.suite, tid, mid_wt, mid_base, fr_wt, fr_base)

    results = []
    wins = {"mid": 0, "frontier": 0, "tie": 0, "error": 0}
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(tasks)) as ex:
        for res in ex.map(run_one, tasks):
            for v in res.get("verdicts") or []:
                wins[v["winner"]] = wins.get(v["winner"], 0) + 1
            results.append(res)

    payload = {
        "suite": args.suite,
        "mid_id": args.mid_id,
        "frontier_id": fr_id,
        "tally": wins,
        "tasks": results,
    }
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(payload, indent=2))
    print(json.dumps(payload, indent=2))


if __name__ == "__main__":
    main()
