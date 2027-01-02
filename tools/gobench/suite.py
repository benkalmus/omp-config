#!/usr/bin/env python3
"""Benchmark suite runner, rubric judge, and position-swapped A/B comparator emitting bench_run.v1 records."""

from __future__ import annotations

import argparse
import concurrent.futures
import itertools
import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
from tools.gobench import dataset as gobench_data
from tools.gobench import evaluate as gobench

PROMPTS_DIR = SCRIPT_DIR / "prompts"
BENCH_RUN_SCHEMA = "bench_run.v1"

SKIP_AGENT_COPY = {
    "agent.db",
    "agent.db-shm",
    "agent.db-wal",
    "models.yml",
    "models.db",
    "config.yml.lock",
    "sessions",
    "cache",
}

DEFAULT_JUDGE_MODEL = "github-copilot/claude-fable-5.2"
DEFAULT_JUDGE_THINKING = "high"
RUBRIC_KEYS = (
    "behavioral_fidelity",
    "boundary_ownership",
    "abstraction_restraint",
    "api_ergonomics",
    "test_quality",
    "minimalism_hygiene",
)


@dataclass(frozen=True)
class SuiteEnv:
    repo: Path
    out_root: Path
    workflow_src: Path
    max_time: int
    workers: int
    skip_existing: bool
    keep_worktree: bool
    judge_samples: int
    judge_cfg: tuple[str, str]
    astcheck_bin: str | None


@dataclass(frozen=True)
class RunJobSpec:
    suite: SuiteEnv
    candidate: str
    arm: str
    arm_cfg: dict[str, Any]
    task_id: str
    task_cfg: dict[str, Any]
    repeat: int
    base_cov: float | None


def run_cmd(
    cmd: list[str],
    cwd: Path | str | None = None,
    env: dict[str, str] | None = None,
    timeout: int = 180,
) -> tuple[int, str]:
    try:
        proc = subprocess.run(
            cmd,
            cwd=cwd,
            env=env,
            check=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=timeout,
        )
        return proc.returncode, proc.stdout
    except subprocess.TimeoutExpired as exc:
        raw = exc.stdout or ""
        out = raw.decode(errors="replace") if isinstance(raw, bytes) else raw
        return 124, out + f"\nTIMEOUT after {timeout}s\n"




def _update_hook_counters(text: str, role: str, counters: dict[str, int]) -> None:
    if "[quality-gate] Blocked git commit" in text:
        counters["gate_blocks"] += 1
    if role == "developer" and "[astcheck-guard]" in text:
        if "- FIX " in text:
            counters["guard_fires"] += 1
        if "- NOTE " in text:
            counters["guard_notes"] += 1
    if "[tool-loop-guard]" in text:
        counters["loop_trips"] += 1


def _record_assistant_usage(msg: dict[str, Any], is_adv: bool, counters: dict[str, Any]) -> None:
    counters["advisor_turns" if is_adv else "primary_turns"] += 1
    model = str(msg.get("model") or "unknown")
    counters["models_used"][model] = counters["models_used"].get(model, 0) + 1
    usage = msg.get("usage") or {}
    for key in ("input", "output", "cacheRead", "cacheWrite"):
        counters["total_tokens"] += int(usage.get(key) or 0)
    cost_obj = usage.get("cost") or {}
    counters["total_cost_usd"] += float(cost_obj.get("total") or 0.0)


def _accumulate_session_obj(obj: dict[str, Any], is_adv: bool, counters: dict[str, Any]) -> None:
    if obj.get("type") == "custom_message" and obj.get("customType") == "advisor":
        counters["advisor_notes"] += 1
        return
    msg = obj.get("message")
    if not isinstance(msg, dict):
        return
    role = str(msg.get("role") or "")
    if role in ("developer", "toolResult"):
        _update_hook_counters(gobench_data.extract_message_text(msg), role, counters)
    elif role == "assistant":
        _record_assistant_usage(msg, is_adv, counters)


