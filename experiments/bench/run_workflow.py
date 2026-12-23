#!/usr/bin/env python3
"""Run one omp workflow candidate in an isolated git worktree and agent dir.

Usage:
  run_workflow.py --id v0 --wave 0 --workflow-dir experiments/workflows/v0 --hypothesis "..." [--max-time 720] [--extra-args "..."]
"""

import argparse
import json
import os
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path

CLI_REPO = Path("/Users/ben.kalmus/work/cli")
WORKTREE_ROOT = Path("/tmp/omp-cli-bench/worktrees")
AGENT_ROOT = Path("/tmp/omp-cli-bench/agents")
RUNS_ROOT = Path(__file__).resolve().parent.parent / "runs"
TASK_PROMPT_PATH = Path(__file__).resolve().parent / "TASK_PROMPT.md"
SCORE_SCRIPT = Path(__file__).resolve().parent / "score_run.py"
BASE_REF = "feat/compo-interactive-plus"


def run_cmd(cmd, cwd=None, check=True):
    p = subprocess.run(cmd, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if check and p.returncode != 0:
        raise RuntimeError(f"cmd failed ({p.returncode}): {' '.join(cmd)}\n{p.stdout}")
    return p


def prepare_worktree(wf_id: str) -> Path:
    WORKTREE_ROOT.mkdir(parents=True, exist_ok=True)
    wt = WORKTREE_ROOT / wf_id
    branch = f"exp/indices-wf-{wf_id}"

    # Remove prior worktree/branch if re-running same id
    run_cmd(["git", "-C", str(CLI_REPO), "worktree", "remove", "--force", str(wt)], check=False)
    if wt.exists():
        shutil.rmtree(wt)
    run_cmd(["git", "-C", str(CLI_REPO), "branch", "-D", branch], check=False)

    run_cmd([
        "git", "-C", str(CLI_REPO), "worktree", "add",
        "-b", branch, str(wt), BASE_REF,
    ])
    return wt


def prepare_agent_dir(wf_id: str, workflow_dir: Path) -> Path:
    AGENT_ROOT.mkdir(parents=True, exist_ok=True)
    adir = AGENT_ROOT / wf_id
    if adir.exists():
        shutil.rmtree(adir)
    adir.mkdir(parents=True)

    # Symlink live auth DB and models.yml read-only-style so providers work without copying secrets
    live = Path.home() / ".omp" / "agent"
    os.symlink(live / "agent.db", adir / "agent.db")
    os.symlink(live / "models.yml", adir / "models.yml")

    # Copy all workflow config files (config.yml, RULES.md, APPEND_SYSTEM.md, WATCHDOG.*, agents/, skills/)
    for item in workflow_dir.iterdir():
        if item.name in ("workflow.json", "README.md"):
            continue
        dst = adir / item.name
        if item.is_dir():
            shutil.copytree(item, dst)
        else:
            shutil.copy2(item, dst)
    return adir


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--id", required=True)
    ap.add_argument("--wave", type=int, required=True)
    ap.add_argument("--workflow-dir", required=True)
    ap.add_argument("--hypothesis", default="")
    ap.add_argument("--max-time", type=int, default=600)
    ap.add_argument("--judge", action="store_true")
    args = ap.parse_args()

    wf_dir = Path(args.workflow_dir).resolve()
    wf_cfg = {}
    wf_json = wf_dir / "workflow.json"
    if wf_json.exists():
        wf_cfg = json.loads(wf_json.read_text())

    hypothesis = args.hypothesis or wf_cfg.get("hypothesis", "")
    extra_cli_args = wf_cfg.get("cli_args", [])

    wt = prepare_worktree(args.id)
    adir = prepare_agent_dir(args.id, wf_dir)

    run_dir = RUNS_ROOT / args.id
    if run_dir.exists():
        shutil.rmtree(run_dir)
    sessions_dir = run_dir / "sessions"
    sessions_dir.mkdir(parents=True)

    prompt = TASK_PROMPT_PATH.read_text()
    cmd = [
        "omp",
        "-p",
        "--cwd", str(wt),
        "--session-dir", str(sessions_dir),
        "--auto-approve",
        "--wait-async",
        "--max-time", str(args.max_time),
        "--no-title",
    ] + extra_cli_args + [prompt]

    env = os.environ.copy()
    env["PI_CODING_AGENT_DIR"] = str(adir)

    t0 = time.monotonic()
    log_path = run_dir / "stdout.log"
    with open(log_path, "w") as lf:
        p = subprocess.run(cmd, stdout=lf, stderr=subprocess.STDOUT, env=env, timeout=args.max_time + 90)
    elapsed = round(time.monotonic() - t0, 2)

    meta = {
        "workflow_id": args.id,
        "wave": args.wave,
        "hypothesis": hypothesis,
        "workflow_dir": str(wf_dir),
        "worktree": str(wt),
        "branch": f"exp/indices-wf-{args.id}",
        "wall_seconds": elapsed,
        "exit_code": p.returncode,
        "cli_args": extra_cli_args,
    }
    (run_dir / "meta.json").write_text(json.dumps(meta, indent=2))

    # Score run
    score_cmd = [
        sys.executable, str(SCORE_SCRIPT), "score",
        "--run-dir", str(run_dir),
        "--worktree", str(wt),
        "--base", BASE_REF,
    ]
    if args.judge:
        score_cmd.append("--judge")
    sp = subprocess.run(score_cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    print(sp.stdout)
    if sp.returncode != 0:
        sys.exit(sp.returncode)


if __name__ == "__main__":
    main()
