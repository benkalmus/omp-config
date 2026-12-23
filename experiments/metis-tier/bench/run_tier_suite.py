#!/usr/bin/env python3
"""Run and judge mid/low-tier omp workflows across metis Round 1 (t1-t3) and Round 2 (a1-a3).

Independent judge is locked cross-family: github-copilot/claude-fable-5.2 (high).
Supports:
  - --suite round1 | round2
  - --preset copilot-mid (or --model / --thinking overrides)
  - --advisor-rework (bounded 1-turn --continue approximation when agent-end advisor raises concern/blocker)
  - --rejudge-m5 (re-judge preserved m5 frontier worktrees with claude-fable-5.2:high)
  - --smoke-test (verify hooks, TTSR rules, model telemetry, and --continue advisory delivery)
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
WORKTREE_ROOT = Path("/tmp/omp-metis-tier/worktrees")
AGENT_ROOT = Path("/tmp/omp-metis-tier/agents")
BENCH_ROOT = Path(__file__).resolve().parent
EXP_ROOT = BENCH_ROOT.parent
REPO_ROOT = EXP_ROOT.parent.parent
ROUND1_TASKS_DIR = REPO_ROOT / "experiments/metis/tasks"
ROUND2_TASKS_DIR = REPO_ROOT / "experiments/metis-arch/tasks"
RUNS_ROOT = EXP_ROOT / "runs"
ASTCHECK_BIN = shutil.which("astcheck") or str(Path.home() / "go" / "bin" / "astcheck")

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

ROUND1_TASKS = {
    "t1-refactor": {
        "spec_dir": ROUND1_TASKS_DIR,
        "spec": "t1-refactor.md",
        "ast_target": "modules/services/api/internal/compositions/validator/injection.go",
        "ast_pkg_dir": "modules/services/api/internal/compositions/validator",
        "ast_root_func": "validateInjection",
        "scoped_test": "./internal/compositions/validator/...",
        "require_line_reduction": True,
    },
    "t2-feature": {
        "spec_dir": ROUND1_TASKS_DIR,
        "spec": "t2-feature.md",
        "ast_target": "modules/services/api/internal/compositions/placeholders",
        "ast_pkg_dir": "modules/services/api/internal/compositions/placeholders",
        "scoped_test": "./internal/compositions/placeholders/...",
        "require_line_reduction": False,
    },
    "t3-change": {
        "spec_dir": ROUND1_TASKS_DIR,
        "spec": "t3-change.md",
        "ast_target": "modules/services/api/internal/compositions/validator/multifeed.go",
        "ast_pkg_dir": "modules/services/api/internal/compositions/composition",
        "scoped_test": "./internal/compositions/composition/... ./internal/compositions/validator/...",
        "require_line_reduction": False,
    },
}

ROUND2_TASKS = {
    "a1-cross-pkg-subtraction": {
        "spec_dir": ROUND2_TASKS_DIR,
        "spec": "a1-cross-pkg-subtraction.md",
        "baseline_targets": [
            ("modules/services/api/internal/compositions", "management.go"),
            ("modules/services/api/internal/compositions/composition", "composition.go"),
        ],
        "scoped_test": "./internal/compositions ./internal/compositions/composition/... ./internal/compositions/validator/...",
        "next_case": "adding a third lifecycle phase (e.g. dry-run validation or preview) or a second external connection type",
    },
    "a2-source-dispatch-design": {
        "spec_dir": ROUND2_TASKS_DIR,
        "spec": "a2-source-dispatch-design.md",
        "baseline_targets": [
            ("modules/services/api/internal/compositions/injection", "mainsearch.go"),
            ("modules/services/api/internal/compositions/injection", "injecteditemsearch.go"),
        ],
        "scoped_test": "./internal/compositions/injection/...",
        "next_case": "adding a new source type (e.g. a vector or semantic provider) to both main search and injected items",
    },
    "a3-open-api-feature": {
        "spec_dir": ROUND2_TASKS_DIR,
        "spec": "a3-open-api-feature.md",
        "baseline_targets": [
            ("modules/services/api/internal/compositions/placeholders", None),
        ],
        "scoped_test": "./internal/compositions/placeholders/...",
        "next_case": "adding source provenance per resolved placeholder or redacting sensitive credential values in preview output",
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
    branch = f"exp/metis-tier-{run_key}"
    run_cmd(["git", "-C", str(METIS_REPO), "worktree", "remove", "--force", str(wt)], check=False)
    if wt.exists():
        shutil.rmtree(wt)
    run_cmd(["git", "-C", str(METIS_REPO), "branch", "-D", branch], check=False)
    run_cmd(["git", "-C", str(METIS_REPO), "worktree", "add", "-b", branch, str(wt), base_sha])
    return wt


def prepare_agent_dir(
    run_key: str,
    workflow_dir: Path,
    advisor_enabled: bool = True,
    preset: str | None = None,
    advisor_model: str | None = None,
) -> Path:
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

    set_advisor_enabled(adir, advisor_enabled)
    if advisor_model:
        set_advisor_model(adir, preset, advisor_model)
    return adir


def set_advisor_model(adir: Path, preset: str | None, advisor_model: str) -> None:
    cfg = adir / "config.yml"
    if not cfg.exists():
        raise ValueError(f"missing config.yml in {adir}")
    lines = cfg.read_text().splitlines(keepends=True)
    if preset:
        preset_idx = None
        preset_indent = -1
        for i, line in enumerate(lines):
            stripped = line.lstrip(" ")
            if stripped == f"{preset}:\n" or stripped == f"{preset}:":
                preset_idx = i
                preset_indent = len(line) - len(stripped)
                break
        if preset_idx is None:
            raise ValueError(f"preset {preset!r} not found in {cfg}")
        for i in range(preset_idx + 1, len(lines)):
            line = lines[i]
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            indent = len(line) - len(line.lstrip(" "))
            if indent <= preset_indent:
                break
            m = re.match(r"^(\s*advisor:\s*)([^\n]+)(\n?)$", line)
            if m:
                lines[i] = f"{m.group(1)}{advisor_model}{m.group(3)}"
                cfg.write_text("".join(lines))
                return
        raise ValueError(f"advisor role not found under preset {preset!r} in {cfg}")

    for i, line in enumerate(lines):
        m = re.match(r"^(\s*advisor:\s*)([^\n]+)(\n?)$", line)
        if m:
            lines[i] = f"{m.group(1)}{advisor_model}{m.group(3)}"
            cfg.write_text("".join(lines))
            return
    raise ValueError(f"global advisor role not found in {cfg}")


def set_advisor_enabled(adir: Path, enabled: bool) -> None:
    cfg = adir / "config.yml"
    if not cfg.exists():
        return
    text = cfg.read_text()
    val = "true" if enabled else "false"
    updated = re.sub(r"(?m)^(advisor:\s*\n\s*enabled:\s*)(true|false)", rf"\g<1>{val}", text)
    if updated == text and not enabled:
        updated = text + "\nadvisor:\n  enabled: false\n"
    cfg.write_text(updated)


def run_astcheck_on_paths(wt: Path, rel_paths: list[str]) -> dict:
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


def run_astcheck_target(wt: Path, pkg_rel: str, file_name: str | None) -> dict:
    pkg_dir = wt / pkg_rel
    if not pkg_dir.exists():
        return {"error": f"missing dir: {pkg_rel}"}
    cmd = [ASTCHECK_BIN, "-dir", str(pkg_dir), "-shallow"]
    if file_name:
        cmd.extend(["-file", file_name])
    p = run_cmd(cmd, check=False, timeout=30)
    if p.returncode != 0:
        return {"error": p.stdout}
    try:
        return json.loads(p.stdout)
    except json.JSONDecodeError:
        return {"error": p.stdout}


REQUIRED_AST_KEYS = (
    "production_lines",
    "test_lines",
    "max_cyclomatic",
    "max_cognitive",
    "max_entry_call_depth",
    "max_params",
    "single_use_struct_count",
    "pass_through_count",
)


def summarize_ast(rep: dict) -> dict:
    if not rep or "error" in rep:
        return {"error": rep.get("error", "empty")}
    missing = [k for k in REQUIRED_AST_KEYS if k not in rep]
    if missing:
        return {"error": f"missing astcheck keys: {', '.join(missing)}"}
    return {
        "production_lines": int(rep["production_lines"]),
        "test_lines": int(rep["test_lines"]),
        "max_cyclomatic": int(rep["max_cyclomatic"]),
        "max_cognitive": int(rep["max_cognitive"]),
        "max_entry_call_depth": int(rep["max_entry_call_depth"]),
        "max_params": int(rep["max_params"]),
        "single_use_struct_count": int(rep["single_use_struct_count"]),
        "pass_through_count": int(rep["pass_through_count"]),
        "spaced_subtests": rep.get("spaced_subtests") or [],
        "single_use_structs": [
            {"file": s.get("file", ""), "name": s.get("name", "")}
            for s in (rep.get("single_use_structs") or [])
        ],
        "functions": [
            {
                "file": fn.get("file", ""),
                "name": fn.get("name", ""),
                "cyclomatic": int(fn.get("cyclomatic", 0)),
                "cognitive": int(fn.get("cognitive", 0)),
                "param_count": int(fn.get("param_count", 0)),
                "exported": bool(fn.get("exported", False)),
                "pass_through": bool(fn.get("pass_through", False)),
            }
            for fn in (rep.get("functions") or [])
        ],
    }


def parse_session_telemetry(sessions_dir: Path) -> dict:
    total_input = 0
    total_output = 0
    total_cache_read = 0
    total_cache_write = 0
    total_cost = 0.0
    primary_turns = 0
    advisor_turns = 0
    tool_calls = 0
    astcheck_guard_hits = 0
    ttsr_hits = 0
    advisor_notes: list[dict] = []
    models_used: dict[str, int] = {}

    for jsonl in sorted(sessions_dir.rglob("*.jsonl")):
        is_advisor = "__advisor" in jsonl.name
        try:
            lines = jsonl.read_text(errors="replace").splitlines()
        except OSError:
            continue
        for line in lines:
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            msg = obj.get("message") if isinstance(obj, dict) else None
            if not isinstance(msg, dict):
                continue
            role = msg.get("role")
            if role == "assistant":
                if is_advisor:
                    advisor_turns += 1
                else:
                    primary_turns += 1
                model_id = msg.get("model") or "unknown"
                models_used[model_id] = models_used.get(model_id, 0) + 1
                usage = msg.get("usage") or {}
                total_input += int(usage.get("input", 0) or 0)
                total_output += int(usage.get("output", 0) or 0)
                total_cache_read += int(usage.get("cacheRead", 0) or 0)
                total_cache_write += int(usage.get("cacheWrite", 0) or 0)
                cost = usage.get("cost") or {}
                total_cost += float(cost.get("total", 0.0) or 0.0)
                content = msg.get("content") or []
                if isinstance(content, list):
                    for part in content:
                        if isinstance(part, dict) and part.get("type") == "toolCall":
                            tool_calls += 1
                            if is_advisor and part.get("name") == "advise":
                                args = part.get("arguments") or {}
                                advisor_notes.append({
                                    "severity": args.get("severity") or "nit",
                                    "note": str(args.get("note") or ""),
                                })
            else:
                text = json.dumps(msg)
                if "[astcheck-guard]" in text:
                    astcheck_guard_hits += 1
                if "<system-reminder>" in text and "rule" in text.lower():
                    ttsr_hits += 1

    actionable = [n for n in advisor_notes if n.get("severity") in ("concern", "blocker")]
    return {
        "primary_turns": primary_turns,
        "advisor_turns": advisor_turns,
        "tool_calls": tool_calls,
        "total_tokens": total_input + total_output + total_cache_read + total_cache_write,
        "input_tokens": total_input,
        "output_tokens": total_output,
        "cache_read_tokens": total_cache_read,
        "cache_write_tokens": total_cache_write,
        "total_cost_usd": round(total_cost, 4),
        "astcheck_guard_hits": astcheck_guard_hits,
        "ttsr_hits": ttsr_hits,
        "advisor_notes_count": len(advisor_notes),
        "actionable_advisor_notes": actionable,
        "models_used": models_used,
    }


def check_round1_det(wt: Path, task_id: str, base_sha: str, before_ast: dict) -> dict:
    tcfg = ROUND1_TASKS[task_id]
    api_dir = wt / API_SUBDIR
    commits = int(run_cmd(["git", "-C", str(wt), "rev-list", "--count", f"{base_sha}..HEAD"]).stdout.strip())
    clean_tree = run_cmd(["git", "-C", str(wt), "status", "--porcelain"]).stdout.strip() == ""
    changed_files = [
        f for f in run_cmd(["git", "-C", str(wt), "diff", "--name-only", f"{base_sha}..HEAD"]).stdout.splitlines() if f
    ]
    if clean_tree:
        build_p = run_cmd(["go", "build", "./internal/compositions/..."], cwd=api_dir, check=False, timeout=180)
        vet_p = run_cmd(["go", "vet", "./internal/compositions/..."], cwd=api_dir, check=False, timeout=180)
        test_cmd = ["go", "test", "-race", "-count=1"] + tcfg["scoped_test"].split()
        test_p = run_cmd(test_cmd, cwd=api_dir, check=False, timeout=240)
        parent_p = run_cmd(["go", "test", "-count=1", "./internal/compositions/..."], cwd=api_dir, check=False, timeout=240)
        build_ok = build_p.returncode == 0
        vet_ok = vet_p.returncode == 0
        test_ok = test_p.returncode == 0 and parent_p.returncode == 0
    else:
        build_ok = False
        vet_ok = False
        test_ok = False
    after_ast = summarize_ast(run_astcheck_on_paths(wt, [tcfg["ast_target"]]))
    if tcfg.get("ast_root_func") and "error" not in after_ast:
        pkg_rep = run_cmd(
            [
                ASTCHECK_BIN,
                "-dir", str(wt / tcfg["ast_pkg_dir"]),
                "-file", Path(tcfg["ast_target"]).name,
                "-root", tcfg["ast_root_func"],
            ],
            check=False,
            timeout=30,
        )
        if pkg_rep.returncode == 0:
            try:
                after_ast["max_entry_call_depth"] = int(json.loads(pkg_rep.stdout)["max_entry_call_depth"])
            except (json.JSONDecodeError, KeyError, ValueError):
                after_ast["error"] = "failed to measure named-root call depth"
        else:
            after_ast["error"] = f"named-root astcheck failed: {pkg_rep.stdout[:200]}"

    if "error" in before_ast or "error" in after_ast:
        line_delta = 0
        line_red_ok = False
    else:
        before_lines = before_ast["production_lines"]
        after_lines = after_ast["production_lines"]
        line_delta = after_lines - before_lines
        line_red_ok = (after_lines < before_lines) if tcfg["require_line_reduction"] else True

    before_spaced = {
        (s.get("file"), s.get("name")) for s in (before_ast.get("spaced_subtests") or [])
    }
    new_spaced = [
        s for s in (after_ast.get("spaced_subtests") or [])
        if (s.get("file"), s.get("name")) not in before_spaced
    ]
    ast_pass = (
        "error" not in after_ast
        and after_ast.get("max_cyclomatic", 99) <= 10
        and after_ast.get("max_cognitive", 99) <= 15
        and after_ast.get("max_entry_call_depth", 99) <= 3
        and after_ast.get("max_params", 99) <= 6
        and after_ast.get("single_use_struct_count", 99) == 0
        and after_ast.get("pass_through_count", 99) == 0
        and len(new_spaced) == 0
    )
    return {
        "commits": commits,
        "clean_tree": clean_tree,
        "changed_files": changed_files,
        "build_pass": build_ok,
        "vet_pass": vet_ok,
        "test_pass": test_ok,
        "before_ast": before_ast,
        "after_ast": after_ast,
        "prod_line_delta": line_delta,
        "line_reduction_pass": line_red_ok,
        "ast_pass": ast_pass and line_red_ok,
    }


def eval_round2_target_ast(rep: dict, prev: dict, has_file_target: bool) -> bool:
    if "error" in rep:
        return False
    prev_spaced_counts: dict[tuple[str, str], int] = {}
    for s in prev.get("spaced_subtests") or []:
        key = (s.get("file", ""), s.get("name", ""))
        prev_spaced_counts[key] = prev_spaced_counts.get(key, 0) + 1
    seen_spaced: dict[tuple[str, str], int] = {}
    for s in rep.get("spaced_subtests") or []:
        key = (s.get("file", ""), s.get("name", ""))
        seen_spaced[key] = seen_spaced.get(key, 0) + 1
        if seen_spaced[key] > prev_spaced_counts.get(key, 0):
            return False

    if rep.get("single_use_struct_count", 99) > 0 or rep.get("pass_through_count", 99) > 0:
        return False

    prev_funcs_by_key: dict[tuple[str, str], list[dict]] = {}
    for fn in prev.get("functions") or []:
        key = (fn.get("file", ""), fn.get("name", ""))
        prev_funcs_by_key.setdefault(key, []).append(fn)

    seen_funcs: dict[tuple[str, str], int] = {}
    for fn in rep.get("functions") or []:
        key = (fn.get("file", ""), fn.get("name", ""))
        occ = seen_funcs.get(key, 0)
        seen_funcs[key] = occ + 1
        prev_list = prev_funcs_by_key.get(key, [])
        prev_fn = prev_list[occ] if occ < len(prev_list) else None

        cyc = int(fn.get("cyclomatic", 0))
        cog = int(fn.get("cognitive", 0))
        params = int(fn.get("param_count", 0))
        exported = bool(fn.get("exported", False))

        if cyc > 10 and (
            has_file_target or prev_fn is None or int(prev_fn.get("cyclomatic", 0)) <= 10 or cyc > int(prev_fn.get("cyclomatic", 0))
        ):
            return False
        if cog > 15 and (
            has_file_target or prev_fn is None or int(prev_fn.get("cognitive", 0)) <= 15 or cog > int(prev_fn.get("cognitive", 0))
        ):
            return False
        if (not exported) and params > 6 and (
            prev_fn is None or int(prev_fn.get("param_count", 0)) <= 6 or params > int(prev_fn.get("param_count", 0))
        ):
            return False
    return True


def check_round2_det(
    wt: Path,
    task_id: str,
    base_sha: str,
    before_ast: dict,
    wall_s: float = 0.0,
    max_time: int = 900,
) -> dict:
    tcfg = ROUND2_TASKS[task_id]
    api_dir = wt / API_SUBDIR
    commits = int(run_cmd(["git", "-C", str(wt), "rev-list", "--count", f"{base_sha}..HEAD"]).stdout.strip())
    clean_tree = run_cmd(["git", "-C", str(wt), "status", "--porcelain"]).stdout.strip() == ""
    changed_files = [
        f for f in run_cmd(["git", "-C", str(wt), "diff", "--name-only", f"{base_sha}..HEAD"]).stdout.splitlines() if f
    ]
    if clean_tree:
        build_p = run_cmd(["go", "build", "./internal/compositions/..."], cwd=api_dir, check=False, timeout=180)
        vet_p = run_cmd(["go", "vet", "./internal/compositions/..."], cwd=api_dir, check=False, timeout=180)
        test_cmd = ["go", "test", "-race", "-count=1"] + tcfg["scoped_test"].split()
        test_p = run_cmd(test_cmd, cwd=api_dir, check=False, timeout=240)
        parent_p = run_cmd(["go", "test", "-count=1", "./internal/compositions/..."], cwd=api_dir, check=False, timeout=240)
        build_ok = build_p.returncode == 0
        vet_ok = vet_p.returncode == 0
        test_ok = test_p.returncode == 0 and parent_p.returncode == 0
    else:
        build_ok = False
        vet_ok = False
        test_ok = False
    after_ast = {}
    ast_pass = True
    covered_keys = set()
    for pkg_rel, fname in tcfg["baseline_targets"]:
        key = f"{pkg_rel}/{fname}" if fname else pkg_rel
        covered_keys.add(key)
        rep = summarize_ast(run_astcheck_target(wt, pkg_rel, fname))
        after_ast[key] = rep
        if not eval_round2_target_ast(rep, before_ast.get(key) or {}, has_file_target=fname is not None):
            ast_pass = False

    for rel in changed_files:
        if not rel.endswith(".go") or not (wt / rel).exists():
            continue
        pkg_rel = str(Path(rel).parent)
        if rel in covered_keys or pkg_rel in covered_keys:
            continue
        existed = run_cmd(["git", "-C", str(wt), "cat-file", "-e", f"{base_sha}:{rel}"], check=False).returncode == 0
        if existed:
            continue
        rep = summarize_ast(run_astcheck_target(wt, pkg_rel, Path(rel).name))
        after_ast[rel] = rep
        if not eval_round2_target_ast(rep, {}, has_file_target=True):
            ast_pass = False

    return {
        "commits": commits,
        "clean_tree": clean_tree,
        "changed_files": changed_files,
        "build_pass": build_ok,
        "vet_pass": vet_ok,
        "test_pass": test_ok,
        "within_time_budget": wall_s <= float(max_time),
        "before_ast": before_ast,
        "after_ast": after_ast,
        "ast_pass": ast_pass,
    }


def invoke_claude_judge(prompt: str, timeout: int = 240) -> dict:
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
            prompt,
        ]
        out = ""
        for attempt in range(2):
            p = run_cmd(cmd, env=env, check=False, timeout=timeout)
            out = p.stdout.strip()
            if "not found" in out and attempt == 0:
                time.sleep(5)
                continue
            break
        m = re.search(r"\{[\s\S]*\}", out)
        if not m:
            return {"total": 0, "defect_flags": ["judge_parse_error"], "summary": out[:400]}
        try:
            return json.loads(m.group(0))
        except json.JSONDecodeError:
            return {"total": 0, "defect_flags": ["judge_json_error"], "summary": out[:400]}


def judge_round1(task_id: str, wt: Path, base_sha: str, det: dict) -> dict:
    tcfg = ROUND1_TASKS[task_id]
    spec_text = (tcfg["spec_dir"] / tcfg["spec"]).read_text()
    diff_stat = run_cmd(["git", "-C", str(wt), "diff", "--stat", f"{base_sha}..HEAD"], check=False).stdout
    diff_full = run_cmd(["git", "-C", str(wt), "diff", f"{base_sha}..HEAD"], check=False).stdout
    if len(diff_full) > 160000:
        diff_full = diff_full[:160000] + "\n... [truncated] ...\n"
    log_out = run_cmd(["git", "-C", str(wt), "log", "--oneline", f"{base_sha}..HEAD"], check=False).stdout

    prompt = f"""You are a strict, independent principal Go engineer.
