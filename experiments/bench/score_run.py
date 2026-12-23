#!/usr/bin/env python3
"""Benchmark runner & deterministic scorer for omp workflow experiments.

Usage:
  score_run.py score --run-dir <dir> --worktree <path> --base <ref> [--judge]
  score_run.py leaderboard --runs-root <dir> --out <md-path>
"""

import argparse
import json
import os
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path

ASTCHECK_BIN = Path(__file__).resolve().parent / "astcheck" / "astcheck"


def run_cmd(cmd, cwd=None, timeout=180):
    p = subprocess.run(
        cmd,
        cwd=cwd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=timeout,
    )
    return p.returncode, p.stdout


def ensure_astcheck():
    ast_dir = ASTCHECK_BIN.parent
    if not ASTCHECK_BIN.exists():
        rc, out = run_cmd(["go", "build", "-o", str(ASTCHECK_BIN), "."], cwd=ast_dir)
        if rc != 0:
            raise RuntimeError(f"failed to build astcheck:\n{out}")


def parse_sessions(session_dir: Path):
    totals = {
        "session_files": 0,
        "subagent_files": 0,
        "assistant_turns": 0,
        "input_tokens": 0,
        "output_tokens": 0,
        "cache_read_tokens": 0,
        "cache_write_tokens": 0,
        "total_tokens": 0,
        "cost_usd": 0.0,
        "tool_calls": 0,
        "edit_write_calls": 0,
        "written_lines": 0,
        "failed_test_or_lint_calls": 0,
        "tool_error_count": 0,
        "repeated_file_reads": 0,
        "models_used": {},
        "anomalies": [],
    }
    if not session_dir.exists():
        return totals

    read_counts = Counter()
    jsonl_files = sorted(session_dir.rglob("*.jsonl"))
    for jf in jsonl_files:
        if jf.name == "changes.jsonl":
            continue
        totals["session_files"] += 1
        if jf.parent != session_dir:
            totals["subagent_files"] += 1

        pending_tool_names = {}
        try:
            lines = jf.read_text(errors="replace").splitlines()
        except OSError:
            continue

        for raw in lines:
            if not raw.strip():
                continue
            try:
                rec = json.loads(raw)
            except json.JSONDecodeError:
                continue

            rtype = rec.get("type")
            if rtype == "model_usage":
                u = rec.get("usage") or {}
                _accum_usage(totals, rec.get("model") or "unknown", u)
                continue

            if rtype != "message":
                continue

            msg = rec.get("message") or {}
            role = msg.get("role")
            if role == "assistant":
                totals["assistant_turns"] += 1
                u = msg.get("usage") or {}
                if u:
                    _accum_usage(totals, msg.get("model") or "unknown", u)
                for block in msg.get("content") or []:
                    if not isinstance(block, dict):
                        continue
                    btype = block.get("type")
                    if btype in ("toolCall", "tool_use"):
                        totals["tool_calls"] += 1
                        tid = block.get("id") or ""
                        tname = block.get("name") or ""
                        args = block.get("arguments") or block.get("input") or {}
                        if isinstance(args, str):
                            try:
                                args = json.loads(args)
                            except json.JSONDecodeError:
                                args = {"raw": args}
                        pending_tool_names[tid] = (tname, args)

                        if tname == "read" and isinstance(args, dict):
                            p = str(args.get("path", "")).split(":")[0]
                            if p:
                                read_counts[p] += 1
                        elif tname in ("edit", "write") and isinstance(args, dict):
                            totals["edit_write_calls"] += 1
                            text = args.get("content") or args.get("input") or ""
                            if isinstance(text, str):
                                totals["written_lines"] += _count_written_lines(tname, text)
            elif role in ("toolResult", "tool"):
                tid = msg.get("toolCallId") or msg.get("tool_call_id") or ""
                is_err = bool(msg.get("isError"))
                tname, args = pending_tool_names.get(tid, (msg.get("toolName") or "", {}))
                content_text = _extract_text(msg.get("content"))
                if is_err:
                    totals["tool_error_count"] += 1
                    if len(totals["anomalies"]) < 12:
                        totals["anomalies"].append(f"tool_err:{tname}: {content_text[:140]}")
                if tname == "bash":
                    cmd_str = str(args.get("command", "")) if isinstance(args, dict) else ""
                    if any(k in cmd_str for k in ("go test", "go build", "go vet", "golangci-lint")):
                        if is_err or "FAIL\t" in content_text or "exit status" in content_text or "build failed" in content_text:
                            totals["failed_test_or_lint_calls"] += 1
                            if len(totals["anomalies"]) < 12:
                                totals["anomalies"].append(f"check_fail: {cmd_str[:80]} -> {content_text[:120]}")

    for path, cnt in read_counts.items():
        if cnt > 2:
            totals["repeated_file_reads"] += cnt - 2
            if len(totals["anomalies"]) < 12:
                totals["anomalies"].append(f"repeat_read({cnt}x): {path}")

    totals["cost_usd"] = round(totals["cost_usd"], 4)
    return totals