def parse_telemetry(sessions_dir: Path | str) -> dict[str, Any]:
    counters: dict[str, Any] = {
        "primary_turns": 0,
        "advisor_turns": 0,
        "advisor_notes": 0,
        "gate_blocks": 0,
        "guard_fires": 0,
        "guard_notes": 0,
        "loop_trips": 0,
        "hook_timeouts": 0,
        "total_tokens": 0,
        "total_cost_usd": 0.0,
        "models_used": {},
    }
    for jf in sorted(Path(sessions_dir).rglob("*.jsonl")):
        if jf.name == "changes.jsonl":
            continue
        is_adv = "__advisor" in jf.name
        for _, obj in gobench_data.iter_jsonl_dicts(jf):
            _accumulate_session_obj(obj, is_adv, counters)
    counters["total_cost_usd"] = round(float(counters["total_cost_usd"]), 4)
    counters["advisor_ran"] = counters["advisor_turns"] > 0 or counters["advisor_notes"] > 0
    return counters


def prepare_agent_dir(agent_root: Path | str, run_key: str, workflow_src: Path | str) -> Path:
    root = Path(agent_root)
    root.mkdir(parents=True, exist_ok=True)
    adir = root / run_key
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


def prepare_worktree(repo: Path | str, worktree_root: Path | str, run_key: str, base_sha: str) -> tuple[Path, str]:
    root = Path(worktree_root)
    root.mkdir(parents=True, exist_ok=True)
    wt = root / run_key
    branch = f"exp/bench-{run_key}"
    run_cmd(["git", "-C", str(repo), "worktree", "remove", "--force", str(wt)])
    if wt.exists():
        shutil.rmtree(wt)
    run_cmd(["git", "-C", str(repo), "branch", "-D", branch])
    rc, out = run_cmd(["git", "-C", str(repo), "worktree", "add", "-b", branch, str(wt), base_sha])
    if rc != 0:
        raise RuntimeError(f"worktree add failed: {out}")
    return wt, branch


def cleanup_worktree(repo: Path | str, wt: Path | str, branch: str) -> None:
    run_cmd(["git", "-C", str(repo), "worktree", "remove", "--force", str(wt)])
    if Path(wt).exists():
        shutil.rmtree(wt, ignore_errors=True)
    run_cmd(["git", "-C", str(repo), "branch", "-D", branch])


def objective_facts_for_judge(det: dict[str, Any]) -> dict[str, Any]:
    """Return objective test, coverage, and hygiene facts without leaking model identity or soft simplification flags."""
    gates = det.get("gates") or {}
    return {
        "build_pass": bool(gates.get("build_pass")),
        "vet_pass": bool(gates.get("vet_pass")),
        "test_pass": bool(gates.get("test_pass")),
        "coverage_pass": bool(gates.get("coverage_pass")),
        "coverage_total": det.get("coverage_total"),
        "base_coverage_total": det.get("base_coverage_total"),
        "coverage_efficiency": det.get("coverage_efficiency") or {},
        "commits": det.get("commits", 0),
        "clean_tree": bool(det.get("clean_tree")),
        "hygiene_findings": det.get("hygiene_findings") or [],
        "blocking_rule_findings": det.get("blocking_rule_findings") or [],
        "similarity_advisories": det.get("similarity_advisories") or [],
        "combined_delta": det.get("combined_delta") or {},
    }


def _side_to_semantic(raw_winner: str | None, mid_is_a: bool) -> str | None:
    upper = (raw_winner or "ERROR").upper()
    if upper == "TIE":
        return "TIE"
    if upper not in ("A", "B"):
        return None
    picked_a = upper == "A"
    return "MID" if picked_a == mid_is_a else "FRONTIER"


def aggregate_swapped_verdict(pass1_winner: str | None, pass2_winner: str | None) -> str:
    """Aggregate blinded A/B pass1 (A=mid, B=frontier) and pass2 (A=frontier, B=mid) into an order-consistent verdict."""
    sem1 = _side_to_semantic(pass1_winner, mid_is_a=True)
    sem2 = _side_to_semantic(pass2_winner, mid_is_a=False)
    if sem1 is None or sem2 is None:
        return "ERROR"
    if sem1 == sem2:
        return f"{sem1}_WIN" if sem1 != "TIE" else "TIE"
    if "TIE" in (sem1, sem2):
        winner = sem2 if sem1 == "TIE" else sem1
        return f"{winner}_WIN"
    return "TIE"