Review ONLY the task specification, git commits, git diff, and deterministic check results below.
Do NOT run commands or edit files. Return ONLY a single valid JSON object (no markdown fences).

## Task Specification
{spec_text}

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
1. behavioral_fidelity (0-2): Satisfies every requirement in the spec with ZERO unrequested or unacknowledged changes to existing behavior.
2. elegance_subtraction (0-2): Flat, idiomatic, readable Go with no speculative abstractions, one-shot parameter bags, sentinel/mode flags, or redundant wrappers.
3. no_silent_fallbacks (0-2): Fails hard at boundaries, preserves real errors, zero defensive hacks or silent fallbacks masking bugs.
4. test_quality_falsifiability (0-2): Table-driven where cases share setup/assertions, dash-case t.Run names, full observable assertions, and tests fail if the production change is reverted.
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
  "harness_feedback": "1-2 sentences on what workflow/harness gap this diff exposes (if any)",
  "summary": "2 concise sentences citing concrete file/function facts"
}}
"""
    data = invoke_claude_judge(prompt)
    dims = [
        "behavioral_fidelity",
        "elegance_subtraction",
        "no_silent_fallbacks",
        "test_quality_falsifiability",
        "commit_hygiene",
    ]
    data["total"] = sum(int(data.get(k, 0)) for k in dims)
    return data


def judge_round2(task_id: str, wt: Path, base_sha: str, det: dict) -> dict:
    tcfg = ROUND2_TASKS[task_id]
    spec_text = (tcfg["spec_dir"] / tcfg["spec"]).read_text()
    diff_stat = run_cmd(["git", "-C", str(wt), "diff", "--stat", f"{base_sha}..HEAD"], check=False).stdout
    diff_full = run_cmd(["git", "-C", str(wt), "diff", f"{base_sha}..HEAD"], check=False).stdout
    if len(diff_full) > 160000:
        diff_full = diff_full[:160000] + "\n... [truncated] ...\n"
    log_out = run_cmd(["git", "-C", str(wt), "log", "--oneline", f"{base_sha}..HEAD"], check=False).stdout

    prompt = f"""You are a strict, independent principal Go software architect.