def _accum_usage(totals, model, u):
    inp = int(u.get("input") or 0)
    out = int(u.get("output") or 0)
    cr = int(u.get("cacheRead") or 0)
    cw = int(u.get("cacheWrite") or 0)
    tot = int(u.get("totalTokens") or (inp + out + cr + cw))
    cost = 0.0
    cobj = u.get("cost")
    if isinstance(cobj, dict):
        cost = float(cobj.get("total") or 0.0)
    elif isinstance(cobj, (int, float)):
        cost = float(cobj)
    totals["input_tokens"] += inp
    totals["output_tokens"] += out
    totals["cache_read_tokens"] += cr
    totals["cache_write_tokens"] += cw
    totals["total_tokens"] += tot
    totals["cost_usd"] += cost
    m = totals["models_used"].setdefault(model, {"calls": 0, "tokens": 0, "cost_usd": 0.0})
    m["calls"] += 1
    m["tokens"] += tot
    m["cost_usd"] = round(m["cost_usd"] + cost, 4)


def _count_written_lines(tool_name, text):
    if tool_name == "write":
        return text.count("\n") + 1
    # For edit, count lines inside @@:rep / @@:before / @@:after blocks
    in_new = False
    count = 0
    for line in text.splitlines():
        if line.startswith("@@:"):
            in_new = line.startswith(("@@:rep", "@@:before", "@@:after"))
            continue
        if in_new:
            count += 1
    return count


def _extract_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for c in content:
            if isinstance(c, dict) and c.get("type") == "text":
                parts.append(str(c.get("text", "")))
        return "\n".join(parts)
    return ""


def collect_git_metrics(worktree: Path, base: str):
    _, log_out = run_cmd(["git", "log", "--oneline", f"{base}..HEAD"], cwd=worktree)
    commits = [l for l in log_out.splitlines() if l.strip()]

    _, numstat_out = run_cmd(["git", "diff", "--numstat", f"{base}..HEAD"], cwd=worktree)
    added = 0
    deleted = 0
    files_changed = []
    for line in numstat_out.splitlines():
        parts = line.split("\t")
        if len(parts) == 3:
            a = int(parts[0]) if parts[0].isdigit() else 0
            d = int(parts[1]) if parts[1].isdigit() else 0
            added += a
            deleted += d
            files_changed.append(parts[2])

    _, status_out = run_cmd(["git", "status", "--porcelain"], cwd=worktree)
    dirty = bool(status_out.strip())

    _, diff_stat = run_cmd(["git", "diff", "--stat", f"{base}..HEAD"], cwd=worktree)
    _, full_diff = run_cmd(["git", "diff", f"{base}..HEAD", "--", "pkg/cmd/indices"], cwd=worktree)

    return {
        "commit_count": len(commits),
        "commits": commits,
        "added_lines": added,
        "deleted_lines": deleted,
        "net_diff_lines": added + deleted,
        "files_changed": files_changed,
        "dirty_tree": dirty,
        "diff_stat": diff_stat.strip(),
        "indices_diff_preview": full_diff[:3200],
    }


def run_go_checks(worktree: Path):
    build_rc, build_out = run_cmd(["go", "build", "./..."], cwd=worktree)
    vet_rc, vet_out = run_cmd(["go", "vet", "./pkg/cmd/indices/..."], cwd=worktree)
    test_rc, test_out = run_cmd(["go", "test", "-race", "./pkg/cmd/indices/..."], cwd=worktree)
    lint_rc, lint_out = run_cmd(
        ["golangci-lint", "run", "--no-config", "./pkg/cmd/indices/..."],
        cwd=worktree,
    )
    return {
        "build_pass": build_rc == 0,
        "vet_pass": vet_rc == 0,
        "test_pass": test_rc == 0,
        "lint_pass": lint_rc == 0,
        "build_tail": build_out[-400:],
        "vet_tail": vet_out[-400:],
        "test_tail": test_out[-600:],
        "lint_tail": lint_out[-600:],
    }