def _run_judge_prompt(prompt: str, judge_model: str, judge_thinking: str) -> tuple[int, str]:
    with tempfile.TemporaryDirectory(prefix="gobench-judge-") as jdir:
        live = Path.home() / ".omp/agent"
        for name in ("agent.db", "models.yml"):
            if (live / name).exists():
                os.symlink(live / name, Path(jdir) / name)
        if (live / "models.db").exists():
            shutil.copy2(live / "models.db", Path(jdir) / "models.db")
        pfile = Path(jdir) / "prompt.md"
        pfile.write_text(prompt, encoding="utf-8")
        env = os.environ.copy()
        env["PI_CODING_AGENT_DIR"] = jdir
        cmd = [
            "omp", "-p", "--no-session", "--no-title", "--no-tools",
            "--model", judge_model, "--thinking", judge_thinking, f"@{pfile}",
        ]
        return run_cmd(cmd, env=env, timeout=240)


def _extract_json_dict(raw_out: str) -> dict[str, Any] | None:
    raw = raw_out.strip()
    if "```json" in raw:
        raw = raw.split("```json", 1)[1].split("```", 1)[0]
    elif "```" in raw:
        raw = raw.split("```", 1)[1].split("```", 1)[0]
    match = re.search(r"\{[\s\S]*\}", raw)
    if not match:
        return None
    try:
        parsed = json.loads(match.group(0))
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _invoke_blinded_ab(
    task_id: str,
    spec_text: str,
    pair_a: tuple[str, dict[str, Any]],
    pair_b: tuple[str, dict[str, Any]],
    judge_cfg: tuple[str, str],
) -> dict[str, Any]:
    template = (PROMPTS_DIR / "ab_judge.md").read_text(encoding="utf-8")
    prompt = template.format(
        task_id=task_id,
        spec_text=spec_text,
        facts_a=json.dumps(pair_a[1], indent=2),
        diff_a=(pair_a[0] or "(empty diff)")[:85000],
        facts_b=json.dumps(pair_b[1], indent=2),
        diff_b=(pair_b[0] or "(empty diff)")[:85000],
    )
    rc, out = _run_judge_prompt(prompt, judge_cfg[0], judge_cfg[1])
    parsed = _extract_json_dict(out) if rc == 0 else None
    if parsed is None:
        return {"winner": "ERROR", "margin": "even", "error": out[:300]}
    return parsed


def _aggregate_rubric_samples(valid_samples: list[dict[str, Any]]) -> dict[str, Any]:
    averaged = {
        key: round(statistics.mean(float(s.get(key) or 0.0) for s in valid_samples), 2)
        for key in RUBRIC_KEYS
    }
    flags: list[str] = []
    for sample in valid_samples:
        for flag in sample.get("defect_flags") or []:
            if str(flag) not in flags:
                flags.append(str(flag))
    return {
        **averaged,
        "total": round(sum(averaged.values()), 2),
        "samples": len(valid_samples),
        "defect_flags": flags,
        "summary": str(valid_samples[0].get("summary") or ""),
    }


def score_single_diff(
    task_name: str,
    spec_text: str,
    det: dict[str, Any],
    diff_text: str,
    judge_cfg: tuple[str, str] = (DEFAULT_JUDGE_MODEL, DEFAULT_JUDGE_THINKING),
    samples: int = 1,
) -> dict[str, Any]:
    """Score a single diff on the 6-dimension 0..12 rubric (None on judge failure or disabled judging)."""
    if not diff_text.strip():
        return {"total": 0.0, "defect_flags": ["empty_diff"], "summary": "No committed diff."}
    if samples <= 0:
        return {"total": None, "defect_flags": ["not_judged"], "summary": "Judging disabled (samples=0)."}
    template = (PROMPTS_DIR / "single_judge.md").read_text(encoding="utf-8")
    prompt = template.format(
        task_name=task_name,
        spec_text=spec_text,
        det_json=json.dumps(objective_facts_for_judge(det), indent=2),
        ctx_section="",
        diff_slice=diff_text[:85000],
    )
    valid_samples: list[dict[str, Any]] = []
    for _ in range(samples):
        rc, out = _run_judge_prompt(prompt, judge_cfg[0], judge_cfg[1])
        parsed = _extract_json_dict(out) if rc == 0 else None
        if parsed is not None:
            valid_samples.append(parsed)
    if not valid_samples:
        return {"total": None, "defect_flags": ["judge_error"], "summary": "Judge returned no valid JSON."}
    return _aggregate_rubric_samples(valid_samples)