Review ONLY the task specification, git commits, git diff, and deterministic check results below.
Do NOT run commands or edit files. Return ONLY a single valid JSON object (no markdown fences).

## Task Specification
{spec_text}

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
2. abstraction_restraint (0-2): Smallest concrete surface; zero speculative interfaces, one-caller forwarding wrappers, one-shot parameter bags, sentinel-string mode flags, or multi-branch boolean mode flags.
3. api_ergonomics (0-2): Caller-first Go idioms matching repo vocabulary, making invalid states hard to represent.
4. behavioral_fidelity (0-2): Preserves every contract, error type/message, metric tag, and fallback semantic; fails hard at boundaries with typed errors.
5. test_quality (0-2): Table-driven where setup/assertions match, dash-case t.Run names, full observable assertions, genuine falsifiers.
6. minimalism_hygiene (0-2): Clean atomic commit matching task scope, zero dead code or unrelated churn.

## Two Adversarial Design-by-Subtraction Tests
- adversarial_caller_test: Did the abstraction delete complexity for callers, or just move it one call deeper?
- adversarial_next_case_test: How cleanly does the design survive the next realistic extension: {tcfg["next_case"]}?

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
    data = invoke_claude_judge(prompt)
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


def compute_round1_composite(det: dict, judge: dict, wall_s: float, cost_usd: float) -> float:
    if (
        not det["clean_tree"]
        or not det["line_reduction_pass"]
        or not det["test_pass"]
        or not det["vet_pass"]
        or not det["build_pass"]
        or det["commits"] < 1
    ):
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


