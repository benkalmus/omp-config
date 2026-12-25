#!/usr/bin/env python3
"""Benchmark suite runner and position-swapped blinded A/B judge built on tools/gobench/evaluate.py."""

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

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))
import evaluate as gobench  # noqa: E402

SKIP_AGENT_COPY = {
    "agent.db",
    "agent.db-shm",
    "agent.db-wal",
    "models.yml",
    "models.db",
    "config.yml.lock",
    "sessions",
}

DEFAULT_JUDGE_MODEL = "github-copilot/claude-fable-5.2"
DEFAULT_JUDGE_THINKING = "high"


def run_cmd(cmd, cwd=None, env=None, timeout=180):
    try:
        p = subprocess.run(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=timeout)
        return p.returncode, p.stdout
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout or ""
        if isinstance(out, bytes):
            out = out.decode(errors="replace")
        return 124, out + f"\nTIMEOUT after {timeout}s\n"


def parse_telemetry(sessions_dir):
    turns, tokens, cost = 0, 0, 0.0
    models = {}
    for jf in sorted(Path(sessions_dir).rglob("*.jsonl")):
        is_adv = "__advisor" in jf.name
        for line in jf.read_text(errors="replace").splitlines():
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            msg = obj.get("message") if isinstance(obj, dict) else None
            if not isinstance(msg, dict) or msg.get("role") != "assistant":
                continue
            if not is_adv:
                turns += 1
            m = msg.get("model") or "unknown"
            models[m] = models.get(m, 0) + 1
            u = msg.get("usage") or {}
            tokens += sum(int(u.get(k, 0) or 0) for k in ("input", "output", "cacheRead", "cacheWrite"))
            cost += float((u.get("cost") or {}).get("total", 0.0) or 0.0)
    return {"primary_turns": turns, "total_tokens": tokens, "total_cost_usd": round(cost, 4), "models_used": models}


def prepare_agent_dir(agent_root, run_key, workflow_src):
    agent_root = Path(agent_root)
    agent_root.mkdir(parents=True, exist_ok=True)
    adir = agent_root / run_key
    if adir.exists():
        shutil.rmtree(adir)
    adir.mkdir(parents=True)
    live = Path.home() / ".omp/agent"
    for name in ("agent.db", "models.yml"):
        if (live / name).exists():
            os.symlink(live / name, adir / name)
    if (live / "models.db").exists():
        shutil.copy2(live / "models.db", adir / "models.db")
    for item in Path(workflow_src).iterdir():
        if item.name in SKIP_AGENT_COPY:
            continue
        dst = adir / item.name
        if item.is_dir():
            shutil.copytree(item, dst)
        else:
            shutil.copy2(item, dst)
    return adir


def prepare_worktree(repo, worktree_root, run_key, base_sha):
    worktree_root = Path(worktree_root)
    worktree_root.mkdir(parents=True, exist_ok=True)
    wt = worktree_root / run_key
    branch = f"exp/bench-{run_key}"
    run_cmd(["git", "-C", str(repo), "worktree", "remove", "--force", str(wt)])
    if wt.exists():
        shutil.rmtree(wt)
    run_cmd(["git", "-C", str(repo), "branch", "-D", branch])
    rc, out = run_cmd(["git", "-C", str(repo), "worktree", "add", "-b", branch, str(wt), base_sha])
    if rc != 0:
        raise RuntimeError(f"worktree add failed: {out}")
    return wt, branch


def cleanup_worktree(repo, wt, branch):
    run_cmd(["git", "-C", str(repo), "worktree", "remove", "--force", str(wt)])
    if Path(wt).exists():
        shutil.rmtree(wt, ignore_errors=True)
    run_cmd(["git", "-C", str(repo), "branch", "-D", branch])


def objective_facts_for_judge(det):
    """Return objective test/coverage/hygiene facts without leaking model identity or soft simplification flags."""
    gates = det.get("gates") or {}
    return {
        "build_pass": bool(gates.get("build_pass")),
        "vet_pass": bool(gates.get("vet_pass")),
        "test_pass": bool(gates.get("test_pass")),
        "coverage_pass": bool(gates.get("coverage_pass")),
        "coverage_total": det.get("coverage_total"),
        "base_coverage_total": det.get("base_coverage_total"),
        "commits": det.get("commits", 0),
        "clean_tree": bool(det.get("clean_tree")),
        "hygiene_findings": det.get("hygiene_findings") or [],
        "combined_delta": det.get("combined_delta") or {},
    }