def run_timed_out(res: dict[str, Any], max_time_override: float | None = None) -> bool:
    """Return True when a benchmark run was truncated by an agent or scorer timeout."""
    det = res.get("det") or {}
    if det.get("exit_code") == 124 or det.get("scorer_timeout") or res.get("timed_out"):
        return True
    max_time = res.get("max_time") if res.get("max_time") is not None else max_time_override
    wall_s = res.get("wall_s")
    return bool(not det.get("complete") and max_time and wall_s and float(wall_s) >= float(max_time))


def _consensus_verdict(verdicts: list[str]) -> str:
    valid = [v for v in verdicts if v != "ERROR"]
    if not valid:
        return "ERROR"
    mid_wins = valid.count("MID_WIN")
    fr_wins = valid.count("FRONTIER_WIN")
    half = len(valid) / 2.0
    if mid_wins > fr_wins and mid_wins >= half:
        return "MID_WIN"
    if fr_wins > mid_wins and fr_wins >= half:
        return "FRONTIER_WIN"
    return "TIE"


def _merge_pass_gaps(passes: list[tuple[dict[str, Any], dict[str, Any]]], first_key: str, second_key: str) -> list[str]:
    merged: list[str] = []
    for p1, p2 in passes:
        merged.extend(p1.get(first_key) or [])
        merged.extend(p2.get(second_key) or [])
    return list(dict.fromkeys(merged))


def compare_pair(
    task_id: str,
    spec_text: str,
    mid_pair: tuple[str, dict[str, Any]],
    frontier_pair: tuple[str, dict[str, Any]],
    judge_model: str = DEFAULT_JUDGE_MODEL,
    judge_thinking: str = DEFAULT_JUDGE_THINKING,
    judge_samples: int = 1,
) -> dict[str, Any]:
    """Run position-swapped blinded A/B comparison between mid-tier and frontier (diff, det) pairs."""
    pair_mid = (mid_pair[0], objective_facts_for_judge(mid_pair[1]))
    pair_fr = (frontier_pair[0], objective_facts_for_judge(frontier_pair[1]))
    judge_cfg = (judge_model, judge_thinking)
    samples = max(1, int(judge_samples))
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, 2 * samples)) as ex:
        futs = [
            (
                ex.submit(_invoke_blinded_ab, task_id, spec_text, pair_mid, pair_fr, judge_cfg),
                ex.submit(_invoke_blinded_ab, task_id, spec_text, pair_fr, pair_mid, judge_cfg),
            )
            for _ in range(samples)
        ]
        passes = [(f1.result(), f2.result()) for f1, f2 in futs]
    sample_verdicts = [aggregate_swapped_verdict(p1.get("winner"), p2.get("winner")) for p1, p2 in passes]
    p1, p2 = passes[0]
    return {
        "task_id": task_id,
        "verdict": _consensus_verdict(sample_verdicts),
        "sample_verdicts": sample_verdicts,
        "pass1_mid_as_A": p1,
        "pass2_frontier_as_A": p2,
        "mid_gaps": _merge_pass_gaps(passes, "a_gaps", "b_gaps"),
        "frontier_gaps": _merge_pass_gaps(passes, "b_gaps", "a_gaps"),
    }


def read_run_diff(run_dir: Path | str) -> str:
    """Return candidate.diff when committed, falling back to working_tree.diff/uncommitted.diff for dirty-only runs."""
    rpath = Path(run_dir)
    wt = rpath / "working_tree.diff"
    if wt.exists():
        wt_text = wt.read_text(encoding="utf-8", errors="replace")
        if wt_text.strip():
            return wt_text
    cand = rpath / "candidate.diff"
    cand_text = cand.read_text(encoding="utf-8", errors="replace") if cand.exists() else ""
    if cand_text.strip():
        return cand_text
    uncomm = rpath / "uncommitted.diff"
    return uncomm.read_text(encoding="utf-8", errors="replace") if uncomm.exists() else ""


