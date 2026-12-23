#!/usr/bin/env python3
"""Run and judge local-model refactors against ondemand-plugin.

Fixes the benchmark harness gaps from the metis-tier sweep:
- one pinned base SHA, verified for every run
- candidate gates run against a clean snapshot of the committed HEAD
- dirty worktrees, timeout/incomplete runs, and model-side paid calls cannot win
- repo-native gates: build/vet/lint/test, coverage loss <= 2.0 points,
  metrics-check against the pinned base baseline, and target-package metrics
- local candidate models only; DeepSeek v4.1 1214 is the only paid verifier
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

BENCH_ROOT = Path(__file__).resolve().parent
EXP_ROOT = BENCH_ROOT.parent
REPO_ROOT = EXP_ROOT.parent.parent
TASKS_DIR = EXP_ROOT / "tasks"
RUNS_ROOT = EXP_ROOT / "runs"
DEFAULT_WORKFLOW_DIR = EXP_ROOT / "workflows/lean-loop"
DEFAULT_REPO = Path("/home/benkalmus/repos/ondemand-plugin")
DEFAULT_BASE_SHA = "2ca5f56e9475c3f8401fe881638e1ea563969a87"
DEFAULT_JUDGE_MODEL = "openrouter/deepseek/deepseek-v4.1-flash-1214"
DEFAULT_JUDGE_THINKING = "high"
WORKTREE_ROOT = Path("/tmp/omp-ondemand-refactor/worktrees")
AGENT_ROOT = Path("/tmp/omp-ondemand-refactor/agents")
BASE_CACHE_DIR = RUNS_ROOT / "_base"
COVERAGE_LOSS_LIMIT = 2.0
COGNITIVE_HOTSPOT = 15
CYCLOMATIC_HOTSPOT = 15
DIFF_LIMIT = 160000
SKIP_AGENT_COPY = {
    "workflow.json",
    "README.md",
    "agent.db",
    "agent.db-shm",
    "agent.db-wal",
    "models.yml",
    "models.db",
    "config.yml.lock",
    "sessions",
}

LOCAL_CANDIDATES = {
    "qwen4": {"preset": "local-qwen4-strata", "model": "llama-cpp/qwen4-35b-a3b-balanced"},
    "inkling": {"preset": "local-inkling2mini-strata", "model": "llama-cpp/inkling2mini-strata"},
    "muse": {"preset": "local-muse-glimmer-strata", "model": "llama-cpp/muse-glimmer-1.5-strata"},
    "flint": {"preset": "local-flint-1.1", "model": "llama-cpp/flint-1.1-llamacpp"},
    "tess": {"preset": "local-tess-strata", "model": "llama-cpp/tess-4.5-strata"},
}

TASKS = {
    "types-matcher-simplification": {
        "spec": "types-matcher-simplification.md",
        "target_packages": ["internal/types", "internal/matcher/compare", "internal/store"],
        "core_packages": ["internal/types", "internal/matcher/compare"],
        "next_case": "adding a new facet dimension or a new comparer entity without duplicating the codec or field-composition rules",
        "astcheck_roots": {
            "internal/matcher/compare": ["MatchesGroup", "CompareGroup", "CompareFile"],
        },
        "acceptance_criteria": {
            "facet_codec_single_owner": "One canonical facet codec owner in internal/types; store no longer duplicates MarshalFacets/UnmarshalFacets.",
            "comparer_duplication_removed": "Duplicated comparer field-composition paths are consolidated or removed without changing scores, weights, floors, or tie-breaks.",
            "additional_weakness_named": "At least one additional concrete weakness is named with file:line in the commit body.",
            "tests_verify_contract": "Tests verify observable contracts, including nil/empty and invalid inputs, not only internal round trips.",
        },
    },
}

JUDGE_DIMS = [
    "behavioral_fidelity",
    "boundary_ownership",
    "abstraction_restraint",
    "api_ergonomics",
    "test_quality",
    "minimalism_hygiene",
]


def run_cmd(cmd, cwd=None, env=None, timeout=120):
    try:
        p = subprocess.run(
            cmd,
            cwd=cwd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=timeout,
        )
        return subprocess.CompletedProcess(cmd, p.returncode, p.stdout, None)
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout or ""
        if isinstance(out, bytes):
            out = out.decode(errors="replace")
        return subprocess.CompletedProcess(cmd, 124, out + f"\nTIMEOUT after {timeout}s\n", None)
    except FileNotFoundError as exc:
        return subprocess.CompletedProcess(cmd, 127, str(exc), None)


def git(repo, *args, check=False, timeout=60):
    p = run_cmd(["git", "-C", str(repo), *map(str, args)], timeout=timeout)
    if check and p.returncode != 0:
        raise RuntimeError(f"git {' '.join(map(str, args))} failed:\n{p.stdout}")
    return p


def verify_base_sha(repo, base_sha):
    p = git(repo, "rev-parse", "--verify", f"{base_sha}^{{commit}}")
    if p.returncode != 0:
        raise RuntimeError(f"unknown base SHA {base_sha}: {p.stdout}")
    actual = p.stdout.strip()
    if actual != base_sha:
        raise RuntimeError(f"base SHA mismatch: expected {base_sha}, got {actual}")
    return actual


def prepare_worktree(run_key, base_sha, repo, coverage_baseline=None):
    WORKTREE_ROOT.mkdir(parents=True, exist_ok=True)
    wt = WORKTREE_ROOT / run_key
    branch = f"exp/ondemand-refactor-{run_key}"
    git(repo, "worktree", "remove", "--force", wt)
    if wt.exists():
        shutil.rmtree(wt)
    git(repo, "branch", "-D", branch)
    p = git(repo, "worktree", "add", "-b", branch, wt, base_sha)
    if p.returncode != 0:
        raise RuntimeError(f"worktree add failed:\n{p.stdout}")
    if coverage_baseline is not None:
        (wt / ".coverage.file").write_text(f"{coverage_baseline}\n")
    return wt


def prepare_agent_dir(run_key, workflow_dir, candidate_model, preset):
    AGENT_ROOT.mkdir(parents=True, exist_ok=True)
    adir = AGENT_ROOT / run_key
    if adir.exists():
        shutil.rmtree(adir)
    adir.mkdir(parents=True)
    live = Path.home() / ".omp" / "agent"
    for name in ("agent.db", "models.yml"):
        src = live / name
        if src.exists():
            os.symlink(src, adir / name)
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

    # Force every model role in the candidate copy onto the chosen local model.
    cfg = adir / "config.yml"
    if cfg.exists():
        text = cfg.read_text()
        text = re.sub(r"\b(?:openrouter|github-copilot)/[^\s\"']+", candidate_model, text)
        text = re.sub(r"(?m)^modelPreset:.*$", f"modelPreset: {preset}", text)
        text = re.sub(r"(?m)^(advisor:\s*\n\s*enabled:\s*)(true|false)", r"\g<1>false", text)
        if "advisor:\n  enabled: false" not in text and not re.search(r"(?m)^advisor:\s*\n\s*enabled:\s*false", text):
            text += "\nadvisor:\n  enabled: false\n"
        cfg.write_text(text)

    agents_dir = adir / "agents"
    if agents_dir.exists():
        for md in agents_dir.glob("*.md"):
            text = md.read_text()
            text = re.sub(r'(?m)^model:\s*["\']?[^"\'\n]+["\']?\s*$', f'model: "{candidate_model}"', text)
            md.write_text(text)
    return adir


def make_clean_snapshot(repo, rev, dest):
    git(repo, "worktree", "remove", "--force", dest)
    if dest.exists():
        shutil.rmtree(dest)
    p = git(repo, "worktree", "add", "--detach", dest, rev)
    if p.returncode != 0:
        raise RuntimeError(f"snapshot worktree add failed for {rev}:\n{p.stdout}")
    return dest


def remove_snapshot(repo, dest):
    git(repo, "worktree", "remove", "--force", dest)
    if dest.exists():
        shutil.rmtree(dest, ignore_errors=True)


def parse_coverage(snapshot):
    p = run_cmd(["go", "tool", "cover", "-func=coverage.out"], cwd=snapshot, timeout=60)
    m = re.search(r"(?m)^total:\s+\(statements\)\s+([0-9.]+)%", p.stdout)
    return float(m.group(1)) if m else None


REPO_PACKAGE_NUMERIC_FIELDS = (
    "prodCodeLOC",
    "testCodeLOC",
    "prodFuncs",
    "testFuncs",
    "cognitiveTotal",
    "cognitiveMax",
    "cyclomaticTotal",
    "cyclomaticMax",
    "impact",
    "directSubpackages",
    "subtreePackages",
    "subtreeCodeLOC",
    "subtreeFuncs",
    "subtreeCognitive",
    "subtreeCyclomatic",
    "depth",
    "maxSubDepth",
)

ASTCHECK_PACKAGE_NUMERIC_FIELDS = (
    "production_files",
    "test_files",
    "production_lines",
    "test_lines",
    "func_count",
    "max_cyclomatic",
    "total_cyclomatic",
    "max_cognitive",
    "total_cognitive",
    "max_entry_call_depth",
    "max_params",
    "func_param_count",
    "func_field_count",
    "closure_count",
    "pass_through_count",
    "single_use_struct_count",
)


def _as_int(value, default=0):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _as_bool(value):
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value).strip().lower() in {"true", "1", "yes", "y"}


def _repo_package_summary(pkg):
    summary = {
        "dir": str(pkg.get("dir", "")).removeprefix("./").rstrip("/"),
        "importPath": pkg.get("importPath", ""),
        "name": pkg.get("name", ""),
        "prodImporters": list(pkg.get("prodImporters") or []),
        "testImporters": list(pkg.get("testImporters") or []),
    }
    for field in REPO_PACKAGE_NUMERIC_FIELDS:
        summary[field] = _as_int(pkg.get(field))
    return summary


def _repo_function_record(fn):
    return {
        "key": fn.get("key", ""),
        "package": fn.get("package", ""),
        "file": fn.get("file", ""),
        "line": _as_int(fn.get("line")),
        "cyclomatic": _as_int(fn.get("cyclomatic")),
        "cognitive": _as_int(fn.get("cognitive")),
        "maxDepth": _as_int(fn.get("maxDepth")),
        "bodyLines": _as_int(fn.get("bodyLines")),
        "callees": _as_int(fn.get("callees")),
        "callDepth": _as_int(fn.get("callDepth")),
    }


def build_repo_metric_snapshot(packages_data, functions_data):
    packages = {}
    for pkg in packages_data or []:
        summary = _repo_package_summary(pkg)
        packages[summary["dir"]] = summary
    functions = {}
    for fn in functions_data or []:
        record = _repo_function_record(fn)
        if record["key"]:
            functions[record["key"]] = record
    totals = {
        "prodCodeLOC": 0,
        "testCodeLOC": 0,
        "prodFuncs": 0,
        "testFuncs": 0,
        "cognitiveTotal": 0,
        "cyclomaticTotal": 0,
        "cognitiveMax": 0,
        "cyclomaticMax": 0,
    }
    for pkg in packages.values():
        for field in ("prodCodeLOC", "testCodeLOC", "prodFuncs", "testFuncs", "cognitiveTotal", "cyclomaticTotal"):
            totals[field] += pkg[field]
        totals["cognitiveMax"] = max(totals["cognitiveMax"], pkg["cognitiveMax"])
        totals["cyclomaticMax"] = max(totals["cyclomaticMax"], pkg["cyclomaticMax"])
    return {"packages": packages, "functions": functions, "totals": totals}


def measure_metrics(snapshot):
    p = run_cmd(["go", "run", "./tools/complexity"], cwd=snapshot, timeout=120)
    packages_path = snapshot / "metrics" / "packages.json"
    current_path = snapshot / "metrics" / "current.json"
    if p.returncode != 0 or not packages_path.exists() or not current_path.exists():
        return None, p.stdout
    try:
        packages_data = json.loads(packages_path.read_text())
        functions_data = json.loads(current_path.read_text())
    except json.JSONDecodeError:
        return None, p.stdout
    return build_repo_metric_snapshot(packages_data, functions_data), p.stdout


def resolve_astcheck_bin():
    return shutil.which("astcheck")


def normalize_astcheck_package(raw, package):
    functions = []
    for fn in raw.get("functions") or []:
        functions.append({
            "file": fn.get("file", ""),
            "name": fn.get("name", ""),
            "line": _as_int(fn.get("line")),
            "lines": _as_int(fn.get("lines")),
            "cyclomatic": _as_int(fn.get("cyclomatic")),
            "cognitive": _as_int(fn.get("cognitive")),
            "param_count": _as_int(fn.get("param_count")),
            "func_params": _as_int(fn.get("func_params")),
            "closures": _as_int(fn.get("closures")),
            "pass_through": _as_bool(fn.get("pass_through")),
            "exported": _as_bool(fn.get("exported")),
        })
    functions.sort(key=lambda fn: (fn["name"], fn["line"], fn["file"]))
    summary = {"package": package}
    for field in ASTCHECK_PACKAGE_NUMERIC_FIELDS:
        summary[field] = _as_int(raw.get(field))
    summary["functions"] = functions
    return summary


def normalize_astcheck_root(raw, root):
    return {
        "root": root,
        "max_cyclomatic": _as_int(raw.get("max_cyclomatic")),
        "total_cyclomatic": _as_int(raw.get("total_cyclomatic")),
        "max_cognitive": _as_int(raw.get("max_cognitive")),
        "total_cognitive": _as_int(raw.get("total_cognitive")),
        "max_entry_call_depth": _as_int(raw.get("max_entry_call_depth")),
    }


def measure_astcheck(snapshot, target_packages, astcheck_roots=None):
    binary = resolve_astcheck_bin()
    if not binary:
        return {
            "available": False,
            "error": "astcheck binary not found",
            "packages": {},
            "roots": {},
            "errors": {},
        }
    packages = {}
    roots = {}
    errors = {}
    for package in target_packages or []:
        p = run_cmd([binary, "-dir", package, "-shallow"], cwd=snapshot, timeout=60)
        if p.returncode != 0:
            errors[package] = p.stdout[-1000:]
            continue
        try:
            packages[package] = normalize_astcheck_package(json.loads(p.stdout), package)
        except json.JSONDecodeError:
            errors[package] = "astcheck returned invalid JSON"
            continue
        for root in (astcheck_roots or {}).get(package, []):
            rp = run_cmd([binary, "-dir", package, "-root", root, "-shallow"], cwd=snapshot, timeout=60)
            if rp.returncode != 0:
                errors[f"{package}:{root}"] = rp.stdout[-1000:]
                continue
            try:
                roots.setdefault(package, []).append(normalize_astcheck_root(json.loads(rp.stdout), root))
            except json.JSONDecodeError:
                errors[f"{package}:{root}"] = "astcheck returned invalid JSON"
    return {"available": True, "packages": packages, "roots": roots, "errors": errors}


def _package_numeric_delta(before_pkg, after_pkg, numeric_fields):
    return {
        field: _as_int((after_pkg or {}).get(field)) - _as_int((before_pkg or {}).get(field))
        for field in numeric_fields
    }


def astcheck_delta(before, after, target_packages):
    if not before or not after or not before.get("available") or not after.get("available"):
        return {"error": "astcheck unavailable"}
    deltas = {}
    for package in target_packages or []:
        before_pkg = (before.get("packages") or {}).get(package)
        after_pkg = (after.get("packages") or {}).get(package)
        if not before_pkg or not after_pkg:
            deltas[package] = {"error": "missing astcheck package"}
            continue
        delta = _package_numeric_delta(before_pkg, after_pkg, ASTCHECK_PACKAGE_NUMERIC_FIELDS)
        before_roots = {r["root"]: r for r in (before.get("roots") or {}).get(package, [])}
        after_roots = {r["root"]: r for r in (after.get("roots") or {}).get(package, [])}
        delta["roots"] = [
            {
                "root": root,
                "before_max_entry_call_depth": (before_roots.get(root) or {}).get("max_entry_call_depth"),
                "after_max_entry_call_depth": (after_roots.get(root) or {}).get("max_entry_call_depth"),
                "max_entry_call_depth_delta": (
                    after_roots[root]["max_entry_call_depth"] - before_roots[root]["max_entry_call_depth"]
                    if root in before_roots and root in after_roots else None
                ),
            }
            for root in sorted(set(before_roots) | set(after_roots))
        ]
        deltas[package] = delta
    return deltas


def _function_delta(before_fn, after_fn):
    deltas = {}
    for field in ("cyclomatic", "cognitive", "maxDepth", "bodyLines", "callees", "callDepth"):
        delta = _as_int(after_fn.get(field)) - _as_int(before_fn.get(field))
        if delta:
            deltas[field] = delta
    return deltas


def _hotspot_count(functions):
    return sum(
        1 for fn in functions.values()
        if _as_int(fn.get("cognitive")) >= COGNITIVE_HOTSPOT or _as_int(fn.get("cyclomatic")) >= CYCLOMATIC_HOTSPOT
    )


def function_metric_diff(before, after, target_packages):
    if not before or not after or not isinstance(before.get("functions"), dict) or not isinstance(after.get("functions"), dict):
        return {"error": "missing function metrics"}
    diff = {}
    for package in target_packages or []:
        before_fns = {k: fn for k, fn in before["functions"].items() if fn.get("package") == package}
        after_fns = {k: fn for k, fn in after["functions"].items() if fn.get("package") == package}
        changed = []
        for key in sorted(set(before_fns) & set(after_fns)):
            deltas = _function_delta(before_fns[key], after_fns[key])
            if deltas:
                changed.append({"key": key, "before": before_fns[key], "after": after_fns[key], "deltas": deltas})
        hot_before = _hotspot_count(before_fns)
        hot_after = _hotspot_count(after_fns)
        diff[package] = {
            "added": [after_fns[k] for k in sorted(after_fns) if k not in before_fns],
            "removed": [before_fns[k] for k in sorted(before_fns) if k not in after_fns],
            "changed": changed,
            "added_count": len([k for k in after_fns if k not in before_fns]),
            "removed_count": len([k for k in before_fns if k not in after_fns]),
            "changed_count": len(changed),
            "hotspot_before": hot_before,
            "hotspot_after": hot_after,
            "hotspot_delta": hot_after - hot_before,
        }
    return diff


def _base_cache_path(base_sha, target_packages=None, astcheck_roots=None):
    material = json.dumps(
        {"packages": target_packages or [], "roots": astcheck_roots or {}},
        sort_keys=True,
    )
    digest = hashlib.sha256(material.encode()).hexdigest()[:12]
    return BASE_CACHE_DIR / f"{base_sha}-{digest}.json"


def cached_base_measurements(repo, base_sha, target_packages=None, astcheck_roots=None):
    BASE_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache = _base_cache_path(base_sha, target_packages, astcheck_roots)
    if cache.exists():
        return json.loads(cache.read_text())
    base_wt = WORKTREE_ROOT / f"base-{base_sha[:12]}"
    make_clean_snapshot(repo, base_sha, base_wt)
    try:
        test_p = run_cmd(["make", "test-only"], cwd=base_wt, timeout=360)
        coverage = parse_coverage(base_wt) if test_p.returncode == 0 else None
        metrics, metric_log = measure_metrics(base_wt)
        astcheck = measure_astcheck(base_wt, target_packages, astcheck_roots)
        data = {
            "base_sha": base_sha,
            "coverage_total": coverage,
            "test_rc": test_p.returncode,
            "metrics": metrics,
            "astcheck": astcheck,
            "metric_log_tail": metric_log[-1000:],
        }
        cache.write_text(json.dumps(data, indent=2))
        return data
    finally:
        remove_snapshot(repo, base_wt)


def parse_session_telemetry(sessions_dir):
    total_cost = 0.0
    total_tokens = 0
    models_used = {}
    primary_turns = 0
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
            if not isinstance(msg, dict) or msg.get("role") != "assistant":
                continue
            if not is_advisor:
                primary_turns += 1
            model_id = msg.get("model") or "unknown"
            models_used[model_id] = models_used.get(model_id, 0) + 1
            usage = msg.get("usage") or {}
            total_tokens += sum(int(usage.get(k, 0) or 0) for k in ("input", "output", "cacheRead", "cacheWrite"))
            cost = usage.get("cost") or {}
            total_cost += float(cost.get("total", 0.0) or 0.0)
    return {
        "primary_turns": primary_turns,
        "total_tokens": total_tokens,
        "total_cost_usd": round(total_cost, 4),
        "models_used": models_used,
        "paid_usage": total_cost > 0.0001,
    }


def model_allowlist(models_used, candidate_model):
    want = candidate_model.split("/", 1)[-1]
    names = list(models_used)
    allowed = all(n == want or n.endswith("/" + want) for n in names)
    return bool(names) and allowed


def summarize_targets(metrics, target_packages):
    if not metrics:
        return {}
    return {pkg: metrics["packages"].get(pkg, {}) for pkg in target_packages}


def metric_deltas(before, after, target_packages):
    if not before or not after:
        return {"error": "missing metrics"}
    deltas = {}
    for pkg in target_packages:
        b = (before.get("packages") or {}).get(pkg) or {}
        a = (after.get("packages") or {}).get(pkg) or {}
        delta = _package_numeric_delta(b, a, REPO_PACKAGE_NUMERIC_FIELDS)
        delta["prod_importers_delta"] = len(a.get("prodImporters") or []) - len(b.get("prodImporters") or [])
        delta["test_importers_delta"] = len(a.get("testImporters") or []) - len(b.get("testImporters") or [])
        deltas[pkg] = delta
    return deltas


def coverage_passes(coverage, base_coverage, limit=COVERAGE_LOSS_LIMIT):
    return (
        coverage is not None
        and base_coverage is not None
        and coverage + 1e-9 >= base_coverage - float(limit)
    )


def simplification_passes(before, after, target_packages, core_packages, metrics_check_pass):
    if not before or not after or not metrics_check_pass:
        return False
    deltas = metric_deltas(before, after, target_packages)
    if "error" in deltas:
        return False
    no_growth = all(
        deltas[p][k] <= 0 for p in target_packages for k in ("prodCodeLOC", "cognitiveTotal")
    )
    core_reduced = any(
        deltas[p][k] < 0 for p in core_packages for k in ("prodCodeLOC", "cognitiveTotal")
    )
    return no_growth and core_reduced


def compute_composite(judge, complete, wall_s, max_time):
    quality = float(judge.get("total", 0) or 0)
    if not complete:
        return round(min(25.0, quality / 12.0 * 30.0), 2)
    judge_pts = quality / 12.0 * 60.0
    time_pts = 20.0 * max(0.0, min(1.0, (float(max_time) - wall_s) / max(60.0, float(max_time) * 0.5)))
    return round(judge_pts + 20.0 + time_pts, 2)


def judge_model_allowed(model):
    return model.startswith("openrouter/deepseek/deepseek-v4.1-flash-1214")


def _judge_failure(flag, summary, task_id=None):
    result = {
        "total": 0,
        "defect_flags": [flag],
        "summary": summary,
        "acceptance": {},
        "acceptance_pass": False,
    }
    if task_id is not None:
        result["acceptance"] = {key: False for key in acceptance_criteria_for(task_id)}
        result["acceptance_pass"] = acceptance_pass(result, task_id)
    return result


def acceptance_criteria_for(task_id):
    return TASKS.get(task_id, {}).get("acceptance_criteria", {}) or {}


def acceptance_pass(judge, task_id):
    criteria = acceptance_criteria_for(task_id)
    if not criteria:
        return True
    acceptance = (judge or {}).get("acceptance") if isinstance((judge or {}).get("acceptance"), dict) else {}
    return all(_as_bool(acceptance.get(key)) for key in criteria)


def normalize_judge_output(data, task_id=None):
    if not isinstance(data, dict):
        return _judge_failure("judge_output_not_object", "judge output was not a JSON object", task_id)
    result = dict(data)
    total = 0
    for key in JUDGE_DIMS:
        try:
            total += int(result.get(key, 0) or 0)
        except (TypeError, ValueError):
            total += 0
    result["total"] = total
    criteria = acceptance_criteria_for(task_id) if task_id else {}
    raw_acceptance = result.get("acceptance") if isinstance(result.get("acceptance"), dict) else {}
    result["acceptance"] = {key: _as_bool(raw_acceptance.get(key)) for key in criteria}
    result["acceptance_pass"] = acceptance_pass(result, task_id) if task_id else False
    return result


def invoke_judge(prompt, model, thinking, task_id=None, timeout=300):
    if not judge_model_allowed(model):
        return _judge_failure("judge_model_not_allowed", f"disallowed judge model: {model}", task_id)
    with tempfile.TemporaryDirectory() as jdir:
        live = Path.home() / ".omp" / "agent"
        os.symlink(live / "agent.db", Path(jdir) / "agent.db")
        os.symlink(live / "models.yml", Path(jdir) / "models.yml")
        if (live / "models.db").exists():
            shutil.copy2(live / "models.db", Path(jdir) / "models.db")
        prompt_path = Path(jdir) / "judge-prompt.md"
        prompt_path.write_text(prompt)
        env = os.environ.copy()
        env["PI_CODING_AGENT_DIR"] = jdir
        cmd = [
            "omp", "-p", "--no-session", "--no-title", "--no-tools",
            "--model", model, "--thinking", thinking, f"@{prompt_path}",
        ]
        p = run_cmd(cmd, env=env, timeout=timeout)
        out = p.stdout.strip()
    if p.returncode != 0:
        failure = _judge_failure("judge_command_error", out[:600], task_id)
        failure["raw_error"] = True
        return failure
    raw = out
    if "```json" in raw:
        raw = raw.split("```json", 1)[1].split("```", 1)[0]
    elif "```" in raw:
        raw = raw.split("```", 1)[1].split("```", 1)[0]
    try:
        data = json.loads(raw.strip())
    except json.JSONDecodeError:
        m = re.search(r"\{[\s\S]*\}", out)
        if not m:
            return _judge_failure("judge_parse_error", out[:600], task_id)
        try:
            data = json.loads(m.group(0))
        except json.JSONDecodeError:
            return _judge_failure("judge_json_error", out[:600], task_id)
    return normalize_judge_output(data, task_id)


def judge_prompt(task_id, spec_text, det, metric_report, diff_stat, diff_full, commits):
    next_case = TASKS[task_id]["next_case"]
    criteria = acceptance_criteria_for(task_id)
    criteria_lines = "\n".join(f"- `{key}`: {text}" for key, text in criteria.items()) or "- (no acceptance criteria defined)"
    acceptance_template = ",\n    ".join(f'"{key}": false' for key in criteria)
    return f"""You are a strict, independent principal Go engineer. Review ONLY the task specification, commits, diff, deterministic checks, and metric report below. Do NOT run commands or edit files. Return ONLY one valid JSON object, no markdown fences.