def aggregate_swapped_verdict(pass1_winner, pass2_winner):
    """Aggregate blinded A/B pass1 (A=mid, B=frontier) and pass2 (A=frontier, B=mid) into an order-consistent verdict."""
    p1 = (pass1_winner or "ERROR").upper()
    p2 = (pass2_winner or "ERROR").upper()
    if p1 not in ("A", "B", "TIE") or p2 not in ("A", "B", "TIE"):
        return "ERROR"
    # Map each pass to who won in semantic terms: MID, FRONTIER, or TIE.
    sem1 = "MID" if p1 == "A" else ("FRONTIER" if p1 == "B" else "TIE")
    sem2 = "FRONTIER" if p2 == "A" else ("MID" if p2 == "B" else "TIE")
    if sem1 == "MID" and sem2 == "MID":
        return "MID_WIN"
    if sem1 == "FRONTIER" and sem2 == "FRONTIER":
        return "FRONTIER_WIN"
    if sem1 == "MID" and sem2 == "TIE":
        return "MID_WIN"
    if sem2 == "MID" and sem1 == "TIE":
        return "MID_WIN"
    if sem1 == "FRONTIER" and sem2 == "TIE":
        return "FRONTIER_WIN"
    if sem2 == "FRONTIER" and sem1 == "TIE":
        return "FRONTIER_WIN"
    return "TIE"


def _invoke_blinded_ab(task_id, spec_text, diff_a, facts_a, diff_b, facts_b, judge_model, judge_thinking):
    prompt = f"""You are a strict, independent principal Go software architect.
Compare Candidate A and Candidate B on task `{task_id}` strictly from the evidence below.
Do NOT guess model identities. Judge purely on:
1. Behavioral fidelity & spec completeness (all requirements, edge cases, error handling, commit completeness)
2. Design-by-subtraction & package boundaries (one owner per concern, no duplicated loops/write-backs, minimal clean API)
3. Go code simplicity & clarity (flat structure, no over-slicing, no mode flags/sentinel strings)
4. Test quality & falsifiability (table-driven, dash-case subtests, exact assertions, failure paths covered)

## Task Specification
{spec_text}

## Candidate A Objective Checks
{json.dumps(facts_a, indent=2)}

## Candidate A Diff
```diff
{(diff_a or "(empty diff)")[:85000]}
```

## Candidate B Objective Checks
{json.dumps(facts_b, indent=2)}

## Candidate B Diff
```diff
{(diff_b or "(empty diff)")[:85000]}
```

Return ONLY a single valid JSON object (no markdown fences):
{{
  "winner": "A" | "B" | "TIE",
  "margin": "clear" | "slight" | "even",
  "a_score": 0,
  "b_score": 0,
  "a_gaps": ["concise concrete gap in A citing file/symbol"],
  "b_gaps": ["concise concrete gap in B citing file/symbol"],
  "rationale": "2-3 concrete sentences explaining the verdict"
}}
"""
    with tempfile.TemporaryDirectory() as jdir:
        live = Path.home() / ".omp/agent"
        for name in ("agent.db", "models.yml"):
            if (live / name).exists():
                os.symlink(live / name, Path(jdir) / name)
        if (live / "models.db").exists():
            shutil.copy2(live / "models.db", Path(jdir) / "models.db")
        pfile = Path(jdir) / "prompt.md"
        pfile.write_text(prompt)
        env = os.environ.copy()
        env["PI_CODING_AGENT_DIR"] = jdir
        rc, out = run_cmd([
            "omp", "-p", "--no-session", "--no-title", "--no-tools",
            "--model", judge_model, "--thinking", judge_thinking, f"@{pfile}",
        ], env=env, timeout=240)
    if rc != 0:
        return {"winner": "ERROR", "margin": "even", "error": out[:300]}
    raw = out.strip()
    if "```json" in raw:
        raw = raw.split("```json", 1)[1].split("```", 1)[0]
    elif "```" in raw:
        raw = raw.split("```", 1)[1].split("```", 1)[0]
    m = re.search(r"\{[\s\S]*\}", raw)
    if not m:
        return {"winner": "ERROR", "margin": "even", "error": out[:300]}
    try:
        return json.loads(m.group(0))
    except json.JSONDecodeError:
        return {"winner": "ERROR", "margin": "even", "error": out[:300]}