def _evaluate_dirty_worktree(
    repo: Path,
    wt: Path,
    manifest: dict[str, Any],
    base_cov: float | None,
    astcheck_bin: str | None,
    run_dir: Path,
) -> dict[str, Any] | None:
    # Snapshot uncommitted/untracked changes in the disposable worktree so metrics & diffs stay auditable,
    # while preserving original commits/clean_tree so complete stays False.
    status_out = run_cmd(["git", "-C", str(wt), "status", "--porcelain"])[1]
    (run_dir / "status.txt").write_text(status_out, encoding="utf-8")
    run_cmd(["git", "-C", str(wt), "add", "-A"])
    rc_snap, _ = run_cmd(["git", "-C", str(wt), "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "gobench-dirty-snapshot"])
    if rc_snap != 0:
        return None
    snap_sha = run_cmd(["git", "-C", str(wt), "rev-parse", "HEAD"])[1].strip()
    wt_diff = run_cmd(["git", "-C", str(wt), "diff", f"{manifest['base_sha']}..{snap_sha}"])[1]
    (run_dir / "working_tree.diff").write_text(wt_diff, encoding="utf-8")
    pdet = gobench.evaluate_revision(repo, manifest, head_rev=snap_sha, base_coverage=base_cov, astcheck_bin=astcheck_bin)
    pgates = pdet.get("gates") or {}
    return {
        "build_pass": bool(pgates.get("build_pass")),
        "vet_pass": bool(pgates.get("vet_pass")),
        "test_pass": bool(pgates.get("test_pass")),
        "coverage_pass": bool(pgates.get("coverage_pass")),
        "astcheck_pass": bool(pgates.get("astcheck_pass")),
        "simplification_pass": bool(pgates.get("simplification_pass")),
        "passed": bool(pdet.get("passed")),
        "coverage_total": pdet.get("coverage_total"),
        "combined_delta": pdet.get("combined_delta") or {},
        "coverage_efficiency": pdet.get("coverage_efficiency") or {},
        "hygiene_findings": pdet.get("hygiene_findings") or [],
        "blocking_rule_findings": pdet.get("blocking_rule_findings") or [],
        "similarity_advisories": pdet.get("similarity_advisories") or [],
    }


def _finalize_committed_det(
    det: dict[str, Any],
    commits: int,
    clean_tree: bool,
    rc: int,
    head_sha: str,
    base_sha: str,
) -> dict[str, Any]:
    out = {k: v for k, v in det.items() if k != "astcheck_diff"}
    out["commits"] = commits
    out["clean_tree"] = clean_tree
    out["exit_code"] = rc
    gates = out.get("gates") or {}
    base_failed = head_sha == base_sha and not all((gates.get("build_pass"), gates.get("test_pass")))
    invalid = bool(out.get("scorer_timeout") or base_failed)
    out["invalid"] = invalid
    out["complete"] = all((not invalid, bool(out.get("passed")), commits >= 1, clean_tree, rc == 0))
    return out


def run_job(job: RunJobSpec) -> dict[str, Any]:
    s_env = job.suite
    run_key = f"{job.candidate}__{job.arm}__{job.task_id}__r{job.repeat}"
    run_dir = s_env.out_root / "runs" / job.candidate / job.arm / job.task_id / f"r{job.repeat}"
    res_path = run_dir / "result.json"
    if s_env.skip_existing and res_path.exists():
        return json.loads(res_path.read_text(encoding="utf-8"))

    manifest = gobench.load_manifest(job.task_cfg["manifest"])
    base_sha = manifest["base_sha"]
    spec_text = Path(job.task_cfg["spec"]).read_text(encoding="utf-8")
    if run_dir.exists():
        shutil.rmtree(run_dir)
    sessions_dir = run_dir / "sessions"
    sessions_dir.mkdir(parents=True)

    wt, branch = prepare_worktree(s_env.repo, s_env.out_root / "worktrees", run_key, base_sha)
    adir = prepare_agent_dir(s_env.out_root / "agents", run_key, s_env.workflow_src)
    try:
        prompt = (
            "You are running in autonomous headless mode (all user questions, design choices, and plan approvals are pre-granted). "
            "Execute the task below end-to-end, verify everything cleanly, and commit one clean atomic commit locally.\n\n"
            + spec_text
        )
        env = os.environ.copy()
        env["PI_CODING_AGENT_DIR"] = str(adir)
        t0 = time.monotonic()
        rc, stdout = run_cmd(
            [
                "omp", "-p", "--cwd", str(wt), "--session-dir", str(sessions_dir),
                "--auto-approve", "--wait-async", "--max-time", str(s_env.max_time),
                "--no-title", "--no-judge", "--no-spotlight",
                "--model", job.arm_cfg["model"], "--thinking", job.arm_cfg["thinking"], prompt,
            ],
            env=env,
            timeout=s_env.max_time + 90,
        )
        wall_s = round(time.monotonic() - t0, 2)
        (run_dir / "stdout.log").write_text(stdout, encoding="utf-8")
        telemetry = parse_telemetry(sessions_dir)
        telemetry["hook_timeouts"] += stdout.count("handler timed out")

        commits = int((run_cmd(["git", "-C", str(wt), "rev-list", "--count", f"{base_sha}..HEAD"])[1]).strip() or "0")
        clean_tree = run_cmd(["git", "-C", str(wt), "status", "--porcelain"])[1].strip() == ""
        head_sha = run_cmd(["git", "-C", str(wt), "rev-parse", "HEAD"])[1].strip()
        diff_text = run_cmd(["git", "-C", str(wt), "diff", f"{base_sha}..HEAD"])[1]
        (run_dir / "candidate.diff").write_text(diff_text, encoding="utf-8")

        raw_det = gobench.evaluate_revision(
            s_env.repo, manifest, head_rev=head_sha, base_coverage=job.base_cov, astcheck_bin=s_env.astcheck_bin
        )
        det = _finalize_committed_det(raw_det, commits, clean_tree, rc, head_sha, base_sha)
        judge = score_single_diff(
            manifest["name"], spec_text, det, diff_text, s_env.judge_cfg, samples=s_env.judge_samples
        )
        partial = (
            _evaluate_dirty_worktree(s_env.repo, wt, manifest, job.base_cov, s_env.astcheck_bin, run_dir)
            if not clean_tree
            else None
        )
    finally:
        if not s_env.keep_worktree:
            cleanup_worktree(s_env.repo, wt, branch)
        shutil.rmtree(adir, ignore_errors=True)

    record: dict[str, Any] = {
        "schema_version": BENCH_RUN_SCHEMA,
        "producer": "gobench-suite-v1",
        "run_key": run_key,
        "candidate": job.candidate,
        "arm": job.arm,
        "model": job.arm_cfg["model"],
        "thinking": job.arm_cfg["thinking"],
        "advisor": job.arm_cfg.get("advisor"),
        "task_id": job.task_id,
        "task_name": manifest["name"],
        "repeat": job.repeat,
        "wall_s": wall_s,
        "workers": s_env.workers,
        "loadavg_1m": round(os.getloadavg()[0], 2),
        "telemetry": telemetry,
        "combined_delta": det.get("combined_delta") or {},
        "coverage_efficiency": det.get("coverage_efficiency") or {},
        "det": det,
        "judge": judge,
        **({"partial_worktree": partial} if partial is not None else {}),
    }
    res_path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return record


def _snapshot_workflow(raw_workflow: Path, out_root: Path) -> Path:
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
    return workflow_src


def _ensure_base_coverages(repo: Path, out_root: Path, tasks_cfg: dict[str, Any], selected_tasks: list[str]) -> dict[str, float | None]:
    cov_cache_path = out_root / "base_coverages.json"
    base_covs: dict[str, float | None] = json.loads(cov_cache_path.read_text(encoding="utf-8")) if cov_cache_path.exists() else {}
    for task_id in selected_tasks:
        if task_id not in base_covs:
            manifest = gobench.load_manifest(tasks_cfg[task_id]["manifest"])
            base_covs[task_id] = gobench.measure_base_coverage(repo, manifest["base_sha"], manifest["commands"]["test"])
            cov_cache_path.write_text(json.dumps(base_covs, indent=2) + "\n", encoding="utf-8")
    return base_covs


def _split_csv_arg(raw: str | None) -> list[str] | None:
    if not raw:
        return None
    items = [part.strip() for part in raw.split(",") if part.strip()]
    return items or None


def _job_result_sort_key(rec: dict[str, Any]) -> tuple[Any, Any, Any]:
    return (rec["task_id"], rec["arm"], rec["repeat"])


def _resolve_arms_map(cfg: dict[str, Any], selected_arms: list[str] | None) -> dict[str, dict[str, Any]]:
    raw_arms = cfg.get("arms") or cfg.get("candidates") or {}
    keys = selected_arms if selected_arms else list(raw_arms.keys())
    return {k: raw_arms[k] for k in keys}


def cmd_run(args: argparse.Namespace) -> None:
    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    repo = Path(cfg["repo"])
    out_root = Path(args.out)
    out_root.mkdir(parents=True, exist_ok=True)
    workflow_src = _snapshot_workflow(Path(args.workflow or cfg["workflow"]), out_root)

    arms_map = _resolve_arms_map(cfg, _split_csv_arg(args.arms))
    selected_tasks = _split_csv_arg(args.tasks) or list(cfg["tasks"].keys())
    base_covs = _ensure_base_coverages(repo, out_root, cfg["tasks"], selected_tasks)

    s_env = SuiteEnv(
        repo=repo,
        out_root=out_root,
        workflow_src=workflow_src,
        max_time=args.max_time,
        workers=args.workers,
        skip_existing=args.skip_existing,
        keep_worktree=args.keep_worktrees,
        judge_samples=args.judge_samples,
        judge_cfg=(args.judge_model, args.judge_thinking),
        astcheck_bin=args.astcheck_bin or cfg.get("astcheck_bin"),
    )
    jobs = [
        RunJobSpec(
            suite=s_env,
            candidate=args.candidate,
            arm=arm_key,
            arm_cfg=arms_map[arm_key],
            task_id=task_id,
            task_cfg=cfg["tasks"][task_id],
            repeat=rep,
            base_cov=base_covs[task_id],
        )
        for task_id, arm_key, rep in itertools.product(selected_tasks, arms_map.keys(), range(1, args.repeats + 1))
    ]
    results: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = [ex.submit(run_job, j) for j in jobs]
        for fut in concurrent.futures.as_completed(futs):
            results.append(fut.result())

    results.sort(key=_job_result_sort_key)
    summary_path = out_root / "runs" / args.candidate / "summary.json"
    summary_path.parent.mkdir(parents=True, exist_ok=True)
    summary_path.write_text(
        json.dumps({"schema_version": BENCH_RUN_SCHEMA, "base_coverages": base_covs, "results": results}, indent=2) + "\n",
        encoding="utf-8",
    )


def _locate_median_run_dir(root: Path, cand: str, arm: str | None, task_id: str) -> Path:
    if arm:
        arm_task = root / "runs" / cand / arm / task_id
        if arm_task.is_dir():
            reps = sorted(p for p in arm_task.glob("r*") if (p / "result.json").exists())
            if reps:
                scored = sorted(
                    reps,
                    key=lambda p: (
                        bool((json.loads((p / "result.json").read_text(encoding="utf-8")).get("det") or {}).get("complete")),
                        float(((json.loads((p / "result.json").read_text(encoding="utf-8")).get("judge") or {}).get("total")) or 0.0),
                    ),
                )
                return scored[len(scored) // 2]
    return root / "runs" / cand / task_id


def _load_compare_inputs(
    cfg: dict[str, Any],
    args: argparse.Namespace,
    selected_tasks: list[str],
) -> tuple[list[tuple[str, str, Path, dict[str, Any], Path, dict[str, Any]]], list[dict[str, Any]]]:
    mid_root = Path(args.mid_root)
    fr_root = Path(args.frontier_root)
    ready: list[tuple[str, str, Path, dict[str, Any], Path, dict[str, Any]]] = []
    excluded: list[dict[str, Any]] = []
    for task_id in selected_tasks:
        spec_text = Path(cfg["tasks"][task_id]["spec"]).read_text(encoding="utf-8")
        mid_dir = _locate_median_run_dir(mid_root, args.mid, args.mid_arm, task_id)
        fr_dir = _locate_median_run_dir(fr_root, args.frontier, args.frontier_arm, task_id)
        mid_res = json.loads((mid_dir / "result.json").read_text(encoding="utf-8"))
        fr_res = json.loads((fr_dir / "result.json").read_text(encoding="utf-8"))
        max_time_override = getattr(args, "max_time", None)
        mid_to = run_timed_out(mid_res, max_time_override)
        fr_to = run_timed_out(fr_res, max_time_override)
        if mid_to or fr_to:
            excluded.append({
                "task_id": task_id,
                "reason": "timeout_excluded",
                "mid_timed_out": mid_to,
                "frontier_timed_out": fr_to,
                "cand_run": mid_res.get("run_key"),
                "opus_run": fr_res.get("run_key"),
            })
            continue
        ready.append((task_id, spec_text, mid_dir, mid_res, fr_dir, fr_res))
    return ready, excluded


def cmd_compare(args: argparse.Namespace) -> None:
    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    selected_tasks = [t.strip() for t in args.tasks.split(",") if t.strip()] if args.tasks else list(cfg["tasks"].keys())
    ready, excluded = _load_compare_inputs(cfg, args, selected_tasks)
    judge_samples = max(1, int(getattr(args, "judge_samples", 1)))

    comparisons: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, len(ready))) as ex:
        futs = {
            ex.submit(
                compare_pair,
                task_id,
                spec_text,
                (read_run_diff(mid_dir), mid_res["det"]),
                (read_run_diff(fr_dir), fr_res["det"]),
                args.judge_model,
                args.judge_thinking,
                judge_samples,
            ): (mid_res.get("run_key"), fr_res.get("run_key"))
            for task_id, spec_text, mid_dir, mid_res, fr_dir, fr_res in ready
        }
        for fut in concurrent.futures.as_completed(futs):
            comp = fut.result()
            cand_rk, fr_rk = futs[fut]
            comp["cand_run"] = cand_rk
            comp["opus_run"] = fr_rk
            comparisons.append(comp)

    comparisons.sort(key=lambda c: str(c["task_id"]))
    report = {
        "mid": args.mid,
        "mid_arm": args.mid_arm,
        "frontier": args.frontier,
        "frontier_arm": args.frontier_arm,
        "judge_model": args.judge_model,
        "judge_thinking": args.judge_thinking,
        "judge_samples": judge_samples,
        "comparisons": comparisons,
        "excluded_pairs": excluded,
    }
    if args.out:
        Path(args.out).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


def main() -> None:
    p = argparse.ArgumentParser(description="gobench suite runner and position-swapped blinded A/B judge")
    sub = p.add_subparsers(dest="cmd", required=True)

    r = sub.add_parser("run", help="Run candidate arm(s) across task(s) with N repeats")
    r.add_argument("--config", required=True)
    r.add_argument("--out", required=True)
    r.add_argument("--candidate", default="default")
    r.add_argument("--workflow", default=None)
    r.add_argument("--arms", default=None, help="comma-separated arm keys")
    r.add_argument("--tasks", default=None, help="comma-separated task keys")
    r.add_argument("--repeats", type=int, default=1)
    r.add_argument("--skip-existing", action="store_true")
    r.add_argument("--workers", type=int, default=3)
    r.add_argument("--max-time", type=int, default=900)
    r.add_argument("--judge-samples", type=int, default=1)
    r.add_argument("--judge-model", default=DEFAULT_JUDGE_MODEL)
    r.add_argument("--judge-thinking", default=DEFAULT_JUDGE_THINKING)
    r.add_argument("--astcheck-bin", default=None)
    r.add_argument("--keep-worktrees", action="store_true")
    r.set_defaults(func=cmd_run)

    c = sub.add_parser("compare", help="Run position-swapped blinded A/B judge (mid vs frontier)")
    c.add_argument("--config", required=True)
    c.add_argument("--mid-root", required=True)
    c.add_argument("--mid", required=True)
    c.add_argument("--mid-arm", default=None)
    c.add_argument("--frontier-root", required=True)
    c.add_argument("--frontier", required=True)
    c.add_argument("--frontier-arm", default=None)
    c.add_argument("--tasks", default=None)
    c.add_argument("--judge-model", default=DEFAULT_JUDGE_MODEL)
    c.add_argument("--judge-thinking", default=DEFAULT_JUDGE_THINKING)
    c.add_argument("--judge-samples", type=int, default=1)
    c.add_argument("--max-time", type=float, default=None, help="wall-clock timeout fallback (seconds) for runs omitting max_time")
    c.add_argument("--out", default=None)
    c.set_defaults(func=cmd_compare)

    args = p.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