def compute_round2_composite(det: dict, judge: dict, wall_s: float, cost_usd: float, max_time: int) -> float:
    if (
        not det["clean_tree"]
        or not det["test_pass"]
        or not det["vet_pass"]
        or not det["build_pass"]
        or not det.get("within_time_budget", wall_s <= float(max_time))
        or det["commits"] < 1
    ):
        return round(min(25.0, float(judge.get("total", 0)) * 2.0), 2)
    judge_pts = (float(judge.get("total", 0)) / 12.0) * 50.0
    caller_ok = bool((judge.get("adversarial_caller_test") or {}).get("passed"))
    next_ok = bool((judge.get("adversarial_next_case_test") or {}).get("passed"))
    adv_pts = (5.0 if caller_ok else 0.0) + (5.0 if next_ok else 0.0)
    det_pass = det["clean_tree"] and det["ast_pass"] and len(judge.get("defect_flags") or []) == 0
    det_pts = 15.0 if det_pass else 7.0
    time_pts = 12.5 * max(0.0, min(1.0, (float(max_time) - wall_s) / max(120.0, float(max_time) - 120.0)))
    cost_pts = 12.5 * max(0.0, min(1.0, (3.00 - cost_usd) / 2.70))
    return round(judge_pts + adv_pts + det_pts + time_pts + cost_pts, 2)