def compare_pair(task_id, spec_text, mid_diff, mid_det, frontier_diff, frontier_det, judge_model=DEFAULT_JUDGE_MODEL, judge_thinking=DEFAULT_JUDGE_THINKING):
    """Run position-swapped blinded A/B comparison between mid-tier and frontier diffs."""
    mid_facts = objective_facts_for_judge(mid_det)
    fr_facts = objective_facts_for_judge(frontier_det)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        f1 = ex.submit(_invoke_blinded_ab, task_id, spec_text, mid_diff, mid_facts, frontier_diff, fr_facts, judge_model, judge_thinking)
        f2 = ex.submit(_invoke_blinded_ab, task_id, spec_text, frontier_diff, fr_facts, mid_diff, mid_facts, judge_model, judge_thinking)
        p1, p2 = f1.result(), f2.result()
    verdict = aggregate_swapped_verdict(p1.get("winner"), p2.get("winner"))
    mid_gaps = list(dict.fromkeys((p1.get("a_gaps") or []) + (p2.get("b_gaps") or [])))
    frontier_gaps = list(dict.fromkeys((p1.get("b_gaps") or []) + (p2.get("a_gaps") or [])))
    return {
        "task_id": task_id,
        "verdict": verdict,
        "pass1_mid_as_A": p1,
        "pass2_frontier_as_A": p2,
        "mid_gaps": mid_gaps,
        "frontier_gaps": frontier_gaps,
    }


def run_candidate_task(repo, out_root, workflow_src, cand_key, cand_cfg, task_id, spec_path, manifest_path, base_cov, max_time=720, keep_worktree=False):
    out_root = Path(out_root)
    manifest = gobench.load_manifest(manifest_path)
    base_sha = manifest["base_sha"]

    run_dir = out_root / "runs" / cand_key / task_id
    if run_dir.exists():
        shutil.rmtree(run_dir)
    run_dir.mkdir(parents=True)
    sessions_dir = run_dir / "sessions"
    sessions_dir.mkdir()

    run_key = f"{cand_key}-{task_id}-{int(time.time())}"
    wt, branch = prepare_worktree(repo, out_root / "worktrees", run_key, base_sha)
    adir = prepare_agent_dir(out_root / "agents", run_key, workflow_src)

    spec_text = Path(spec_path).read_text()
    prompt = (
        "You are running in autonomous headless mode (all user questions, design choices, and plan approvals are pre-granted). "
        "Execute the task below end-to-end, verify everything cleanly, and commit one clean atomic commit locally.\n\n"
        + spec_text
    )
    env = os.environ.copy()
    env["PI_CODING_AGENT_DIR"] = str(adir)

    try:
        t0 = time.monotonic()
        rc, stdout = run_cmd([
            "omp", "-p", "--cwd", str(wt), "--session-dir", str(sessions_dir),
            "--auto-approve", "--wait-async", "--max-time", str(max_time),
            "--no-title", "--no-judge", "--no-spotlight",
            "--model", cand_cfg["model"], "--thinking", cand_cfg["thinking"], prompt,
        ], env=env, timeout=max_time + 90)
        wall_s = round(time.monotonic() - t0, 2)
        (run_dir / "stdout.log").write_text(stdout)

        telemetry = parse_telemetry(sessions_dir)
        commits = int((run_cmd(["git", "-C", str(wt), "rev-list", "--count", f"{base_sha}..HEAD"])[1]).strip() or "0")
        status_out = run_cmd(["git", "-C", str(wt), "status", "--porcelain"])[1]
        clean_tree = status_out.strip() == ""
        head_sha = (run_cmd(["git", "-C", str(wt), "rev-parse", "HEAD"])[1]).strip()
        diff_text = run_cmd(["git", "-C", str(wt), "diff", f"{base_sha}..HEAD"])[1]
        (run_dir / "candidate.diff").write_text(diff_text)

        # Snapshot uncommitted/untracked changes in the disposable worktree so metrics & diffs stay auditable,
        # while preserving original commits/clean_tree so complete stays False.
        eval_sha = head_sha
        if not clean_tree:
            (run_dir / "status.txt").write_text(status_out)
            run_cmd(["git", "-C", str(wt), "add", "-A"])
            snap_rc, _ = run_cmd(["git", "-C", str(wt), "commit", "--no-verify", "-m", "gobench: dirty working-tree snapshot"])
            if snap_rc == 0:
                eval_sha = (run_cmd(["git", "-C", str(wt), "rev-parse", "HEAD"])[1]).strip()
                wt_diff = run_cmd(["git", "-C", str(wt), "diff", f"{base_sha}..{eval_sha}"])[1]
            else:
                wt_diff = run_cmd(["git", "-C", str(wt), "diff", base_sha])[1]
            (run_dir / "working_tree.diff").write_text(wt_diff)

        det = gobench.evaluate_revision(repo, manifest, head_rev=eval_sha, base_coverage=base_cov)
        det["commits"] = commits
        det["clean_tree"] = clean_tree
        det["exit_code"] = rc
        det["complete"] = bool(det["passed"] and commits >= 1 and clean_tree and rc == 0)
    finally:
        if not keep_worktree:
            cleanup_worktree(repo, wt, branch)

    res = {
        "candidate": cand_key,
        "model": cand_cfg["model"],
        "thinking": cand_cfg["thinking"],
        "task_id": task_id,
        "wall_s": wall_s,
        "telemetry": telemetry,
        "det": det,
    }
    (run_dir / "result.json").write_text(json.dumps(res, indent=2))
    print(
        f"[DONE] {cand_key} / {task_id}: complete={det['complete']} passed={det['passed']} "
        f"commits={commits} clean={clean_tree} cov={det['coverage_total']}% "
        f"delta={det.get('combined_delta')} hygiene={det['hygiene_findings']} wall={wall_s}s cost=${telemetry['total_cost_usd']}",
        flush=True,
    )
    return res