## Task Specification
{spec_text}

## Commits
{commits or "(no commits)"}

## Deterministic Checks
{json.dumps(det, indent=2)}

## Metric Report
{json.dumps(metric_report, indent=2)}

## Acceptance Criteria
Evaluate each criterion separately. Acceptance is reported separately from the six quality scores; do not raise a quality score to compensate for a failed acceptance criterion.
{criteria_lines}

## Diff Stat
{diff_stat or "(empty diff)"}

## Git Diff
```diff
{diff_full or "(empty diff)"}
```

Score each 0, 1, or 2 (total 0..12):
1. behavioral_fidelity: preserves every contract, scoring value, error, format, and nil/empty semantic; fails hard at boundaries.
2. boundary_ownership: one owner per concern and derivation; no duplicated codec or comparer field composition.
3. abstraction_restraint: smallest concrete surface; no speculative interfaces, wrappers, parameter bags, sentinel strings, or mode flags.
4. api_ergonomics: caller-first Go matching repository vocabulary; simpler for callers after the change.
5. test_quality: table-driven where cases share setup/assertions, dash-case names, exact observable assertions, genuine falsifiers.
6. minimalism_hygiene: clean atomic commit, focused scope, honest metrics baseline, no dead code or unrelated churn.

Two adversarial tests:
- adversarial_caller_test: Did the change delete complexity for callers, or just move it one call deeper?
- adversarial_next_case_test: Would the design survive: {next_case}

