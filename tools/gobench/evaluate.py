#!/usr/bin/env python3
"""Generic, manifest-driven Go quality evaluator backed by astcheck -diff.

Works on any Go repository with zero repo-specific complexity tooling:
- evaluates a clean detached git snapshot of a candidate revision against a pinned base SHA
- runs default Go commands (go build/vet/test -race) or manifest-specified overrides
- uses `astcheck -dir <pkg> -shallow -diff <base_sha>` for complexity, nesting,
  hygiene (nolint, t.Skip, dead unexported, hotspots, imports), and simplification checks
- mode-aware: `refactor` enforces non-growth across target_packages and reduction in
  core_packages; `feature` and `bugfix` report deltas without blocking on LOC growth
"""

import argparse
import json
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

DEFAULT_COMMANDS = {
    "build": ["go", "build", "./..."],
    "vet": ["go", "vet", "./..."],
    "lint": None,
    "test": ["go", "test", "-race", "-coverprofile=coverage.out", "./..."],
}


def run_cmd(cmd, cwd=None, timeout=300):
    try:
        p = subprocess.run(
            cmd,
            cwd=cwd,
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


def load_manifest(path):
    data = json.loads(Path(path).read_text())
    if not isinstance(data, dict):
        raise ValueError("manifest must be a JSON object")
    mode = data.get("mode", "feature")
    if mode not in {"refactor", "feature", "bugfix"}:
        raise ValueError(f"unsupported mode {mode!r}; expected refactor, feature, or bugfix")
    commands = dict(DEFAULT_COMMANDS)
    for key, val in (data.get("commands") or {}).items():
        commands[key] = val
    return {
        "name": data.get("name", Path(path).stem),
        "base_sha": data.get("base_sha", ""),
        "mode": mode,
        "target_packages": list(data.get("target_packages") or []),
        "core_packages": list(data.get("core_packages") or []),
        "astcheck_roots": dict(data.get("astcheck_roots") or {}),
        "commands": commands,
        "protected_files": list(data.get("protected_files") or []),
        "max_coverage_drop_pts": float((data.get("coverage") or {}).get("max_drop_pts", 2.0)),
        "require_loc_non_growth": bool(data.get("require_loc_non_growth", True)),
    }


def parse_coverage(snapshot):
    cov_file = Path(snapshot) / "coverage.out"
    if not cov_file.exists():
        return None
    p = run_cmd(["go", "tool", "cover", "-func=coverage.out"], cwd=snapshot, timeout=60)
    m = re.search(r"(?m)^total:\s+\(statements\)\s+([0-9.]+)%", p.stdout)
    return float(m.group(1)) if m else None


def coverage_passes(after_cov, base_cov, max_drop_pts=2.0):
    if base_cov is None or after_cov is None:
        return False
    return after_cov + 1e-9 >= base_cov - float(max_drop_pts)


_BASE_COVERAGE_CACHE = {}


def measure_base_coverage(repo, base_sha, test_cmd):
    if not test_cmd:
        return None
    key = (str(repo), base_sha, tuple(test_cmd))
    if key in _BASE_COVERAGE_CACHE:
        return _BASE_COVERAGE_CACHE[key]
    with tempfile.TemporaryDirectory(prefix="gobench-base-cov-") as tmp:
        snap = Path(tmp) / "base"
        git(repo, "worktree", "add", "--detach", str(snap), base_sha, check=True)
        try:
            p = run_cmd(test_cmd, cwd=snap)
            cov = parse_coverage(snap) if p.returncode == 0 else None
            _BASE_COVERAGE_CACHE[key] = cov
            return cov
        finally:
            git(repo, "worktree", "remove", "--force", str(snap))


def run_astcheck_diff(snapshot, base_sha, target_packages, astcheck_roots=None):
    binary = shutil.which("astcheck")
    if not binary:
        return {"available": False, "error": "astcheck binary not found", "packages": {}, "roots": {}}
    packages = {}
    roots = {}
    errors = {}
    for pkg in target_packages:
        pkg_dir = Path(snapshot) / pkg
        p = run_cmd([binary, "-dir", str(pkg_dir), "-shallow", "-diff", base_sha], cwd=snapshot, timeout=60)
        if p.returncode != 0:
            errors[pkg] = p.stdout[-1000:]
            continue
        try:
            packages[pkg] = json.loads(p.stdout)
        except json.JSONDecodeError:
            errors[pkg] = "astcheck returned invalid JSON"
            continue
        for root_fn in (astcheck_roots or {}).get(pkg, []):
            rp = run_cmd([binary, "-dir", str(pkg_dir), "-shallow", "-root", root_fn, "-diff", base_sha], cwd=snapshot, timeout=60)
            if rp.returncode != 0:
                errors[f"{pkg}:{root_fn}"] = rp.stdout[-1000:]
                continue
            try:
                rjson = json.loads(rp.stdout)
                roots.setdefault(pkg, []).append({
                    "root": root_fn,
                    "before_max_entry_call_depth": rjson.get("before", {}).get("max_entry_call_depth"),
                    "after_max_entry_call_depth": rjson.get("after", {}).get("max_entry_call_depth"),
                    "delta": rjson.get("delta", {}).get("max_entry_call_depth"),
                })
            except json.JSONDecodeError:
                errors[f"{pkg}:{root_fn}"] = "astcheck returned invalid JSON"
    return {"available": True, "packages": packages, "roots": roots, "errors": errors}


def _sum_delta(packages, pkg_list, field):
    return sum((packages[p].get("delta") or {}).get(field, 0) for p in pkg_list if p in packages)


def evaluate_astcheck_gates(mode, ast_diff, target_packages, core_packages, require_loc_non_growth=True):
    if not ast_diff.get("available"):
        return {"astcheck_pass": False, "simplification_pass": False, "combined_delta": {}, "hygiene_findings": ["astcheck unavailable"]}
    packages = ast_diff.get("packages") or {}
    errors = ast_diff.get("errors") or {}
    findings = []
    for pkg in target_packages:
        rep = packages.get(pkg)
        if not rep:
            findings.append(f"{pkg}: missing astcheck diff")
            continue
        d = rep.get("delta") or {}
        if d.get("hotspot_count", 0) > 0:
            findings.append(f"{pkg}: +{d['hotspot_count']} hotspot(s)")
        if d.get("pass_through_count", 0) > 0:
            findings.append(f"{pkg}: +{d['pass_through_count']} pass-through wrapper(s)")
        if d.get("single_use_struct_count", 0) > 0:
            findings.append(f"{pkg}: +{d['single_use_struct_count']} single-use struct(s)")
        if rep.get("added_nolints"):
            findings.append(f"{pkg}: +{len(rep['added_nolints'])} nolint(s)")
        if rep.get("added_test_skips"):
            findings.append(f"{pkg}: +{len(rep['added_test_skips'])} test skip(s)")
        if rep.get("added_dead_unexported"):
            names = ", ".join(s["name"] for s in rep["added_dead_unexported"])
            findings.append(f"{pkg}: unused unexported func(s): {names}")

    astcheck_ok = len(errors) == 0 and all(p in packages for p in target_packages)
    combined = {
        "production_lines": _sum_delta(packages, target_packages, "production_lines"),
        "total_cognitive": _sum_delta(packages, target_packages, "total_cognitive"),
        "total_cyclomatic": _sum_delta(packages, target_packages, "total_cyclomatic"),
        "hotspot_count": _sum_delta(packages, target_packages, "hotspot_count"),
    }
    if mode != "refactor":
        return {"astcheck_pass": astcheck_ok, "simplification_pass": True, "combined_delta": combined, "hygiene_findings": findings}

    if not astcheck_ok or not target_packages:
        return {"astcheck_pass": astcheck_ok, "simplification_pass": False, "combined_delta": combined, "hygiene_findings": findings}
    cores = core_packages or target_packages
    core_cog = _sum_delta(packages, cores, "total_cognitive")
    core_loc = _sum_delta(packages, cores, "production_lines")
    complexity_ok = combined["total_cognitive"] <= 0 and combined["hotspot_count"] <= 0 and (core_cog < 0 or core_loc < 0)
    loc_ok = True if not require_loc_non_growth else combined["production_lines"] <= 0
    return {
        "astcheck_pass": astcheck_ok,
        "simplification_pass": complexity_ok and loc_ok,
        "combined_delta": combined,
        "hygiene_findings": findings,
    }


def evaluate_revision(repo, manifest, head_rev="HEAD", base_sha=None, base_coverage=None):
    repo = Path(repo).resolve()
    resolved_base = base_sha or manifest["base_sha"]
    if not resolved_base:
        raise ValueError("base_sha must be set in manifest or via --base-sha")

    base_ok = git(repo, "rev-parse", "--verify", f"{resolved_base}^{{commit}}").returncode == 0
    head_sha = git(repo, "rev-parse", "--verify", f"{head_rev}^{{commit}}", check=True).stdout.strip()
    changed_files = [
        f for f in git(repo, "diff", "--name-only", f"{resolved_base}..{head_sha}").stdout.splitlines() if f
    ]
    protected_touched = [f for f in manifest["protected_files"] if f in changed_files]

    target_packages = manifest["target_packages"]
    if not target_packages:
        target_packages = sorted({
            str(Path(f).parent) for f in changed_files
            if f.endswith(".go") and "testdata/" not in f and "vendor/" not in f
        })

    cmds = manifest["commands"]
    resolved_base_cov = base_coverage
    if resolved_base_cov is None and base_ok and cmds.get("test"):
        resolved_base_cov = measure_base_coverage(repo, resolved_base, cmds["test"])

    with tempfile.TemporaryDirectory(prefix="gobench-snap-") as tmp:
        snap = Path(tmp) / "snap"
        git(repo, "worktree", "add", "--detach", str(snap), head_sha, check=True)
        try:
            build_ok = True if not cmds.get("build") else run_cmd(cmds["build"], cwd=snap).returncode == 0
            vet_ok = True if not cmds.get("vet") else run_cmd(cmds["vet"], cwd=snap).returncode == 0
            lint_ok = True if not cmds.get("lint") else run_cmd(cmds["lint"], cwd=snap).returncode == 0
            test_ok = True if not cmds.get("test") else run_cmd(cmds["test"], cwd=snap).returncode == 0
            cov = parse_coverage(snap) if test_ok else None
            cov_ok = True if not cmds.get("test") else coverage_passes(cov, resolved_base_cov, manifest["max_coverage_drop_pts"])
            ast_diff = run_astcheck_diff(snap, resolved_base, target_packages, manifest["astcheck_roots"])
            ast_eval = evaluate_astcheck_gates(
                manifest["mode"],
                ast_diff,
                target_packages,
                manifest["core_packages"],
                require_loc_non_growth=manifest["require_loc_non_growth"],
            )
        finally:
            git(repo, "worktree", "remove", "--force", str(snap))

    gates = {
        "base_sha_verified": base_ok,
        "build_pass": build_ok,
        "vet_pass": vet_ok,
        "lint_pass": lint_ok,
        "test_pass": test_ok,
        "coverage_pass": cov_ok,
        "astcheck_pass": ast_eval["astcheck_pass"],
        "protected_files_untouched": len(protected_touched) == 0,
        "simplification_pass": ast_eval["simplification_pass"],
    }
    return {
        "task": manifest["name"],
        "mode": manifest["mode"],
        "base_sha": resolved_base,
        "head_sha": head_sha,
        "target_packages": target_packages,
        "changed_files": changed_files,
        "protected_touched": protected_touched,
        "coverage_total": cov,
        "base_coverage_total": resolved_base_cov,
        "gates": gates,
        "passed": all(gates.values()),
        "combined_delta": ast_eval["combined_delta"],
        "hygiene_findings": ast_eval["hygiene_findings"],
        "astcheck_diff": ast_diff,
    }


def main():
    ap = argparse.ArgumentParser(description="Manifest-driven Go quality evaluator backed by astcheck -diff")
    ap.add_argument("--manifest", required=True, type=Path, help="path to task manifest JSON")
    ap.add_argument("--repo", required=True, type=Path, help="path to target Go git repository")
    ap.add_argument("--head", default="HEAD", help="candidate git revision to evaluate (default: HEAD)")
    ap.add_argument("--base-sha", default=None, help="override manifest base_sha")
    ap.add_argument("--base-coverage", type=float, default=None, help="optional baseline coverage percentage")
    args = ap.parse_args()

    manifest = load_manifest(args.manifest)
    report = evaluate_revision(args.repo, manifest, head_rev=args.head, base_sha=args.base_sha, base_coverage=args.base_coverage)
    print(json.dumps(report, indent=2))
    raise SystemExit(0 if report["passed"] else 1)


if __name__ == "__main__":
    main()