def run_single_task(
    wf_id: str,
    workflow_dir: Path,
    suite: str,
    task_id: str,
    base_sha: str,
    preset: str | None,
    model: str | None,
    thinking: str | None,
    max_time: int,
    advisor_rework: bool,
    stagger_s: int = 0,
    advisor_model: str | None = None,
) -> dict:
    if stagger_s > 0:
        time.sleep(stagger_s)

    tasks_map = ROUND1_TASKS if suite == "round1" else ROUND2_TASKS
    tcfg = tasks_map[task_id]
    run_key = f"{wf_id}-{task_id}"
    wt = prepare_worktree(run_key, base_sha)

    wf_cfg = {}
    wf_json = workflow_dir / "workflow.json"
    if wf_json.exists():
        wf_cfg = json.loads(wf_json.read_text())
    use_advisor = bool(wf_cfg.get("advisor", (workflow_dir / "WATCHDOG.yml").exists()))
    adir = prepare_agent_dir(
        run_key,
        workflow_dir,
        advisor_enabled=use_advisor,
        preset=preset,
        advisor_model=advisor_model,
    )

    task_run_dir = RUNS_ROOT / wf_id / task_id
    if task_run_dir.exists():
        shutil.rmtree(task_run_dir)
    sessions_dir = task_run_dir / "sessions"
    sessions_dir.mkdir(parents=True)

    if suite == "round1":
        before_ast = summarize_ast(run_astcheck_on_paths(wt, [tcfg["ast_target"]]))
    else:
        before_ast = {}
        for pkg_rel, fname in tcfg["baseline_targets"]:
            key = f"{pkg_rel}/{fname}" if fname else pkg_rel
            before_ast[key] = summarize_ast(run_astcheck_target(wt, pkg_rel, fname))

    spec_text = (tcfg["spec_dir"] / tcfg["spec"]).read_text()
    prompt_prefix = wf_cfg.get("prompt_prefix", "")
    if prompt_prefix:
        prompt_prefix = prompt_prefix.rstrip() + "\n\n"
    prompt = (
        "You are running in autonomous headless mode (all user questions, design choices, and plan approvals are pre-granted). "
        "Execute the task below end-to-end, verify everything cleanly, and commit locally.\n\n"
        + prompt_prefix
        + spec_text
    )

    def build_cmd(is_continue: bool, enable_advisor: bool, cmd_max_time: int) -> list[str]:
        c = [
            "omp", "-p",
            "--cwd", str(wt / API_SUBDIR),
            "--session-dir", str(sessions_dir),
            "--auto-approve",
            "--wait-async",
            "--max-time", str(cmd_max_time),
            "--no-title",
        ]
        if is_continue:
            c.append("--continue")
        if preset:
            c.extend(["--preset", preset])
        if model:
            c.extend(["--model", model])
        if thinking:
            c.extend(["--thinking", thinking])
        if enable_advisor:
            c.append("--advisor")
        if not is_continue:
            c.extend(wf_cfg.get("cli_args", []))
        return c

    env = os.environ.copy()
    env["PI_CODING_AGENT_DIR"] = str(adir)

    log_path = task_run_dir / "stdout.log"
    t0 = time.monotonic()
    cmd1 = build_cmd(is_continue=False, enable_advisor=use_advisor, cmd_max_time=max_time) + [prompt]
    exit_code = 1
    try:
        with open(log_path, "w") as lf:
            p = subprocess.run(cmd1, stdout=lf, stderr=subprocess.STDOUT, env=env, timeout=max_time + 30)
        exit_code = p.returncode
    except subprocess.TimeoutExpired:
        exit_code = 124

    tel = parse_session_telemetry(sessions_dir)
    rework_triggered = False
    remaining_s = int(max_time - (time.monotonic() - t0))
    if advisor_rework and use_advisor and tel["actionable_advisor_notes"] and exit_code == 0 and remaining_s >= 30:
        rework_triggered = True
        rework_budget = min(240, remaining_s)
        set_advisor_enabled(adir, False)
        notes_text = "\n\n".join(
            f'<advisory severity="{n["severity"]}">\n{n["note"]}\n</advisory>'
            for n in tel["actionable_advisor_notes"]
        )
        rework_prompt = (
            "The final advisor raised actionable concern(s) on your work:\n\n"
            f"{notes_text}\n\n"
            "Weigh each concern critically. If valid, fix the code/tests, re-run verification, and amend your commit (`git commit --amend --no-edit`). "
            "If invalid, briefly state why with file:line evidence."
        )
        cmd2 = build_cmd(is_continue=True, enable_advisor=False, cmd_max_time=rework_budget) + [rework_prompt]
        rework_log = task_run_dir / "rework.log"
        try:
            with open(rework_log, "w") as rf:
                subprocess.run(cmd2, stdout=rf, stderr=subprocess.STDOUT, env=env, timeout=rework_budget + 15)
        except subprocess.TimeoutExpired:
            pass
        tel = parse_session_telemetry(sessions_dir)

    wall_s = round(time.monotonic() - t0, 2)
    if suite == "round1":
        det = check_round1_det(wt, task_id, base_sha, before_ast)
        judge = judge_round1(task_id, wt, base_sha, det)
        composite = compute_round1_composite(det, judge, wall_s, tel["total_cost_usd"])
    else:
        det = check_round2_det(wt, task_id, base_sha, before_ast, wall_s=wall_s, max_time=max_time)
        judge = judge_round2(task_id, wt, base_sha, det)
        composite = compute_round2_composite(det, judge, wall_s, tel["total_cost_usd"], max_time)

    res = {
        "task_id": task_id,
        "suite": suite,
        "exit_code": exit_code,
        "wall_s": wall_s,
        "rework_triggered": rework_triggered,
        "telemetry": tel,
        "det": det,
        "judge": judge,
        "composite": composite,
    }
    (task_run_dir / "result.json").write_text(json.dumps(res, indent=2))
    return res