Output JSON:
{{
  "behavioral_fidelity": 0,
  "boundary_ownership": 0,
  "abstraction_restraint": 0,
  "api_ergonomics": 0,
  "test_quality": 0,
  "minimalism_hygiene": 0,
  "total": 0,
  "acceptance": {{
    {acceptance_template}
  }},
  "adversarial_caller_test": {{"passed": false, "critique": "1-2 sentences"}},
  "adversarial_next_case_test": {{"passed": false, "critique": "1-2 sentences"}},
  "defect_flags": ["concise defect or empty array"],
  "summary": "2-3 concrete sentences citing files/symbols"
}}
"""


def evaluate_candidate(wt, repo, base_sha, task_id, base_metrics, base_coverage, exit_code, wall_s, max_time, telemetry, candidate_model, base_astcheck=None, astcheck_roots=None):
    tcfg = TASKS[task_id]
    commits = int(git(wt, "rev-list", "--count", f"{base_sha}..HEAD").stdout.strip() or "0")
    clean_tree = git(wt, "status", "--porcelain").stdout.strip() == ""
    changed_files = [f for f in git(wt, "diff", "--name-only", f"{base_sha}..HEAD").stdout.splitlines() if f]
    head_sha = git(wt, "rev-parse", "HEAD").stdout.strip()
    base_ok = git(wt, "rev-parse", f"{base_sha}^{{commit}}").stdout.strip() == base_sha
    has_prod_change = any(f.endswith(".go") and not f.endswith("_test.go") for f in changed_files)
    allowlisted = model_allowlist(telemetry.get("models_used") or {}, candidate_model) and not telemetry.get("paid_usage")

    snap = WORKTREE_ROOT / f"snapshot-{wt.name}"
    make_clean_snapshot(repo, head_sha, snap)
    try:
        build_p = run_cmd(["make", "build"], cwd=snap, timeout=240)
        vet_p = run_cmd(["make", "vet"], cwd=snap, timeout=120)
        lint_p = run_cmd(["make", "lint"], cwd=snap, timeout=300)
        test_p = run_cmd(["make", "test-only"], cwd=snap, timeout=420)
        coverage = parse_coverage(snap) if test_p.returncode == 0 else None
        cover_pass = coverage_passes(coverage, base_coverage)

        after_metrics, metric_log = measure_metrics(snap)
        after_astcheck = measure_astcheck(snap, tcfg["target_packages"], astcheck_roots)
        baseline_changed = git(repo, "diff", "--quiet", f"{base_sha}..{head_sha}", "--", "metrics/baseline.json").returncode != 0
        base_baseline = git(repo, "show", f"{base_sha}:metrics/baseline.json")
        if base_baseline.returncode == 0:
            (snap / "metrics" / "baseline.json").write_text(base_baseline.stdout)
        metrics_check_p = run_cmd(["go", "run", "./tools/complexity", "-check"], cwd=snap, timeout=120)
        metrics_check_pass = metrics_check_p.returncode == 0

        deltas = metric_deltas(base_metrics, after_metrics, tcfg["target_packages"])
        function_diff = function_metric_diff(base_metrics, after_metrics, tcfg["target_packages"])
        astcheck_deltas = astcheck_delta(base_astcheck, after_astcheck, tcfg["target_packages"])
        metric_report = {
            "target_packages": tcfg["target_packages"],
            "repo_metrics_delta": deltas,
            "function_metric_diff": function_diff,
            "astcheck_delta": astcheck_deltas,
            "astcheck_available": bool(after_astcheck.get("available")) if isinstance(after_astcheck, dict) else False,
        }
        simplification_pass = simplification_passes(
            base_metrics, after_metrics, tcfg["target_packages"], tcfg["core_packages"], metrics_check_pass,
        )
        det = {
            "base_sha": base_sha,
            "head_sha": head_sha,
            "base_sha_verified": base_ok,
            "commits": commits,
            "clean_tree": clean_tree,
            "changed_files": changed_files,
            "has_prod_change": has_prod_change,
            "build_pass": build_p.returncode == 0,
            "vet_pass": vet_p.returncode == 0,
            "lint_pass": lint_p.returncode == 0,
            "test_pass": test_p.returncode == 0,
            "coverage_total": coverage,
            "base_coverage_total": base_coverage,
            "coverage_pass": cover_pass,
            "metrics_check_pass": metrics_check_pass,
            "metrics_check_tail": metrics_check_p.stdout[-1200:],
            "metrics_baseline_changed": baseline_changed,
            "before_metrics": base_metrics,
            "after_metrics": after_metrics,
            "metrics_delta": deltas,
            "function_metric_diff": function_diff,
            "before_astcheck": base_astcheck,
            "after_astcheck": after_astcheck,
            "astcheck_delta": astcheck_deltas,
            "metric_report": metric_report,
            "simplification_pass": simplification_pass,
            "model_allowlist_pass": allowlisted,
            "within_time_budget": exit_code == 0 and wall_s <= float(max_time),
        }
        gate_fields = (
            "base_sha_verified", "clean_tree", "has_prod_change", "build_pass", "vet_pass",
            "lint_pass", "test_pass", "coverage_pass", "metrics_check_pass",
            "simplification_pass", "model_allowlist_pass", "within_time_budget",
        )
        chk = {name: bool(det[name]) for name in gate_fields}
        det["gate_checks"] = chk
        det["complete"] = all(chk.values()) and commits >= 1 and exit_code == 0
        if det["complete"]:
            det["gate_reason"] = "ok"
        else:
            failed = [name for name, ok in chk.items() if not ok]
            if commits < 1:
                failed.append("no_commits")
            if exit_code != 0:
                failed.append(f"exit_code_{exit_code}")
            det["gate_reason"] = ",".join(failed)
    finally:
        remove_snapshot(repo, snap)

    diff_stat = git(wt, "diff", "--stat", f"{base_sha}..HEAD").stdout
    diff_full = git(wt, "diff", f"{base_sha}..HEAD", "--", ".", ":(exclude)metrics/baseline.json").stdout
    if len(diff_full) > DIFF_LIMIT:
        diff_full = diff_full[:DIFF_LIMIT] + "\n... [truncated] ...\n"
    commits_out = git(wt, "log", "--format=%B", f"{base_sha}..HEAD").stdout
    result = {
        "task_id": task_id,
        "exit_code": exit_code,
        "wall_s": wall_s,
        "max_time": max_time,
        "telemetry": telemetry,
        "det": det,
        "diff_stat": diff_stat,
        "diff": diff_full,
        "commit_messages": commits_out,
    }
    return result


def run_single_task(candidate_key, candidate, workflow_dir, task_id, repo, base_sha, max_time, thinking, judge_model, judge_thinking, skip_judge, base_metrics, base_coverage, base_astcheck=None, astcheck_roots=None):
    run_id = candidate_key
    wf = LOCAL_CANDIDATES[candidate_key]
    task_run_dir = RUNS_ROOT / run_id / task_id
    if task_run_dir.exists():
        shutil.rmtree(task_run_dir)
    task_run_dir.mkdir(parents=True)
    wt = prepare_worktree(f"{run_id}-{task_id}", base_sha, repo, coverage_baseline=base_coverage)
    adir = prepare_agent_dir(f"{run_id}-{task_id}", workflow_dir, wf["model"], wf["preset"])

    spec_path = TASKS_DIR / TASKS[task_id]["spec"]
    spec_text = spec_path.read_text()
    prompt = (
        "You are running in autonomous headless mode (all user questions, design choices, and plan approvals are pre-granted). "
        "Execute the task below end-to-end, verify everything cleanly, and commit locally. Do not use or spawn paid/frontier models; "
        "the only active model is the local model configured for this run.\n\n"
        + spec_text
    )
    sessions_dir = task_run_dir / "sessions"
    sessions_dir.mkdir(parents=True)
    env = os.environ.copy()
    env["PI_CODING_AGENT_DIR"] = str(adir)
    cmd = [
        "omp", "-p", "--cwd", str(wt), "--session-dir", str(sessions_dir),
        "--auto-approve", "--wait-async", "--max-time", str(max_time), "--no-title",
        "--no-judge", "--no-spotlight", "--preset", wf["preset"], "--thinking", thinking, prompt,
    ]
    t0 = time.monotonic()
    with open(task_run_dir / "stdout.log", "w") as logf:
        p = run_cmd(cmd, env=env, timeout=max_time + 60)
        logf.write(p.stdout or "")
    wall_s = round(time.monotonic() - t0, 2)
    exit_code = p.returncode
    telemetry = parse_session_telemetry(sessions_dir)

    res = evaluate_candidate(
        wt, repo, base_sha, task_id, base_metrics, base_coverage,
        exit_code, wall_s, max_time, telemetry, wf["model"],
        base_astcheck=base_astcheck, astcheck_roots=astcheck_roots,
    )
    res["candidate"] = candidate_key
    res["preset"] = wf["preset"]
    res["model"] = wf["model"]
    (task_run_dir / "det-result.json").write_text(json.dumps(res, indent=2))
    if skip_judge:
        judge = {"total": 0, "defect_flags": ["judge_skipped"], "summary": "judge skipped"}
    elif not res["det"]["changed_files"]:
        judge = {"total": 0, "defect_flags": ["no_diff"], "summary": "no committed diff to judge"}
    else:
        prompt = judge_prompt(
            task_id, spec_text,
            {k: res["det"][k] for k in (
                "base_sha_verified", "commits", "clean_tree", "changed_files", "has_prod_change",
                "build_pass", "vet_pass", "lint_pass", "test_pass", "coverage_total",
                "base_coverage_total", "coverage_pass", "metrics_check_pass",
                "metrics_check_tail", "metrics_baseline_changed", "metrics_delta",
                "simplification_pass", "model_allowlist_pass", "within_time_budget",
                "gate_checks", "complete", "gate_reason",
            )},
            res["det"].get("metric_report") or {"metrics_delta": res["det"].get("metrics_delta")},
            res["diff_stat"], res["diff"], res["commit_messages"],
        )
        try:
            judge = invoke_judge(prompt, judge_model, judge_thinking, task_id)
        except Exception as exc:
            judge = {"total": 0, "defect_flags": ["judge_exception"], "summary": str(exc)[:600]}
    judge = normalize_judge_output(judge, task_id)
    res["judge"] = judge
    res["acceptance_pass"] = acceptance_pass(judge, task_id)
    res["accepted"] = bool(res["det"].get("complete")) and res["acceptance_pass"]
    res["composite"] = compute_composite(judge, res["det"]["complete"], wall_s, max_time)
    (task_run_dir / "result.json").write_text(json.dumps(res, indent=2))
    (task_run_dir / "candidate.diff").write_text(res["diff"])
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", type=Path, default=DEFAULT_REPO)
    ap.add_argument("--base-sha", default=DEFAULT_BASE_SHA)
    ap.add_argument("--workflow-dir", type=Path, default=DEFAULT_WORKFLOW_DIR)
    ap.add_argument("--candidates", default="qwen4", help="comma-separated local candidate keys")
    ap.add_argument("--tasks", default="types-matcher-simplification")
    ap.add_argument("--max-time", type=int, default=1800)
    ap.add_argument("--thinking", default="high")
    ap.add_argument("--judge-model", default=DEFAULT_JUDGE_MODEL)
    ap.add_argument("--judge-thinking", default=DEFAULT_JUDGE_THINKING)
    ap.add_argument("--max-workers", type=int, default=1)
    ap.add_argument("--skip-judge", action="store_true")
    args = ap.parse_args()

    base_sha = verify_base_sha(args.repo, args.base_sha)
    candidate_keys = [c.strip() for c in args.candidates.split(",") if c.strip()]
    task_ids = [t.strip() for t in args.tasks.split(",") if t.strip()]
    for task_id in task_ids:
        if task_id not in TASKS:
            ap.error(f"unknown task {task_id}")
    task_bases = {
        task_id: cached_base_measurements(
            args.repo, base_sha,
            TASKS[task_id]["target_packages"], TASKS[task_id].get("astcheck_roots"),
        )
        for task_id in task_ids
    }
    for key in candidate_keys:
        if key not in LOCAL_CANDIDATES:
            ap.error(f"unknown local candidate {key}; choose from {', '.join(LOCAL_CANDIDATES)}")
    if not args.skip_judge and not judge_model_allowed(args.judge_model):
        ap.error("judge model must be openrouter/deepseek/deepseek-v4.1-flash-1214")

    results = []
    workers = max(1, args.max_workers)
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [
            ex.submit(
                run_single_task,
                key, None, args.workflow_dir, task_id, args.repo, base_sha, args.max_time,
                args.thinking, args.judge_model, args.judge_thinking, args.skip_judge,
                task_bases[task_id].get("metrics"), task_bases[task_id].get("coverage_total"),
                base_astcheck=task_bases[task_id].get("astcheck"),
                astcheck_roots=TASKS[task_id].get("astcheck_roots"),
            )
            for key in candidate_keys for task_id in task_ids
        ]
        for f in concurrent.futures.as_completed(futs):
            results.append(f.result())

    summary = {
        "base_sha": base_sha,
        "repo": str(args.repo),
        "candidates": candidate_keys,
        "tasks": task_ids,
        "results": [
            {
                "candidate": r["candidate"],
                "task_id": r["task_id"],
                "complete": r["det"]["complete"],
                "accepted": r.get("accepted", False),
                "acceptance_pass": r.get("acceptance_pass", False),
                "judge_acceptance": r.get("judge", {}).get("acceptance", {}),
                "gate_reason": r["det"]["gate_reason"],
                "judge_total": r["judge"].get("total", 0),
                "judge_defects": len(r["judge"].get("defect_flags") or []),
                "composite": r["composite"],
                "wall_s": r["wall_s"],
                "turns": r.get("telemetry", {}).get("primary_turns"),
                "tokens": r.get("telemetry", {}).get("total_tokens"),
                "models_used": r["telemetry"].get("models_used", {}),
                "coverage_total": r["det"].get("coverage_total"),
                "metrics_delta": r["det"].get("metrics_delta"),
                "function_metric_diff": r["det"].get("function_metric_diff"),
                "astcheck_delta": r["det"].get("astcheck_delta"),
                "astcheck_available": bool((r["det"].get("after_astcheck") or {}).get("available")),
            }
            for r in sorted(results, key=lambda x: (x["candidate"], x["task_id"]))
        ],
    }
    RUNS_ROOT.mkdir(parents=True, exist_ok=True)
    (RUNS_ROOT / "summary-latest.json").write_text(json.dumps(summary, indent=2))
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