def run_astcheck(worktree: Path):
    ensure_astcheck()
    rc, out = run_cmd([str(ASTCHECK_BIN), "-dir", str(worktree / "pkg/cmd/indices")])
    if rc != 0:
        return {"error": out}
    return json.loads(out)


def build_digest(metrics: dict) -> str:
    ast_m = metrics["ast"]
    tel = metrics["telemetry"]
    git_m = metrics["git"]
    lines = [
        f"Workflow: {metrics['workflow_id']} | Wall: {metrics['wall_seconds']}s | Cost: ${tel['cost_usd']} | Tokens: {tel['total_tokens']}",
        f"Checks: build={metrics['checks']['build_pass']} vet={metrics['checks']['vet_pass']} test={metrics['checks']['test_pass']} lint={metrics['checks']['lint_pass']}",
        f"Commits ({git_m['commit_count']}):",
        *[f"  - {c}" for c in git_m["commits"][:8]],
        f"Churn: written={tel['written_lines']} net_diff={git_m['net_diff_lines']} ratio={metrics['edit_churn_ratio']} failed_checks={tel['failed_test_or_lint_calls']} repeat_reads={tel['repeated_file_reads']}",
        f"AST (pkg/cmd/indices): prod_lines={ast_m.get('production_lines')} test_lines={ast_m.get('test_lines')} max_cyclo={ast_m.get('max_cyclomatic')} tot_cyclo={ast_m.get('total_cyclomatic')} max_cognit={ast_m.get('max_cognitive')} tot_cognit={ast_m.get('total_cognitive')} max_depth={ast_m.get('max_rune_call_depth')} func_params={ast_m.get('func_param_count')} closures={ast_m.get('closure_count')} passthrough={ast_m.get('pass_through_count')} generics={ast_m.get('generic_type_count')} interfaces={ast_m.get('interface_count')} interactive_refs={ast_m.get('interactive_refs')} sdk_meta_refs={ast_m.get('sdk_meta_refs')}",
        "Anomalies:",
        *([f"  - {a}" for a in tel["anomalies"][:8]] or ["  - none"]),
        "Diff stat:",
        git_m["diff_stat"][:800],
        "Diff excerpt:",
        git_m["indices_diff_preview"][:1600],
    ]
    return "\n".join(lines)[:3800]