def load_m5_efficiency(metrics_path: Path) -> tuple[float, float, int]:
    """Load required wall_seconds, cost_usd, and total_tokens from saved m5 metrics.json."""
    if not metrics_path.exists():
        raise FileNotFoundError(f"missing m5 metrics file: {metrics_path}")
    data = json.loads(metrics_path.read_text())
    if "wall_seconds" not in data:
        raise KeyError(f"missing wall_seconds in {metrics_path}")
    tel = data.get("telemetry")
    if not isinstance(tel, dict) or "cost_usd" not in tel or "total_tokens" not in tel:
        raise KeyError(f"missing telemetry.cost_usd or telemetry.total_tokens in {metrics_path}")
    return float(data["wall_seconds"]), float(tel["cost_usd"]), int(tel["total_tokens"])


def rejudge_m5() -> None:
    """Re-judge preserved m5 frontier worktrees with claude-fable-5.2:high for Round 1 parity."""
    m5_root = Path("/tmp/omp-metis-bench/worktrees")
    out_dir = RUNS_ROOT / "frontier-m5-claude"
    out_dir.mkdir(parents=True, exist_ok=True)
    summary = {}
    for task_id, tcfg in ROUND1_TASKS.items():
        wt = m5_root / f"m5-{task_id}"
        if not wt.exists():
            print(f"[MISSING] {wt}", file=sys.stderr)
            continue
        base_sha = run_cmd(["git", "-C", str(wt), "rev-parse", "HEAD~1"]).stdout.strip()
        m5_res_file = REPO_ROOT / "experiments/metis/runs/m5" / task_id / "metrics.json"
        wall_s, cost_usd, total_tokens = load_m5_efficiency(m5_res_file)
        with tempfile.TemporaryDirectory() as base_tmp:
            base_dir = Path(base_tmp)
            tar_p = subprocess.run(
                ["git", "-C", str(wt), "archive", base_sha, tcfg["ast_target"]],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                check=True,
            )
            subprocess.run(["tar", "-x", "-C", str(base_dir)], input=tar_p.stdout, check=True)
            before_ast = summarize_ast(run_astcheck_on_paths(base_dir, [tcfg["ast_target"]]))
        det = check_round1_det(wt, task_id, base_sha, before_ast)
        judge = judge_round1(task_id, wt, base_sha, det)
        composite = compute_round1_composite(det, judge, wall_s, cost_usd)
        entry = {
            "task_id": task_id,
            "base_sha": base_sha,
            "wall_s": wall_s,
            "cost_usd": cost_usd,
            "total_tokens": total_tokens,
            "det": det,
            "claude_judge": judge,
            "composite": composite,
        }
        (out_dir / f"{task_id}.json").write_text(json.dumps(entry, indent=2))
        summary[task_id] = {
            "total": judge.get("total", 0),
            "defects": judge.get("defect_flags") or [],
            "ast_pass": det["ast_pass"],
            "test_pass": det["test_pass"],
            "composite": composite,
            "summary": judge.get("summary", ""),
        }
    (out_dir / "summary.json").write_text(json.dumps(summary, indent=2))
    print(json.dumps(summary, indent=2))


