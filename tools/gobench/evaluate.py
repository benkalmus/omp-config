#!/usr/bin/env python3
"""Manifest-driven Go quality and per-subtest coverage-efficiency evaluator backed by astcheck."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import statistics
import subprocess
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

MAX_SUBTEST_PROFILES = 30

DEFAULT_COMMANDS: dict[str, list[str] | None] = {
    "build": ["go", "build", "./..."],
    "vet": ["go", "vet", "./..."],
    "lint": None,
    "test": ["go", "test", "-race", "-coverprofile=coverage.out", "./..."],
}

_ERR_SUBTEST_RE = re.compile(
    r"(?:err|error|fail|invalid|bad|missing|empty|nil|reject|unauth|forbid|timeout|400|401|403|404|409|422|500)",
    re.IGNORECASE,
)
_HUNK_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")
_COVER_LINE_RE = re.compile(r"^(.+?):(\d+)\.\d+,(\d+)\.\d+\s+(\d+)\s+(\d+)$")
_TEST_FUNC_RE = re.compile(r"(?m)^func\s+(Test\w+)\s*\(")
_E2E_BUILD_RE = re.compile(r"//go:build\s+.*\be2e\b")
_INTEG_BUILD_RE = re.compile(r"//go:build\s+.*\bintegration\b")
_SERVER_RE = re.compile(r"httptest\.NewServer|grpc\.NewServer")
_STORE_MOCK_RE = re.compile(r"\.EXPECT\(\)|sql\.Open|(?i:teststore)")
_DELTA_HYGIENE_SPEC = (
    ("hotspot_count", "hotspot(s)"),
    ("pass_through_count", "pass-through wrapper(s)"),
    ("single_use_struct_count", "single-use struct(s)"),
    ("spaced_subtest_count", "spaced subtest(s)"),
)


@dataclass(frozen=True)
class CoverBlock:
    rel_file: str
    start_line: int
    end_line: int
    stmts: int

    @property
    def key(self) -> str:
        return f"{self.rel_file}:{self.start_line}-{self.end_line}"


@dataclass(frozen=True)
class FuncSpan:
    rel_file: str
    name: str
    start_line: int
    end_line: int
    cognitive: int
    exported: bool


@dataclass(frozen=True)
class _CoveragePartition:
    diff_blocks: dict[str, int]
    cog2_blocks: dict[str, int]
    private_keys: set[str]
    target_keys: set[str]

    def diff_summary(self) -> tuple[int, int, float | None]:
        return _count_hit_blocks(self.diff_blocks)

    def cog2_summary(self) -> tuple[int, int, float | None]:
        return _count_hit_blocks(self.cog2_blocks)


@dataclass(frozen=True)
class GoTestConfig:
    compile_flags: tuple[str, ...] = ()
    run_flags: tuple[str, ...] = ()
    pkgs: tuple[str, ...] = ()

    def all_flags(self) -> list[str]:
        return [*self.compile_flags, *self.run_flags]

    def binary_run_flags(self) -> list[str]:
        out: list[str] = []
        i = 0
        while i < len(self.run_flags):
            flag = self.run_flags[i]
            if flag in ("-skip", "-timeout") and i + 1 < len(self.run_flags):
                out.append(f"-test.{flag[1:]}={self.run_flags[i + 1]}")
                i += 2
                continue
            if flag.startswith(("-skip=", "-timeout=")):
                out.append(f"-test.{flag[1:]}")
            elif flag == "-short":
                out.append("-test.short")
            i += 1
        return out


def parse_go_test_config(base_test_cmd: list[str] | None) -> GoTestConfig:
    """Derive reusable Go test compile/run flags and packages once from a manifest test command."""
    compile_flags: list[str] = []
    run_flags: list[str] = []
    pkgs: list[str] = []
    args = base_test_cmd or []
    i = 0
    while i < len(args):
        arg = args[i]
        target = compile_flags if arg.startswith("-tags") else run_flags
        if arg.startswith("./"):
            pkgs.append(arg)
        elif arg in ("-tags", "-skip", "-timeout") and i + 1 < len(args):
            target.extend((arg, args[i + 1]))
            i += 1
        elif arg.startswith(("-tags=", "-skip=", "-timeout=")) or arg == "-short":
            target.append(arg)
        i += 1
    return GoTestConfig(tuple(compile_flags), tuple(run_flags), tuple(pkgs))


@dataclass(frozen=True)
class SubtestProfileEnv:
    snapshot: Path
    tmp_dir: Path
    coverpkg_csv: str
    module_path: str
    target_keys: set[str]
    test_cfg: GoTestConfig = GoTestConfig()


@dataclass(frozen=True)
class _SubtestProfiles:
    blocks_by_subtest: dict[str, set[str]]
    layers_by_subtest: dict[str, str]
    layer_counts: dict[str, int]
    total_ms: float


def run_cmd(cmd: list[str], cwd: Path | str | None = None, timeout: int = 300) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            cmd,
            cwd=cwd,
            check=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        raw = exc.stdout or ""
        out = raw.decode(errors="replace") if isinstance(raw, bytes) else raw
        return subprocess.CompletedProcess(cmd, 124, out + f"\nTIMEOUT after {timeout}s\n", None)
    except FileNotFoundError as exc:
        return subprocess.CompletedProcess(cmd, 127, str(exc), None)


def git(repo: Path | str, *args: str, check: bool = False, timeout: int = 300) -> subprocess.CompletedProcess[str]:
    proc = run_cmd(["git", "-C", str(repo), *args], timeout=timeout)
    if check and proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed:\n{proc.stdout}")
    return proc


def resolve_astcheck_bin(explicit: str | None = None) -> str | None:
    cand = explicit or os.environ.get("OMP_ASTCHECK_BIN")
    if cand:
        return cand if Path(cand).exists() else shutil.which(cand)
    return shutil.which("astcheck")


def load_manifest(path: Path | str) -> dict[str, Any]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise TypeError("manifest must be a JSON object")
    mode = data.get("mode", "feature")
    if mode not in {"refactor", "feature", "bugfix"}:
        raise ValueError(f"unsupported mode {mode!r}; expected refactor, feature, or bugfix")
    commands = dict(DEFAULT_COMMANDS)
    commands.update(data.get("commands") or {})
    cov_cfg = data.get("coverage") or {}
    return {
        "name": data.get("name", Path(path).stem),
        "base_sha": data.get("base_sha", ""),
        "mode": mode,
        "target_packages": list(data.get("target_packages") or []),
        "core_packages": list(data.get("core_packages") or []),
        "astcheck_roots": dict(data.get("astcheck_roots") or {}),
        "commands": commands,
        "protected_files": list(data.get("protected_files") or []),
        "max_coverage_drop_pts": float(cov_cfg.get("max_drop_pts", 2.0)),
        "require_loc_non_growth": bool(data.get("require_loc_non_growth", True)),
        "strict_hygiene": bool(data.get("strict_hygiene", False)),
    }


def parse_coverage(snapshot: Path | str) -> float | None:
    cov_file = Path(snapshot) / "coverage.out"
    if not cov_file.exists():
        return None
    proc = run_cmd(["go", "tool", "cover", "-func=coverage.out"], cwd=snapshot, timeout=60)
    match = re.search(r"(?m)^total:\s+\(statements\)\s+([0-9.]+)%", proc.stdout)
    return float(match.group(1)) if match else None


def coverage_passes(after_cov: float | None, base_cov: float | None, max_drop_pts: float = 2.0) -> bool:
    if base_cov is None or after_cov is None:
        return False
    return after_cov + 1e-9 >= base_cov - float(max_drop_pts)


_BASE_COVERAGE_CACHE: dict[tuple[str, str, tuple[str, ...]], float | None] = {}


def measure_base_coverage(repo: Path | str, base_sha: str, test_cmd: list[str] | None) -> float | None:
    if not test_cmd:
        return None
    key = (str(repo), base_sha, tuple(test_cmd))
    if key in _BASE_COVERAGE_CACHE:
        return _BASE_COVERAGE_CACHE[key]
    with tempfile.TemporaryDirectory(prefix="gobench-base-cov-") as tmp:
        snap = Path(tmp) / "base"
        git(repo, "worktree", "add", "--detach", str(snap), base_sha, check=True)
        try:
            proc = run_cmd(test_cmd, cwd=snap)
            cov = parse_coverage(snap) if proc.returncode == 0 else None
            _BASE_COVERAGE_CACHE[key] = cov
            return cov
        finally:
            git(repo, "worktree", "remove", "--force", str(snap))


def read_module_path(snapshot: Path) -> str:
    gomod = snapshot / "go.mod"
    if not gomod.exists():
        return ""
    for line in gomod.read_text(encoding="utf-8", errors="replace").splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and parts[0] == "module":
            return parts[1].strip()
    return ""


def _record_diff_hunk(
    raw: str,
    cur_file: str,
    prod_lines: dict[str, set[int]],
    test_lines: dict[str, set[int]],
) -> bool:
    hunk = _HUNK_RE.match(raw)
    if not hunk:
        return False
    start = int(hunk.group(1))
    count = int(hunk.group(2)) if hunk.group(2) is not None else 1
    if count > 0:
        bucket = test_lines if cur_file.endswith("_test.go") else prod_lines
        bucket.setdefault(cur_file, set()).update(range(start, start + count))
    return True


def _added_test_line_delta(raw: str, cur_file: str) -> int:
    if not cur_file.endswith("_test.go") or not raw.startswith("+") or raw.startswith("+++"):
        return 0
    stripped = raw[1:].strip()
    return 1 if stripped and not stripped.startswith("//") else 0


def parse_diff_go_changes(diff_u0: str) -> tuple[dict[str, set[int]], dict[str, set[int]], int]:
    """Return (changed_prod_lines, changed_test_lines, added_test_code_lines) from git diff -U0."""
    prod_lines: dict[str, set[int]] = {}
    test_lines: dict[str, set[int]] = {}
    added_test_lines = 0
    cur_file: str | None = None

    for raw in diff_u0.splitlines():
        if raw.startswith("+++ b/"):
            rel = raw[6:].strip()
            is_valid = rel.endswith(".go") and not ("testdata/" in rel or "vendor/" in rel)
            cur_file = rel if is_valid else None
            continue
        if cur_file is not None and not _record_diff_hunk(raw, cur_file, prod_lines, test_lines):
            added_test_lines += _added_test_line_delta(raw, cur_file)
    return prod_lines, test_lines, added_test_lines


def parse_coverprofile(cov_path: Path, module_path: str) -> dict[CoverBlock, int]:
    """Parse Go coverprofile into {CoverBlock: hit_count}."""
    blocks: dict[CoverBlock, int] = {}
    if not cov_path.exists():
        return blocks
    prefix = f"{module_path}/" if module_path else ""
    for line in cov_path.read_text(encoding="utf-8", errors="replace").splitlines():
        match = _COVER_LINE_RE.match(line.strip())
        if not match:
            continue
        raw_path, s_line, e_line, stmts, count = match.groups()
        rel = raw_path[len(prefix) :] if prefix and raw_path.startswith(prefix) else raw_path
        blk = CoverBlock(rel, int(s_line), int(e_line), int(stmts))
        blocks[blk] = blocks.get(blk, 0) + int(count)
    return blocks


def classify_go_test_layer(rel_file: str, content: str) -> str:
    """Deterministically classify a Go test file into unit | integration | e2e."""
    norm = f"/{rel_file.replace('\\', '/').lower()}"
    head = "\n".join(content.splitlines()[:15])
    if _E2E_BUILD_RE.search(head) or "/e2e/" in norm or norm.endswith("_e2e_test.go"):
        return "e2e"
    if _INTEG_BUILD_RE.search(head) or "/integration/" in norm or norm.endswith("_integration_test.go"):
        return "integration"
    if _SERVER_RE.search(content) and _STORE_MOCK_RE.search(content):
        return "integration"
    return "unit"


def build_subtest_run_regex(test_path: str) -> str:
    """Convert Go test/subtest path 'TestFoo/case-a' into anchored -test.run regex."""
    return "/".join(f"^{re.escape(part)}$" for part in test_path.split("/"))


def _parse_pass_test_event(line: str, allowed_roots: set[str] | None) -> tuple[str, float] | None:
    stripped = line.strip()
    if not stripped.startswith("{"):
        return None
    try:
        ev = json.loads(stripped)
    except json.JSONDecodeError:
        return None
    tname = ev.get("Test")
    if not tname or ev.get("Action") != "pass":
        return None
    root = str(tname).split("/", 1)[0]
    if allowed_roots is not None and root not in allowed_roots:
        return None
    elapsed = 0.0 if "/" in str(tname) else float(ev.get("Elapsed", 0.0) or 0.0) * 1000.0
    return str(tname), elapsed


def extract_leaf_tests_from_json(json_out: str, allowed_roots: set[str] | None = None) -> tuple[list[str], float]:
    """Parse `go test -json` output and return (leaf_passing_tests, total_elapsed_ms)."""
    passed: list[str] = []
    parents: set[str] = set()
    elapsed_ms = 0.0
    for line in json_out.splitlines():
        parsed = _parse_pass_test_event(line, allowed_roots)
        if parsed is None:
            continue
        tname, ms = parsed
        passed.append(tname)
        elapsed_ms += ms
        if "/" in tname:
            parents.add(tname.rsplit("/", 1)[0])
    leaves = list(dict.fromkeys(t for t in passed if t not in parents))
    return leaves, round(elapsed_ms, 1)


def _index_base_files_and_tests(snapshot: Path, base_sha: str, pkg: str) -> tuple[set[str], set[str]]:
    ls = git(snapshot, "ls-tree", "-r", "--name-only", base_sha, "--", pkg)
    base_prod_files: set[str] = set()
    base_tests: set[str] = set()
    prefix = pkg.rstrip("/") + "/"
    for rel in ls.stdout.splitlines():
        rel = rel.strip()
        if not rel.endswith(".go"):
            continue
        local_name = rel[len(prefix) :] if rel.startswith(prefix) else Path(rel).name
        if not rel.endswith("_test.go"):
            base_prod_files.add(local_name)
            continue
        shown = git(snapshot, "show", f"{base_sha}:{rel}")
        if shown.returncode == 0:
            base_tests.update(f"{local_name}:{fn}" for fn in _TEST_FUNC_RE.findall(shown.stdout))
    return base_prod_files, base_tests


def _is_new_test_pair_rule(rule: str, lhs: str, rhs: str, base_tests: set[str]) -> bool:
    if lhs in base_tests:
        return False
    if rule == "redundant-layer-test":
        return any(anc not in base_tests for anc in rhs.split(",") if anc)
    if rule == "duplicate-test-matrix":
        return rhs not in base_tests
    return True


def _is_newly_introduced_item(item: dict[str, Any], base_prod_files: set[str], base_tests: set[str]) -> bool:
    rule = str(item.get("rule", ""))
    if rule in ("fragment-file", "premature-file-split"):
        return str(item.get("file", "")) not in base_prod_files
    sym = str(item.get("symbol", ""))
    parts = sym.split(":", 1)[1].split("|", 1) if ":" in sym and "|" in sym else []
    if len(parts) != 2 or not parts[0] or not parts[1]:
        return True
    return _is_new_test_pair_rule(rule, parts[0], parts[1], base_tests)


def _rule_budgets(items: list[dict[str, Any]]) -> dict[tuple[str, str, str], int]:
    counts: dict[tuple[str, str, str], int] = {}
    for item in items:
        sev = str(item.get("severity", ""))
        if sev in ("error", "advisory"):
            key = (sev, str(item.get("rule", "")), str(item.get("symbol", "")))
            counts[key] = counts.get(key, 0) + int(item.get("value", 1) or 1)
    return counts


def partition_new_rules(
    rep: dict[str, Any],
    base_prod_files: set[str],
    base_tests: set[str],
) -> tuple[list[str], list[str]]:
    """Partition newly introduced error and advisory rule findings relative to HEAD."""
    before_counts = _rule_budgets(rep.get("before_rule_findings") or [])
    buckets: dict[str, list[str]] = {"error": [], "advisory": []}
    seen_counts: dict[tuple[str, str, str], int] = {}
    for item in rep.get("after_rule_findings") or []:
        sev = str(item.get("severity", ""))
        if sev not in buckets or not _is_newly_introduced_item(item, base_prod_files, base_tests):
            continue
        key = (sev, str(item.get("rule", "")), str(item.get("symbol", "")))
        seen_counts[key] = seen_counts.get(key, 0) + int(item.get("value", 1) or 1)
        if seen_counts[key] > before_counts.get(key, 0):
            buckets[sev].append(f"{item.get('file', '')}:{item.get('line', 1)} {key[1]}: {item.get('message', '')}")
    return buckets["error"], buckets["advisory"]


def _run_json_astcheck(cmd: list[str], cwd: Path) -> tuple[dict[str, Any] | None, str | None]:
    proc = run_cmd(cmd, cwd=cwd, timeout=60)
    if proc.returncode != 0:
        return None, proc.stdout[-1000:]
    try:
        return json.loads(proc.stdout), None
    except json.JSONDecodeError:
        return None, "astcheck returned invalid JSON"


def _collect_root_depths(
    binary: str,
    snap_path: Path,
    pkg_dir: Path,
    base_sha: str,
    root_fns: list[str],
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    out: list[dict[str, Any]] = []
    errs: dict[str, str] = {}
    for root_fn in root_fns:
        rjson, err = _run_json_astcheck([binary, "-dir", str(pkg_dir), "-shallow", "-root", root_fn, "-diff", base_sha], snap_path)
        if err or rjson is None:
            errs[root_fn] = err or "missing root diff"
            continue
        out.append({
            "root": root_fn,
            "before_max_entry_call_depth": (rjson.get("before") or {}).get("max_entry_call_depth"),
            "after_max_entry_call_depth": (rjson.get("after") or {}).get("max_entry_call_depth"),
            "delta": (rjson.get("delta") or {}).get("max_entry_call_depth"),
        })
    return out, errs


def _analyze_one_target_pkg(
    binary: str,
    snap_path: Path,
    base_sha: str,
    pkg: str,
    root_fns: list[str],
    state: dict[str, Any],
) -> None:
    pkg_dir = snap_path / pkg
    if not pkg_dir.is_dir():
        return
    rep, err = _run_json_astcheck([binary, "-dir", str(pkg_dir), "-shallow", "-diff", base_sha], snap_path)
    if err or rep is None:
        state["errors"][pkg] = err or "missing diff"
        return
    state["packages"][pkg] = rep
    base_prod, base_tests = _index_base_files_and_tests(snap_path, base_sha, pkg)
    blk, adv = partition_new_rules(rep, base_prod, base_tests)
    if blk:
        state["new_blocking_rules"][pkg] = blk
    rep["new_similarity_advisories"] = adv
    snap_json, _ = _run_json_astcheck([binary, "-dir", str(pkg_dir), "-shallow"], snap_path)
    if snap_json is not None:
        state["snapshots"][pkg] = snap_json
    r_list, r_errs = _collect_root_depths(binary, snap_path, pkg_dir, base_sha, root_fns)
    if r_list:
        state["roots"][pkg] = r_list
    for rname, rerr in r_errs.items():
        state["errors"][f"{pkg}:{rname}"] = rerr


def run_astcheck_diff(
    snapshot: Path | str,
    base_sha: str,
    target_packages: list[str],
    astcheck_roots: dict[str, list[str]] | None = None,
    astcheck_bin: str | None = None,
) -> dict[str, Any]:
    binary = resolve_astcheck_bin(astcheck_bin)
    if not binary:
        return {"available": False, "error": "astcheck binary not found", "packages": {}, "roots": {}, "snapshots": {}}
    snap_path = Path(snapshot)
    roots_cfg = astcheck_roots or {}
    state: dict[str, Any] = {
        "available": True,
        "packages": {},
        "snapshots": {},
        "roots": {},
        "new_blocking_rules": {},
        "errors": {},
    }
    for pkg in target_packages:
        _analyze_one_target_pkg(binary, snap_path, base_sha, pkg, roots_cfg.get(pkg, []), state)
    return state


def _package_hygiene_findings(pkg: str, rep: dict[str, Any], pkg_rules: list[str]) -> tuple[list[str], list[str]]:
    delta = rep.get("delta") or {}
    findings = [f"{pkg}: +{delta[field]} {label}" for field, label in _DELTA_HYGIENE_SPEC if delta.get(field, 0) > 0]
    if rep.get("added_nolints"):
        findings.append(f"{pkg}: +{len(rep['added_nolints'])} nolint(s)")
    if rep.get("added_test_skips"):
        findings.append(f"{pkg}: +{len(rep['added_test_skips'])} test skip(s)")
    if rep.get("added_dead_unexported"):
        names = ", ".join(s["name"] for s in rep["added_dead_unexported"])
        findings.append(f"{pkg}: unused unexported func(s): {names}")
    blocking = [f"{pkg}/{rmsg}" for rmsg in pkg_rules]
    findings.extend(blocking)
    return findings, blocking


def _combine_pkg_deltas(packages: dict[str, Any], target_packages: list[str]) -> dict[str, int]:
    totals = {"production_lines": 0, "total_cognitive": 0, "total_cyclomatic": 0, "hotspot_count": 0}
    for pkg in target_packages:
        rep = packages.get(pkg) or {}
        delta = rep.get("delta") or {}
        for field in totals:
            totals[field] += int(delta.get(field, 0) or 0)
    return totals


def _collect_target_findings(
    packages: dict[str, Any],
    new_rules_map: dict[str, Any] | None,
    target_packages: list[str],
) -> tuple[list[str], list[str]]:
    rules_by_pkg = new_rules_map or {}
    findings: list[str] = []
    blocking_rules: list[str] = []
    for pkg in target_packages:
        rep = packages.get(pkg)
        if rep is None:
            findings.append(f"{pkg}: missing astcheck diff")
            continue
        pkg_f, pkg_b = _package_hygiene_findings(pkg, rep, rules_by_pkg.get(pkg, []))
        findings.extend(pkg_f)
        blocking_rules.extend(pkg_b)
    return findings, blocking_rules


def _refactor_simplification_flags(
    mode: str,
    packages: dict[str, Any],
    combined: dict[str, int],
    core_packages: list[str],
    require_loc_non_growth: bool,
) -> tuple[bool, bool]:
    if mode != "refactor":
        return True, True
    cog = combined["total_cognitive"]
    non_growing_hotspots = cog <= 0 and combined["hotspot_count"] <= 0
    max_cyc = max(14, (abs(min(0, cog)) + 1) // 2)
    no_slice_sub_ok = non_growing_hotspots and combined["total_cyclomatic"] <= max_cyc
    core_deltas = _combine_pkg_deltas(packages, core_packages)
    core_reduced = min(core_deltas["total_cognitive"], core_deltas["production_lines"]) < 0
    loc_ok = (not require_loc_non_growth) or combined["production_lines"] <= 0
    return non_growing_hotspots and core_reduced and loc_ok, no_slice_sub_ok


def _collect_similarity_advisories(packages: dict[str, Any], target_packages: list[str]) -> list[str]:
    out: list[str] = []
    for pkg in target_packages:
        rep = packages.get(pkg) or {}
        for item in rep.get("new_similarity_advisories") or []:
            out.append(f"{pkg}: {item}")
    return out


def evaluate_astcheck_gates(
    mode: str,
    ast_diff: dict[str, Any],
    target_packages: list[str],
    core_packages: list[str],
    require_loc_non_growth: bool = True,
    strict_hygiene: bool = False,
) -> dict[str, Any]:
    if not ast_diff.get("available"):
        return {
            "astcheck_pass": False,
            "simplification_pass": False,
            "cog_subtraction_pass": False,
            "combined_delta": {},
            "hygiene_findings": ["astcheck unavailable"],
            "blocking_rule_findings": [],
            "similarity_advisories": [],
        }
    packages = ast_diff.get("packages") or {}
    findings, blocking_rules = _collect_target_findings(packages, ast_diff.get("new_blocking_rules"), target_packages)
    sim_adv = _collect_similarity_advisories(packages, target_packages)
    combined = _combine_pkg_deltas(packages, target_packages)
    ran_cleanly = not ast_diff.get("errors") and set(target_packages).issubset(packages)
    astcheck_ok = ran_cleanly and not (strict_hygiene and findings)
    if ran_cleanly and target_packages:
        simp_ok, cog_ok = _refactor_simplification_flags(
            mode, packages, combined, core_packages or target_packages, require_loc_non_growth
        )
    else:
        simp_ok = cog_ok = mode != "refactor"
    return {
        "astcheck_pass": astcheck_ok,
        "simplification_pass": simp_ok,
        "cog_subtraction_pass": cog_ok,
        "combined_delta": combined,
        "hygiene_findings": findings,
        "blocking_rule_findings": blocking_rules,
        "similarity_advisories": sim_adv,
    }


def _root_test_id(subtest_label: str) -> str:
    return subtest_label.split("/", 1)[0]


def _subsumes(cov_b: set[str], idx_b: int, cov_a: set[str], idx_a: int) -> bool:
    return cov_b < cov_a or (cov_b == cov_a and idx_a < idx_b)


def _find_cross_superset(
    idx: int,
    ordered: list[str],
    subtest_blocks: dict[str, set[str]],
    subtest_layers: dict[str, str],
) -> str | None:
    tb = ordered[idx]
    cov_b = subtest_blocks[tb]
    layer_b = subtest_layers.get(tb, "unit")
    root_b = _root_test_id(tb)
    for ta_idx, ta in enumerate(ordered):
        same_peer_layer = _root_test_id(ta) != root_b and subtest_layers.get(ta, "unit") == layer_b
        if same_peer_layer and _subsumes(cov_b, idx, subtest_blocks[ta], ta_idx):
            return ta
    return None


def _find_same_layer_subsumptions(
    ordered: list[str],
    subtest_blocks: dict[str, set[str]],
    subtest_layers: dict[str, str],
    diff_block_keys: set[str],
) -> tuple[list[str], int]:
    cross_func: list[str] = []
    intra_table = 0
    for idx, tb in enumerate(ordered):
        cov_b = subtest_blocks[tb]
        if not (cov_b & diff_block_keys):
            continue
        root_b = _root_test_id(tb)
        if any(_root_test_id(ta) == root_b and ta != tb and _subsumes(cov_b, idx, subtest_blocks[ta], i) for i, ta in enumerate(ordered)):
            intra_table += 1
            continue
        cross_sup = _find_cross_superset(idx, ordered, subtest_blocks, subtest_layers)
        if cross_sup is not None:
            cross_func.append(f"{tb} <= {cross_sup} ({subtest_layers.get(tb, 'unit')})")
    return cross_func, intra_table


def _find_upward_bloat_for_layer(
    layer: str,
    ordered: list[str],
    subtest_blocks: dict[str, set[str]],
    subtest_layers: dict[str, str],
    unit_private_cov: set[str],
) -> list[str]:
    layer_tests = [t for t in ordered if subtest_layers.get(t) == layer]
    happy_cov: set[str] = set()
    err_tests: list[str] = []
    for tname in layer_tests:
        if _ERR_SUBTEST_RE.search(tname.rsplit("/", 1)[-1]):
            err_tests.append(tname)
        else:
            happy_cov |= subtest_blocks[tname]
    if not happy_cov:
        return []
    out: list[str] = []
    for terr in err_tests:
        delta = subtest_blocks[terr] - happy_cov
        if delta and delta <= unit_private_cov:
            out.append(f"{terr} ({layer}: +{len(delta)} private-only block(s) already covered by unit)")
    return out


def _fan_in_summary(fan_in_counts: list[int]) -> dict[str, int | float]:
    touched = sum(1 for c in fan_in_counts if c > 0)
    return {
        "touched_test_covered_diff_blocks": touched,
        "max_test_fan_in": max(fan_in_counts) if fan_in_counts else 0,
        "median_test_fan_in": round(float(statistics.median(fan_in_counts)), 1) if fan_in_counts else 0.0,
        "diff_blocks_without_touched_test": len(fan_in_counts) - touched,
    }


def analyze_subtest_sets(
    subtest_blocks: dict[str, set[str]],
    subtest_layers: dict[str, str],
    diff_block_keys: set[str],
    private_block_keys: set[str],
) -> dict[str, Any]:
    """Compute distinct-test fan-in, same-layer subsumption, and cross-layer marginal bloat."""
    fan_in_counts = [sum(1 for cov in subtest_blocks.values() if bkey in cov) for bkey in sorted(diff_block_keys)]
    ordered = sorted(subtest_blocks.keys())
    unit_private_cov = set().union(
        *(cov & private_block_keys for t, cov in subtest_blocks.items() if subtest_layers.get(t, "unit") == "unit")
    )
    upward = _find_upward_bloat_for_layer("integration", ordered, subtest_blocks, subtest_layers, unit_private_cov)
    upward.extend(_find_upward_bloat_for_layer("e2e", ordered, subtest_blocks, subtest_layers, unit_private_cov))
    cross_sub, intra_sub = _find_same_layer_subsumptions(ordered, subtest_blocks, subtest_layers, diff_block_keys)
    return {
        "profiled_subtests": len(subtest_blocks),
        **_fan_in_summary(fan_in_counts),
        "same_layer_subsumed": cross_sub,
        "intra_table_subsumed_count": intra_sub,
        "cross_layer_upward_bloat": upward,
    }


def _build_spans_by_file(snapshots: dict[str, Any]) -> dict[str, list[FuncSpan]]:
    by_file: dict[str, list[FuncSpan]] = {}
    for pkg, rep in snapshots.items():
        for fn in rep.get("functions") or []:
            rel = f"{pkg.rstrip('/')}/{fn['file']}"
            start = int(fn.get("line", 1))
            length = max(1, int(fn.get("lines", 1)))
            span = FuncSpan(
                rel,
                str(fn.get("name", "")),
                start,
                start + length - 1,
                int(fn.get("cognitive", 0)),
                bool(fn.get("exported", False)),
            )
            by_file.setdefault(rel, []).append(span)
    return by_file


def _enclosing_span(blk: CoverBlock, by_file: dict[str, list[FuncSpan]]) -> FuncSpan | None:
    for span in by_file.get(blk.rel_file, ()):
        if span.start_line <= blk.start_line and blk.end_line <= span.end_line:
            return span
    return None


def _index_test_file_layers(snapshot: Path, pkg: str, tfuncs: list[dict[str, Any]]) -> dict[str, str]:
    pkg_prefix = pkg.rstrip("/") + "/"
    layer_by_file: dict[str, str] = {}
    for tf in tfuncs:
        fname = str(tf.get("file", ""))
        if fname and fname not in layer_by_file:
            fpath = snapshot / pkg / fname
            content = fpath.read_text(encoding="utf-8", errors="replace") if fpath.exists() else ""
            layer_by_file[fname] = classify_go_test_layer(f"{pkg_prefix}{fname}", content)
    return layer_by_file


def _touched_test_roots(
    snapshot: Path,
    pkg: str,
    changed_test_lines: dict[str, set[int]],
    snap_rep: dict[str, Any],
) -> tuple[set[str], dict[str, str]]:
    """Return (touched_root_test_names, {TestName: layer})."""
    tfuncs = list(snap_rep.get("test_functions") or [])
    layer_by_file = _index_test_file_layers(snapshot, pkg, tfuncs)
    pkg_prefix = pkg.rstrip("/") + "/"
    fn_layers: dict[str, str] = {}
    touched_roots: set[str] = set()

    for idx, tf in enumerate(tfuncs):
        fname = str(tf.get("file", ""))
        tname = str(tf.get("name", ""))
        start = int(tf.get("line", 1))
        same_next = idx + 1 < len(tfuncs) and tfuncs[idx + 1].get("file") == fname
        next_start = int(tfuncs[idx + 1].get("line", 10**9)) if same_next else 10**9
        fn_layers[tname] = layer_by_file.get(fname, "unit")
        edited = changed_test_lines.get(f"{pkg_prefix}{fname}")
        if edited and any(start <= ln < next_start for ln in edited):
            touched_roots.add(tname)
    return touched_roots, fn_layers


def _partition_coverage_blocks(
    main_blocks: dict[CoverBlock, int],
    prod_lines: dict[str, set[int]],
    spans_by_file: dict[str, list[FuncSpan]],
    target_prefixes: tuple[str, ...],
) -> _CoveragePartition:
    diff_blocks: dict[str, int] = {}
    cog2_blocks: dict[str, int] = {}
    private_keys: set[str] = set()
    target_keys: set[str] = set()

    for blk, hits in main_blocks.items():
        if not blk.rel_file.startswith(target_prefixes):
            continue
        target_keys.add(blk.key)
        enc = _enclosing_span(blk, spans_by_file)
        if enc is not None and not enc.exported:
            private_keys.add(blk.key)
        f_lines = prod_lines.get(blk.rel_file)
        if f_lines and any(ln in f_lines for ln in range(blk.start_line, blk.end_line + 1)):
            diff_blocks[blk.key] = hits
            if enc is None or enc.cognitive >= 2:
                cog2_blocks[blk.key] = hits
    return _CoveragePartition(diff_blocks, cog2_blocks, private_keys, target_keys)


def _compile_cover_test_bin(env: SubtestProfileEnv, pkg: str) -> Path | None:
    test_bin = env.tmp_dir / f"{pkg.replace('/', '_')}.test"
    cproc = run_cmd(
        [
            "go",
            "test",
            "-c",
            "-cover",
            "-covermode=set",
            *env.test_cfg.compile_flags,
            f"-coverpkg={env.coverpkg_csv}",
            "-o",
            str(test_bin),
            f"./{pkg.rstrip('/')}",
        ],
        cwd=env.snapshot,
        timeout=120,
    )
    return test_bin if cproc.returncode == 0 and test_bin.exists() else None


def _discover_pkg_leaves(
    snapshot: Path,
    pkg: str,
    allowed_roots: set[str] | None,
    test_cfg: GoTestConfig = GoTestConfig(),
) -> tuple[list[str], float]:
    jcmd = ["go", "test", "-count=1", "-json", *test_cfg.all_flags()]
    if allowed_roots:
        jcmd.extend(["-run", "^(?:" + "|".join(re.escape(r) for r in sorted(allowed_roots)) + ")$"])
    jcmd.append(f"./{pkg.rstrip('/')}")
    jproc = run_cmd(jcmd, cwd=snapshot, timeout=120)
    if jproc.returncode != 0:
        return [], 0.0
    return extract_leaf_tests_from_json(jproc.stdout, allowed_roots)


def _profile_pkg_subtests(
    env: SubtestProfileEnv,
    pkg: str,
    test_lines: dict[str, set[int]],
    snap_rep: dict[str, Any],
    budget: int,
) -> tuple[dict[str, set[str]], dict[str, str], float]:
    if not snap_rep.get("test_functions"):
        return {}, {}, 0.0
    allowed_roots, fn_layers = _touched_test_roots(env.snapshot, pkg, test_lines, snap_rep)
    if not allowed_roots:
        return {}, {}, 0.0
    leaves, _ = _discover_pkg_leaves(env.snapshot, pkg, allowed_roots, env.test_cfg)
    test_bin = _compile_cover_test_bin(env, pkg) if leaves else None
    if test_bin is None:
        return {}, {}, 0.0
    blocks_out: dict[str, set[str]] = {}
    layers_out: dict[str, str] = {}
    leaf_ms = 0.0
    bin_flags = env.test_cfg.binary_run_flags()
    for idx, leaf in enumerate(leaves[:budget]):
        cov_out = env.tmp_dir / f"sub_{pkg.replace('/', '_')}_{idx}.cov"
        t0 = time.perf_counter()
        rproc = run_cmd(
            [str(test_bin), f"-test.run={build_subtest_run_regex(leaf)}", *bin_flags, f"-test.coverprofile={cov_out}"],
            cwd=env.snapshot / pkg,
            timeout=30,
        )
        leaf_ms += (time.perf_counter() - t0) * 1000.0
        if rproc.returncode == 0:
            prof = parse_coverprofile(cov_out, env.module_path)
            label = f"{pkg}:{leaf}"
            blocks_out[label] = {b.key for b, c in prof.items() if c > 0 and b.key in env.target_keys}
            layers_out[label] = fn_layers.get(leaf.split("/", 1)[0], "unit")
    return blocks_out, layers_out, leaf_ms


def _collect_all_subtest_profiles(
    snapshot: Path,
    target_packages: list[str],
    test_lines: dict[str, set[int]],
    snapshots_map: dict[str, Any],
    part: _CoveragePartition,
    test_cfg: GoTestConfig = GoTestConfig(),
) -> _SubtestProfiles:
    coverpkg_csv = ",".join(f"./{p.rstrip('/')}" for p in target_packages if (snapshot / p).is_dir())
    layer_counts = {"unit": 0, "integration": 0, "e2e": 0}
    if not coverpkg_csv:
        return _SubtestProfiles({}, {}, layer_counts, 0.0)
    module_path = read_module_path(snapshot)
    subtest_blocks: dict[str, set[str]] = {}
    subtest_layers: dict[str, str] = {}
    total_ms = 0.0
    budget = MAX_SUBTEST_PROFILES

    with tempfile.TemporaryDirectory(prefix="gobench-subcov-") as tmp_str:
        env = SubtestProfileEnv(snapshot, Path(tmp_str), coverpkg_csv, module_path, part.target_keys, test_cfg)
        for pkg in target_packages:
            if budget <= 0 or not (snapshot / pkg).is_dir():
                continue
            b_map, l_map, pkg_ms = _profile_pkg_subtests(env, pkg, test_lines, snapshots_map.get(pkg) or {}, budget)
            total_ms += pkg_ms
            budget -= len(b_map)
            subtest_blocks.update(b_map)
            subtest_layers.update(l_map)
            for lyr in l_map.values():
                layer_counts[lyr] = layer_counts.get(lyr, 0) + 1
    return _SubtestProfiles(subtest_blocks, subtest_layers, layer_counts, total_ms)


def _build_patch_coverprofile(snapshot: Path, target_packages: list[str], test_cfg: GoTestConfig) -> tuple[Path, int]:
    existing_targets = [f"./{p.rstrip('/')}" for p in target_packages if (snapshot / p).is_dir()]
    if not existing_targets:
        return snapshot / "coverage.out", 0
    run_pkgs = list(dict.fromkeys([*test_cfg.pkgs, *existing_targets]))
    patch_cov = snapshot / "patch_coverage.out"
    coverpkg = ",".join(existing_targets)
    proc = run_cmd(
        [
            "go",
            "test",
            "-race",
            "-count=1",
            *test_cfg.all_flags(),
            f"-coverpkg={coverpkg}",
            f"-coverprofile={patch_cov.name}",
            *run_pkgs,
        ],
        cwd=snapshot,
    )
    return (patch_cov if patch_cov.exists() else snapshot / "coverage.out"), proc.returncode


def _safe_ratio(num: float, den: int, scale: float = 1.0, digits: int = 2) -> float | None:
    return round(scale * num / den, digits) if den > 0 else None


def _count_hit_blocks(blocks: dict[str, int]) -> tuple[int, int, float | None]:
    total = len(blocks)
    covered = sum(1 for hits in blocks.values() if hits > 0)
    return total, covered, _safe_ratio(covered, total, scale=100.0, digits=1)


def compute_coverage_scorecard(
    snapshot: Path,
    base_sha: str,
    head_sha: str,
    target_packages: list[str],
    ast_diff: dict[str, Any],
    cov_profile_path: Path | None = None,
    test_cfg: GoTestConfig = GoTestConfig(),
) -> dict[str, Any]:
    """Compute patch block coverage (overall + cog>=2) with raw denominators and subtest efficiency."""
    module_path = read_module_path(snapshot)
    diff_u0 = git(snapshot, "diff", "-U0", f"{base_sha}..{head_sha}", "--", "*.go").stdout
    prod_lines, test_lines, added_test_lines = parse_diff_go_changes(diff_u0)
    main_blocks = parse_coverprofile(cov_profile_path or (snapshot / "coverage.out"), module_path)
    spans_by_file = _build_spans_by_file(ast_diff.get("snapshots") or {})
    target_prefixes = tuple(p.rstrip("/") + "/" for p in target_packages)
    part = _partition_coverage_blocks(main_blocks, prod_lines, spans_by_file, target_prefixes)

    tot_diff, cov_diff, diff_pct = part.diff_summary()
    tot_cog2, cov_cog2, cog2_pct = part.cog2_summary()
    snapshots_map = ast_diff.get("snapshots") or {}
    profiles = (
        _collect_all_subtest_profiles(snapshot, target_packages, test_lines, snapshots_map, part, test_cfg)
        if (tot_diff > 0 or test_lines)
        else _SubtestProfiles({}, {}, {"unit": 0, "integration": 0, "e2e": 0}, 0.0)
    )
    sub_stats = analyze_subtest_sets(
        profiles.blocks_by_subtest, profiles.layers_by_subtest, set(part.diff_blocks.keys()), part.private_keys
    )
    touched_cov = int(sub_stats["touched_test_covered_diff_blocks"])
    untouched_cov = max(0, cov_diff - touched_cov)
    return {
        "total_diff_blocks": tot_diff,
        "covered_diff_blocks": cov_diff,
        "patch_block_cov_pct": diff_pct,
        "total_cog2_diff_blocks": tot_cog2,
        "covered_cog2_diff_blocks": cov_cog2,
        "cog2_patch_block_cov_pct": cog2_pct,
        "added_test_lines": added_test_lines,
        "added_test_lines_per_diff_block": _safe_ratio(added_test_lines, touched_cov),
        "added_test_lines_per_covered_block": _safe_ratio(added_test_lines, cov_diff),
        "caller_test_reuse_pct": _safe_ratio(untouched_cov, cov_diff, scale=100.0, digits=1),
        "touched_test_ms": round(profiles.total_ms, 1),
        "test_ms_per_diff_block": _safe_ratio(profiles.total_ms, touched_cov),
        "layer_subtest_counts": profiles.layer_counts,
        **sub_stats,
    }


def _score_patch_coverage(
    snap: Path,
    revs: tuple[str, str],
    target_packages: list[str],
    ast_diff: dict[str, Any],
    test_cfg: GoTestConfig,
) -> tuple[dict[str, Any], int]:
    resolved_base, head_sha = revs
    if head_sha == resolved_base:
        return {}, 0
    patch_cov_path, patch_rc = _build_patch_coverprofile(snap, target_packages, test_cfg)
    if patch_rc != 0:
        return {}, patch_rc
    return (
        compute_coverage_scorecard(snap, resolved_base, head_sha, target_packages, ast_diff, patch_cov_path, test_cfg),
        0,
    )


def _evaluate_worktree_snapshot(
    snap: Path,
    manifest: dict[str, Any],
    revs: tuple[str, str],
    target_packages: list[str],
    resolved_base_cov: float | None,
    astcheck_bin: str | None,
) -> dict[str, Any]:
    resolved_base, _ = revs
    cmds = manifest["commands"]
    step_codes = {
        name: (0 if not cmds.get(name) else run_cmd(cmds[name], cwd=snap).returncode)
        for name in ("build", "vet", "lint", "test")
    }
    test_ok = step_codes["test"] == 0
    cov = parse_coverage(snap) if test_ok else None
    cov_ok = True if not cmds.get("test") else coverage_passes(cov, resolved_base_cov, manifest["max_coverage_drop_pts"])
    ast_diff = run_astcheck_diff(snap, resolved_base, target_packages, manifest["astcheck_roots"], astcheck_bin=astcheck_bin)
    ast_eval = evaluate_astcheck_gates(
        manifest["mode"],
        ast_diff,
        target_packages,
        manifest["core_packages"],
        require_loc_non_growth=manifest.get("require_loc_non_growth", True),
        strict_hygiene=manifest.get("strict_hygiene", False),
    )
    test_cfg = parse_go_test_config(cmds.get("test"))
    cov_scorecard, patch_cov_rc = (
        _score_patch_coverage(snap, revs, target_packages, ast_diff, test_cfg)
        if test_ok
        else ({}, 0)
    )
    return {
        "build_ok": step_codes["build"] == 0,
        "vet_ok": step_codes["vet"] == 0,
        "lint_ok": step_codes["lint"] == 0,
        "test_ok": test_ok and patch_cov_rc == 0,
        "scorer_timeout": any(code == 124 for code in (*step_codes.values(), patch_cov_rc)),
        "cov": cov,
        "cov_ok": cov_ok,
        "ast_diff": ast_diff,
        "ast_eval": ast_eval,
        "cov_scorecard": cov_scorecard,
    }


def _resolve_target_packages(manifest: dict[str, Any], changed_files: list[str]) -> list[str]:
    if manifest["target_packages"]:
        changed_go_pkgs = {
            str(Path(f).parent)
            for f in changed_files
            if f.endswith(".go") and "testdata/" not in f and "vendor/" not in f
        }
        return sorted(set(manifest["target_packages"]) | changed_go_pkgs)
    return sorted({
        str(Path(f).parent)
        for f in changed_files
        if f.endswith(".go") and "testdata/" not in f and "vendor/" not in f
    })


def evaluate_revision(
    repo: Path | str,
    manifest: dict[str, Any],
    head_rev: str = "HEAD",
    base_sha: str | None = None,
    base_coverage: float | None = None,
    astcheck_bin: str | None = None,
) -> dict[str, Any]:
    repo_path = Path(repo).resolve()
    resolved_base = base_sha or manifest["base_sha"]
    if not resolved_base:
        raise ValueError("base_sha must be set in manifest or via --base-sha")

    base_ok = git(repo_path, "rev-parse", "--verify", f"{resolved_base}^{{commit}}").returncode == 0
    head_sha = git(repo_path, "rev-parse", "--verify", f"{head_rev}^{{commit}}", check=True).stdout.strip()
    changed_files = [f for f in git(repo_path, "diff", "--name-only", f"{resolved_base}..{head_sha}").stdout.splitlines() if f]
    protected_touched = [f for f in manifest["protected_files"] if f in changed_files]
    target_packages = _resolve_target_packages(manifest, changed_files)
    resolved_base_cov = (
        measure_base_coverage(repo_path, resolved_base, manifest["commands"].get("test"))
        if base_coverage is None and base_ok and manifest["commands"].get("test")
        else base_coverage
    )

    with tempfile.TemporaryDirectory(prefix="gobench-snap-") as tmp:
        snap = Path(tmp) / "snap"
        git(repo_path, "worktree", "add", "--detach", str(snap), head_sha, check=True)
        try:
            snap_res = _evaluate_worktree_snapshot(
                snap, manifest, (resolved_base, head_sha), target_packages, resolved_base_cov, astcheck_bin
            )
        finally:
            git(repo_path, "worktree", "remove", "--force", str(snap))

    ast_eval = snap_res["ast_eval"]
    gates = {
        "base_sha_verified": base_ok,
        "build_pass": snap_res["build_ok"],
        "vet_pass": snap_res["vet_ok"],
        "lint_pass": snap_res["lint_ok"],
        "test_pass": snap_res["test_ok"],
        "coverage_pass": snap_res["cov_ok"],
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
        "coverage_total": snap_res["cov"],
        "base_coverage_total": resolved_base_cov,
        "coverage_efficiency": snap_res["cov_scorecard"],
        "gates": gates,
        "cog_subtraction_pass": ast_eval["cog_subtraction_pass"],
        "scorer_timeout": snap_res["scorer_timeout"],
        "passed": all(gates.values()),
        "combined_delta": ast_eval["combined_delta"],
        "hygiene_findings": ast_eval["hygiene_findings"],
        "blocking_rule_findings": ast_eval["blocking_rule_findings"],
        "similarity_advisories": ast_eval["similarity_advisories"],
        "astcheck_diff": snap_res["ast_diff"],
    }


def main() -> None:
    ap = argparse.ArgumentParser(description="Manifest-driven Go quality and subtest coverage evaluator")
    ap.add_argument("--manifest", required=True, type=Path, help="path to task manifest JSON")
    ap.add_argument("--repo", required=True, type=Path, help="path to target Go git repository")
    ap.add_argument("--head", default="HEAD", help="candidate git revision to evaluate")
    ap.add_argument("--base-sha", default=None, help="override manifest base_sha")
    ap.add_argument("--base-coverage", type=float, default=None, help="optional baseline coverage percentage")
    ap.add_argument("--astcheck-bin", default=None, help="optional explicit astcheck binary path")
    ap.add_argument("--output", default=None, type=Path, help="optional output JSON file path")
    args = ap.parse_args()

    manifest = load_manifest(args.manifest)
    report = evaluate_revision(
        args.repo,
        manifest,
        head_rev=args.head,
        base_sha=args.base_sha,
        base_coverage=args.base_coverage,
        astcheck_bin=args.astcheck_bin,
    )
    rendered = json.dumps(report, indent=2)
    if args.output:
        args.output.write_text(rendered + "\n", encoding="utf-8")
    else:
        print(rendered)
    raise SystemExit(0 if report["passed"] else 1)


if __name__ == "__main__":
    main()