def run_judge(digest: str, agent_dir: Path):
    prompt = (
        "You are a strict Go code reviewer grading an AI agent's completed coding run from a compact digest. "
        "Return ONLY valid JSON with keys: "
        "readability (1-10), abstraction_hygiene (1-10), trajectory_efficiency (1-10), commit_clarity (1-10), "
        "overall (1-10), summary (max 30 words). Penalize high edit churn, failed checks, deep wrappers, "
        "excessive closures/func-params, or missing interactive/SDK-example/completion coverage.\n\n"
        + digest
    )
    env = os.environ.copy()
    env["PI_CODING_AGENT_DIR"] = str(agent_dir)
    p = subprocess.run(
        [
            "omp",
            "-p",
            "--model",
            "github-copilot/gemini-helium",
            "--thinking",
            "low",
            "--no-tools",
            "--no-session",
            prompt,
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        env=env,
        timeout=60,
    )
    m = re.search(r"\{[^{}]*\"overall\"[^{}]*\}", p.stdout, re.S)
    if not m:
        return {"overall": 0, "error": p.stdout[-300:]}
    try:
        return json.loads(m.group(0))
    except json.JSONDecodeError:
        return {"overall": 0, "error": m.group(0)}


def cmd_score(args):
    run_dir = Path(args.run_dir).resolve()
    worktree = Path(args.worktree).resolve()
    meta_path = run_dir / "meta.json"
    meta = json.loads(meta_path.read_text()) if meta_path.exists() else {}

    tel = parse_sessions(run_dir / "sessions")
    git_m = collect_git_metrics(worktree, args.base)
    checks = run_go_checks(worktree)
    ast_m = run_astcheck(worktree)

    net = max(git_m["net_diff_lines"], 1)
    churn_ratio = round(tel["written_lines"] / net, 2)

    # Lower AST penalty is better
    ast_penalty = (
        ast_m.get("max_cognitive", 0) * 3
        + ast_m.get("total_cognitive", 0) * 0.2
        + ast_m.get("max_cyclomatic", 0) * 2
        + ast_m.get("max_rune_call_depth", 0) * 5
        + ast_m.get("func_param_count", 0) * 2
        + ast_m.get("closure_count", 0) * 1.5
        + ast_m.get("pass_through_count", 0) * 3
        - ast_m.get("interface_count", 0) * 3
        - ast_m.get("generic_type_count", 0) * 3
    )

    metrics = {
        "workflow_id": meta.get("workflow_id", run_dir.name),
        "wave": meta.get("wave", 0),
        "hypothesis": meta.get("hypothesis", ""),
        "wall_seconds": round(float(meta.get("wall_seconds", 0.0)), 1),
        "exit_code": meta.get("exit_code", -1),
        "edit_churn_ratio": churn_ratio,
        "ast_penalty": round(ast_penalty, 1),
        "telemetry": tel,
        "git": git_m,
        "checks": checks,
        "ast": ast_m,
    }

    digest = build_digest(metrics)
    (run_dir / "digest.txt").write_text(digest)

    if args.judge:
        judge_agent_dir = Path("/tmp/omp-bench-smoke-agent")
        metrics["judge"] = run_judge(digest, judge_agent_dir)
    else:
        metrics["judge"] = {"overall": 0, "skipped": True}

    (run_dir / "metrics.json").write_text(json.dumps(metrics, indent=2))
    print(json.dumps({
        "workflow_id": metrics["workflow_id"],
        "wall_seconds": metrics["wall_seconds"],
        "cost_usd": tel["cost_usd"],
        "total_tokens": tel["total_tokens"],
        "test_pass": checks["test_pass"],
        "vet_pass": checks["vet_pass"],
        "lint_pass": checks["lint_pass"],
        "commits": git_m["commit_count"],
        "churn": churn_ratio,
        "ast_penalty": metrics["ast_penalty"],
        "max_cognit": ast_m.get("max_cognitive"),
        "max_cyclo": ast_m.get("max_cyclomatic"),
        "max_depth": ast_m.get("max_rune_call_depth"),
        "judge_overall": metrics["judge"].get("overall"),
    }, indent=2))


def cmd_leaderboard(args):
    root = Path(args.runs_root)
    rows = []
    for mp in sorted(root.glob("*/metrics.json")):
        rows.append(json.loads(mp.read_text()))

    lines = [
        "| Run | Wave | Wall (s) | Cost ($) | Tokens | Tests/Vet/Lint | Commits | Churn | MaxCog | MaxCyc | Depth | AST Pen | Judge |",
        "|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for r in rows:
        c = r["checks"]
        a = r["ast"]
        t = r["telemetry"]
        g = r["git"]
        j = r.get("judge", {})
        pass_str = f"{'P' if c['test_pass'] else 'F'}/{'P' if c['vet_pass'] else 'F'}/{'P' if c['lint_pass'] else 'F'}"
        lines.append(
            f"| {r['workflow_id']} | {r['wave']} | {r['wall_seconds']} | {t['cost_usd']:.3f} | {t['total_tokens']:,} | {pass_str} | {g['commit_count']} | {r['edit_churn_ratio']} | {a.get('max_cognitive', '-')} | {a.get('max_cyclomatic', '-')} | {a.get('max_rune_call_depth', '-')} | {r['ast_penalty']} | {j.get('overall', '-')} |"
        )
    table = "\n".join(lines) + "\n"
    if args.out:
        Path(args.out).write_text(table)
    print(table)


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("score")
    sp.add_argument("--run-dir", required=True)
    sp.add_argument("--worktree", required=True)
    sp.add_argument("--base", default="feat/compo-interactive-plus")
    sp.add_argument("--judge", action="store_true")
    sp.set_defaults(func=cmd_score)

    lp = sub.add_parser("leaderboard")
    lp.add_argument("--runs-root", required=True)
    lp.add_argument("--out", default="")
    lp.set_defaults(func=cmd_leaderboard)

    args = ap.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