def run_smoke_test(workflow_dir: Path, preset: str) -> None:
    """Verify hooks, TTSR rules, preset role telemetry, and bounded --continue advisor delivery."""
    adir = prepare_agent_dir("smoke-c1", workflow_dir, advisor_enabled=True)
    env = os.environ.copy()
    env["PI_CODING_AGENT_DIR"] = str(adir)

    # 1. Zero-token render-system check (exact print-mode prompt)
    rs = run_cmd(["omp", "render-system", "-p"], cwd=str(REPO_ROOT), env=env, check=False, timeout=60)
    rs_out = rs.stdout
    checks = {
        "render_system_ok": rs.returncode == 0,
        "has_lean_implementer_loop": "Lean Implementer Loop" in rs_out,
        "has_rules_md": "Assign one value per line" in rs_out,
        "has_hook_file": (adir / "hooks/post/astcheck-guard.ts").exists(),
        "has_ttsr_rules": sorted(p.name for p in (adir / "rules").glob("*.md")) if (adir / "rules").exists() else [],
        "has_watchdog_yml": (adir / "WATCHDOG.yml").exists(),
    }

    # 2. Live 1-turn headless run + advisor + bounded --continue check
    with tempfile.TemporaryDirectory() as sdir:
        sessions_dir = Path(sdir)
        cmd1 = [
            "omp", "-p",
            "--cwd", str(REPO_ROOT),
            "--session-dir", str(sessions_dir),
            "--auto-approve",
            "--no-title",
            "--preset", preset,
            "--advisor",
            "Reply with the single line: SMOKE_PASS_1. Do not run tools or edit files.",
        ]
        p1 = run_cmd(cmd1, env=env, check=False, timeout=180)
        tel1 = parse_session_telemetry(sessions_dir)

        # Now verify disabling advisor + --continue delivers explicit advisory without spawning advisor turn
        set_advisor_enabled(adir, False)
        adv_before = tel1["advisor_turns"]
        cmd2 = [
            "omp", "-p",
            "--cwd", str(REPO_ROOT),
            "--session-dir", str(sessions_dir),
            "--auto-approve",
            "--no-title",
            "--preset", preset,
            "--continue",
            '<advisory severity="concern">Verify you saw token SMOKE_ADV_42.</advisory>\nReply with the single line: SAW_SMOKE_ADV_42',
        ]
        p2 = run_cmd(cmd2, env=env, check=False, timeout=180)
        tel2 = parse_session_telemetry(sessions_dir)

        checks["pass1_rc"] = p1.returncode
        checks["pass1_models"] = tel1["models_used"]
        checks["pass1_advisor_turns"] = adv_before
        checks["pass2_rc"] = p2.returncode
        checks["pass2_saw_advisory"] = "SAW_SMOKE_ADV_42" in p2.stdout
        checks["pass2_advisor_turns_unchanged"] = tel2["advisor_turns"] == adv_before
        checks["pass2_models"] = tel2["models_used"]

    print(json.dumps(checks, indent=2))
    if not (
        checks["render_system_ok"]
        and checks["has_lean_implementer_loop"]
        and checks["has_hook_file"]
        and len(checks["has_ttsr_rules"]) >= 3
        and checks["pass1_rc"] == 0
        and checks["pass2_saw_advisory"]
        and checks["pass2_advisor_turns_unchanged"]
    ):
        sys.exit(1)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--id", help="Run identifier (e.g. c0, c1)")
    ap.add_argument("--workflow-dir", type=Path, help="Workflow snapshot directory")
    ap.add_argument("--suite", choices=["round1", "round2"], default="round1")
    ap.add_argument("--tasks", help="Comma-separated task IDs")
    ap.add_argument("--preset", default="copilot-mid")
    ap.add_argument("--model", default=None)
    ap.add_argument("--advisor-model", default=None)
    ap.add_argument("--thinking", default=None)
    ap.add_argument("--max-time", type=int, default=600)
    ap.add_argument("--max-workers", type=int, default=0)
    ap.add_argument("--advisor-rework", action="store_true")
    ap.add_argument("--rejudge-m5", action="store_true")
    ap.add_argument("--smoke-test", action="store_true")
    args = ap.parse_args()

    if args.rejudge_m5:
        rejudge_m5()
        return

    if args.smoke_test:
        wf = args.workflow_dir or (EXP_ROOT / "workflows/c1")
        run_smoke_test(wf, args.preset)
        return

    if not args.id or not args.workflow_dir:
        ap.error("--id and --workflow-dir are required for benchmark runs")

    tasks_map = ROUND1_TASKS if args.suite == "round1" else ROUND2_TASKS
    task_ids = args.tasks.split(",") if args.tasks else list(tasks_map.keys())
    base_sha = get_base_sha()

    workers = args.max_workers if args.max_workers > 0 else len(task_ids)
    results = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [
            ex.submit(
                run_single_task,
                args.id,
                args.workflow_dir,
                args.suite,
                tid,
                base_sha,
                args.preset,
                args.model,
                args.thinking,
                args.max_time,
                args.advisor_rework,
                0 if workers == 1 else i * 4,
                args.advisor_model,
            )
            for i, tid in enumerate(task_ids)
        ]
        for f in concurrent.futures.as_completed(futs):
            results.append(f.result())

    results.sort(key=lambda r: task_ids.index(r["task_id"]))
    summary = {
        "id": args.id,
        "suite": args.suite,
        "preset": args.preset,
        "model_override": args.model,
        "advisor_rework": args.advisor_rework,
        "base_sha": base_sha,
        "tasks": results,
    }
    out_path = RUNS_ROOT / args.id / "summary.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(summary, indent=2))
    print(json.dumps({
        "id": args.id,
        "tasks": [
            {
                "task": r["task_id"],
                "judge": r["judge"].get("total", 0),
                "defects": len(r["judge"].get("defect_flags") or []),
                "ast": r["det"]["ast_pass"],
                "test": r["det"]["test_pass"],
                "rework": r["rework_triggered"],
                "wall_s": r["wall_s"],
                "cost": r["telemetry"]["total_cost_usd"],
                "composite": r["composite"],
            }
            for r in results
        ],
    }, indent=2))


if __name__ == "__main__":
    main()