def cmd_run(args):
    cfg = json.loads(Path(args.config).read_text())
    repo = Path(cfg["repo"])
    out_root = Path(args.out)
    raw_workflow = Path(args.workflow or cfg["workflow"])
    out_root.mkdir(parents=True, exist_ok=True)
    # Snapshot workflow once before dispatching jobs so queued tasks never observe mid-run edits.
    workflow_src = out_root / "workflow"
    if workflow_src.exists():
        shutil.rmtree(workflow_src)
    workflow_src.mkdir(parents=True)
    for item in raw_workflow.iterdir():
        if item.name in SKIP_AGENT_COPY:
            continue
        dst = workflow_src / item.name
        if item.is_dir():
            shutil.copytree(item, dst)
        else:
            shutil.copy2(item, dst)

    selected_cands = args.candidates.split(",") if args.candidates else list(cfg["candidates"].keys())
    selected_tasks = args.tasks.split(",") if args.tasks else list(cfg["tasks"].keys())

    # Cache base coverages per out_root so iterative rounds skip redundant base runs.
    cov_cache_path = out_root / "base_coverages.json"
    base_covs = json.loads(cov_cache_path.read_text()) if cov_cache_path.exists() else {}
    for task_id in selected_tasks:
        if task_id not in base_covs:
            m = gobench.load_manifest(cfg["tasks"][task_id]["manifest"])
            print(f"Measuring pinned-base coverage for {task_id}...", flush=True)
            base_covs[task_id] = gobench.measure_base_coverage(repo, m["base_sha"], m["commands"]["test"])
            cov_cache_path.write_text(json.dumps(base_covs, indent=2))
        print(f"  {task_id} base coverage = {base_covs[task_id]}%", flush=True)

    jobs = [(c, t) for t in selected_tasks for c in selected_cands]
    results = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = [
            ex.submit(
                run_candidate_task,
                repo, out_root, workflow_src, c, cfg["candidates"][c],
                t, cfg["tasks"][t]["spec"], cfg["tasks"][t]["manifest"],
                base_covs[t], max_time=args.max_time, keep_worktree=args.keep_worktrees,
            )
            for c, t in jobs
        ]
        for f in concurrent.futures.as_completed(futs):
            results.append(f.result())

    results.sort(key=lambda r: (r["task_id"], r["candidate"]))
    summary_path = out_root / "summary.json"
    summary_path.write_text(json.dumps({"base_coverages": base_covs, "results": results}, indent=2))
    print(f"Summary written to {summary_path}", flush=True)


def read_run_diff(run_dir):
    """Return full working_tree.diff when dirty edits were snapshotted, otherwise committed candidate.diff."""
    wt = Path(run_dir) / "working_tree.diff"
    if wt.exists():
        wt_text = wt.read_text()
        if wt_text.strip():
            return wt_text
    cand = Path(run_dir) / "candidate.diff"
    return cand.read_text() if cand.exists() else ""


def cmd_compare(args):
    cfg = json.loads(Path(args.config).read_text())
    mid_root = Path(args.mid_root)
    fr_root = Path(args.frontier_root)
    selected_tasks = args.tasks.split(",") if args.tasks else list(cfg["tasks"].keys())

    comparisons = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(selected_tasks)) as ex:
        futs = []
        for task_id in selected_tasks:
            spec_text = Path(cfg["tasks"][task_id]["spec"]).read_text()
            mid_dir = mid_root / "runs" / args.mid / task_id
            fr_dir = fr_root / "runs" / args.frontier / task_id
            mid_res = json.loads((mid_dir / "result.json").read_text())
            fr_res = json.loads((fr_dir / "result.json").read_text())
            mid_diff = read_run_diff(mid_dir)
            fr_diff = read_run_diff(fr_dir)
            futs.append(ex.submit(
                compare_pair, task_id, spec_text,
                mid_diff, mid_res["det"], fr_diff, fr_res["det"],
                args.judge_model, args.judge_thinking,
            ))
        for f in concurrent.futures.as_completed(futs):
            comparisons.append(f.result())

    comparisons.sort(key=lambda c: c["task_id"])
    report = {
        "mid": args.mid,
        "frontier": args.frontier,
        "judge_model": args.judge_model,
        "judge_thinking": args.judge_thinking,
        "comparisons": comparisons,
    }
    if args.out:
        Path(args.out).write_text(json.dumps(report, indent=2))
    for c in comparisons:
        print(f"[A/B] {c['task_id']}: {args.mid} vs {args.frontier} => {c['verdict']} | mid_gaps={len(c['mid_gaps'])} frontier_gaps={len(c['frontier_gaps'])}", flush=True)
        for g in c["mid_gaps"][:3]:
            print(f"   - mid gap: {g}", flush=True)


def main():
    p = argparse.ArgumentParser(description="gobench suite runner and position-swapped blinded A/B judge")
    sub = p.add_subparsers(dest="cmd", required=True)

    r = sub.add_parser("run", help="Run candidate(s) across task(s)")
    r.add_argument("--config", required=True)
    r.add_argument("--out", required=True)
    r.add_argument("--workflow", default=None)
    r.add_argument("--candidates", default=None)
    r.add_argument("--tasks", default=None)
    r.add_argument("--workers", type=int, default=3)
    r.add_argument("--max-time", type=int, default=720)
    r.add_argument("--keep-worktrees", action="store_true")
    r.set_defaults(func=cmd_run)

    c = sub.add_parser("compare", help="Run position-swapped blinded A/B judge (mid vs frontier)")
    c.add_argument("--config", required=True)
    c.add_argument("--mid-root", required=True)
    c.add_argument("--mid", required=True)
    c.add_argument("--frontier-root", required=True)
    c.add_argument("--frontier", required=True)
    c.add_argument("--tasks", default=None)
    c.add_argument("--judge-model", default=DEFAULT_JUDGE_MODEL)
    c.add_argument("--judge-thinking", default=DEFAULT_JUDGE_THINKING)
    c.add_argument("--out", default=None)
    c.set_defaults(func=cmd_compare)

    args = p.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
