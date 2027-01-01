#!/usr/bin/env python3
"""Canonical benchmark dataset loader, producer normalizer, and non-holdout transcript parser."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

BENCH_DATASET_SCHEMA = "bench_dataset.v1"
DEFAULT_HOLDOUT_TASKS = frozenset({"a3", "a3-open-api-feature"})
DEFAULT_MAX_TIME_S = 900.0

_RULE_BRACKET_RE = re.compile(r"\[\d+%\]\s*([a-z0-9-]+):")
_SOURCE_TAG_RE = re.compile(r"\[(?:astcheck|pycheck|tscheck|shcheck):([a-z0-9-]+)\]")
_CYC_COG_RE = re.compile(r"\(cyc=\d+,\s*cog=\d+\)")
_VERIFY_CMD_RE = re.compile(
    r"\b(?:go\s+(?:test|build|vet)|pytest|node\s+--test|pyright|ruff\s+check|astcheck|pycheck|tscheck)\b"
)
_COMMIT_CMD_RE = re.compile(r"\bgit\s+commit\b|commit\.draft\s*\(")
_EDIT_OPEN_RE = re.compile(r"^@@" + r":open\s+(.+)$", re.MULTILINE)
_TEXT_RULE_HINTS = (
    ("total_cyclomatic grew", "cyclomatic-slicing"),
    ("runaway helper slicing", "runaway-slicing"),
    ("test cases changed vs HEAD", "test-case-edit"),
    ("0 added/updated test cases", "missing-tests"),
)


@dataclass(frozen=True)
class ScopeDelta:
    production_lines: int
    total_cognitive: int
    total_cyclomatic: int
    hotspot_count: int


@dataclass(frozen=True)
class GateFlags:
    build_pass: bool
    vet_pass: bool
    test_pass: bool
    coverage_pass: bool | None
    astcheck_pass: bool
    passed: bool


@dataclass(frozen=True)
class CoverageCounts:
    total_diff_blocks: int
    covered_diff_blocks: int
    total_cog2_diff_blocks: int
    covered_cog2_diff_blocks: int
    added_test_lines: int
    touched_test_covered_blocks: int
    profiled_subtests: int
    same_layer_subsumed_count: int
    intra_table_subsumed_count: int
    upward_bloat_count: int
    touched_test_ms: float


@dataclass(frozen=True)
class ScopeMetrics:
    source: str
    gates: GateFlags
    coverage_total: float | None
    delta: ScopeDelta
    coverage: CoverageCounts | None
    hygiene_count: int | None
    blocking_rule_count: int | None
    advisory_count: int | None
    advisory_rules: list[str]


@dataclass(frozen=True)
class JudgeScore:
    behavioral_fidelity: float | None
    boundary_ownership: float | None
    abstraction_restraint: float | None
    api_ergonomics: float | None
    test_quality: float | None
    minimalism_hygiene: float | None
    total: float | None
    defect_flags: list[str]


@dataclass(frozen=True)
class AbPairResult:
    opus_run: str | None
    winner: str
    cand_score_mean: float | None
    opus_score_mean: float | None
    signed_margin: float | None
    reasons: list[str]


@dataclass(frozen=True)
class PhaseTiming:
    pre_first_edit_s: float
    edit_loop_s: float
    verification_wait_s: float
    post_commit_or_stop_tail_s: float
    edit_count: int
    verify_cmd_count: int


@dataclass(frozen=True)
class HookEvent:
    session_ref: str
    hook: str
    kind: str
    rel_file: str | None
    rules: list[str]
    item_count: int
    is_truncated: bool
    resolution: str


@dataclass(frozen=True)
class RuleTransition:
    session_ref: str
    rel_file: str
    from_rule: str
    to_rule: str


@dataclass(frozen=True)
class SessionTrace:
    phases: PhaseTiming
    interventions: list[HookEvent]
    transitions: list[RuleTransition]
    advisor_blocker_count: int
    stop_continuation_count: int


@dataclass(frozen=True)
class RunIdentity:
    run_key: str
    producer: str
    source_path: str
    candidate: str
    arm: str
    model: str
    thinking: str
    advisor: str | None
    task_id: str
    task_name: str
    mode: str
    repeat: int
    is_holdout: bool


@dataclass(frozen=True)
class RunExecution:
    wall_s: float
    max_time_s: float
    workers: int | None
    loadavg_1m: float | None
    commits: int
    clean_tree: bool
    exit_code: int
    complete: bool
    invalid: bool
    stop_mode: str
    base_coverage_total: float | None
    telemetry: dict[str, Any]


@dataclass(frozen=True)
class RunRecord:
    identity: RunIdentity
    execution: RunExecution
    committed_scope: ScopeMetrics | None
    worktree_scope: ScopeMetrics | None
    judge: JudgeScore | None
    ab_result: AbPairResult | None
    session_trace: SessionTrace | None


@dataclass(frozen=True)
class OnnxUniqueDecision:
    key: str
    rule: str
    location: str
    original_severity: str
    same_domain_logic: float | None
    merge_needs_mode_flag: float | None
    crosses_layer_boundary: float | None
    would_action: str
    uncached_latency_ms: float | None
    eval_occurrences: int
    cache_hits: int
    candidates_seen: list[str]


@dataclass(frozen=True)
class BenchDataset:
    schema_version: str
    holdout_tasks: list[str]
    runs: list[RunRecord]
    onnx_unique_decisions: list[OnnxUniqueDecision]
    onnx_total_rows: int

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _int_field(mapping: dict[str, Any], key: str) -> int:
    val = mapping.get(key)
    return int(val) if isinstance(val, (int, float)) else 0


def _opt_float(mapping: dict[str, Any], key: str) -> float | None:
    val = mapping.get(key)
    return float(val) if isinstance(val, (int, float)) else None


def _dict_field(mapping: dict[str, Any], key: str) -> dict[str, Any]:
    val = mapping.get(key)
    return val if isinstance(val, dict) else {}


def _parse_ts_seconds(raw_ts: Any) -> float | None:
    if isinstance(raw_ts, (int, float)):
        val = float(raw_ts)
        return val / 1000.0 if val > 1e11 else val
    if isinstance(raw_ts, str) and raw_ts:
        try:
            return datetime.fromisoformat(raw_ts).timestamp()
        except ValueError:
            return None
    return None


def _normalize_rel_path(raw_path: str | None) -> str | None:
    if not raw_path:
        return None
    cleaned = raw_path.strip().replace("\\", "/")
    for marker in ("/modules/", "/omp/", "/tools/", "/test/", "/pkg/", "/internal/", "/cmd/"):
        idx = cleaned.find(marker)
        if idx >= 0:
            return cleaned[idx + 1 :]
    parts = [p for p in cleaned.split("/") if p and p not in (".", "..")]
    return "/".join(parts[-3:]) if parts else None


def _extract_advisory_rule_names(items: list[str]) -> list[str]:
    names: list[str] = []
    for item in items:
        match = re.search(r":\d+\s+([a-z0-9-]+):", item)
        names.append(match.group(1) if match else "advisory")
    return names


def _parse_coverage_counts(raw_eff: dict[str, Any] | None) -> CoverageCounts | None:
    if not isinstance(raw_eff, dict) or "total_diff_blocks" not in raw_eff:
        return None
    subsumed = raw_eff.get("same_layer_subsumed")
    upward = raw_eff.get("cross_layer_upward_bloat")
    return CoverageCounts(
        total_diff_blocks=_int_field(raw_eff, "total_diff_blocks"),
        covered_diff_blocks=_int_field(raw_eff, "covered_diff_blocks"),
        total_cog2_diff_blocks=_int_field(raw_eff, "total_cog2_diff_blocks"),
        covered_cog2_diff_blocks=_int_field(raw_eff, "covered_cog2_diff_blocks"),
        added_test_lines=_int_field(raw_eff, "added_test_lines"),
        touched_test_covered_blocks=_int_field(raw_eff, "touched_test_covered_diff_blocks"),
        profiled_subtests=_int_field(raw_eff, "profiled_subtests"),
        same_layer_subsumed_count=len(subsumed) if isinstance(subsumed, list) else 0,
        intra_table_subsumed_count=_int_field(raw_eff, "intra_table_subsumed_count"),
        upward_bloat_count=len(upward) if isinstance(upward, list) else 0,
        touched_test_ms=_opt_float(raw_eff, "touched_test_ms") or 0.0,
    )


def _parse_delta(raw_delta: dict[str, Any] | None) -> ScopeDelta:
    d = raw_delta if isinstance(raw_delta, dict) else {}
    return ScopeDelta(
        production_lines=_int_field(d, "production_lines"),
        total_cognitive=_int_field(d, "total_cognitive"),
        total_cyclomatic=_int_field(d, "total_cyclomatic"),
        hotspot_count=_int_field(d, "hotspot_count"),
    )


def _build_scope_metrics(raw: dict[str, Any], gate_map: dict[str, Any], source: str) -> ScopeMetrics:
    hygiene = raw.get("hygiene_findings")
    blocking = raw.get("blocking_rule_findings")
    advisories = raw.get("similarity_advisories")
    adv_list = [str(x) for x in advisories] if isinstance(advisories, list) else []
    cov_pass = bool(gate_map["coverage_pass"]) if "coverage_pass" in gate_map else None
    gates = GateFlags(
        build_pass=bool(gate_map.get("build_pass")),
        vet_pass=bool(gate_map.get("vet_pass")),
        test_pass=bool(gate_map.get("test_pass")),
        coverage_pass=cov_pass,
        astcheck_pass=bool(gate_map.get("astcheck_pass")),
        passed=bool(raw.get("passed")),
    )
    return ScopeMetrics(
        source=source,
        gates=gates,
        coverage_total=_opt_float(raw, "coverage_total"),
        delta=_parse_delta(raw.get("combined_delta")),
        coverage=_parse_coverage_counts(raw.get("coverage_efficiency")),
        hygiene_count=len(hygiene) if isinstance(hygiene, list) else None,
        blocking_rule_count=len(blocking) if isinstance(blocking, list) else None,
        advisory_count=len(adv_list) if isinstance(advisories, list) else None,
        advisory_rules=_extract_advisory_rule_names(adv_list),
    )


def _unmeasured_dirty_tail_scope(committed: ScopeMetrics) -> ScopeMetrics:
    gates = GateFlags(
        build_pass=committed.gates.build_pass,
        vet_pass=committed.gates.vet_pass,
        test_pass=committed.gates.test_pass,
        coverage_pass=committed.gates.coverage_pass,
        astcheck_pass=committed.gates.astcheck_pass,
        passed=False,
    )
    return ScopeMetrics(
        source="committed_with_unmeasured_dirty_tail",
        gates=gates,
        coverage_total=committed.coverage_total,
        delta=committed.delta,
        coverage=committed.coverage,
        hygiene_count=None,
        blocking_rule_count=None,
        advisory_count=None,
        advisory_rules=[],
    )


def _resolve_clean_scopes(
    producer: str,
    det: dict[str, Any],
    commits: int,
) -> tuple[ScopeMetrics | None, ScopeMetrics | None]:
    _ = producer
    if commits < 1:
        return None, None
    scope = _build_scope_metrics(det, _dict_field(det, "gates"), "committed_head")
    return scope, scope


def _resolve_dirty_scopes(
    producer: str,
    det: dict[str, Any],
    partial_raw: dict[str, Any] | None,
    commits: int,
) -> tuple[ScopeMetrics | None, ScopeMetrics | None]:
    gates = _dict_field(det, "gates")
    if producer == "suite-legacy":
        return None, _build_scope_metrics(det, gates, "legacy_dirty_snapshot")
    committed = _build_scope_metrics(det, gates, "committed_head") if commits >= 1 else None
    if isinstance(partial_raw, dict):
        return committed, _build_scope_metrics(partial_raw, partial_raw, "partial_worktree")
    if committed is not None:
        return committed, _unmeasured_dirty_tail_scope(committed)
    return None, None


def _parse_judge_score(raw_judge: dict[str, Any] | None) -> JudgeScore | None:
    if not isinstance(raw_judge, dict) or "total" not in raw_judge:
        return None
    flags = [str(f) for f in (raw_judge.get("defect_flags") or [])]
    raw_tot = _opt_float(raw_judge, "total")
    if raw_tot == 0.0 and any(f in ("judge_error", "not_judged") for f in flags):
        raw_tot = None
    return JudgeScore(
        behavioral_fidelity=_opt_float(raw_judge, "behavioral_fidelity"),
        boundary_ownership=_opt_float(raw_judge, "boundary_ownership"),
        abstraction_restraint=_opt_float(raw_judge, "abstraction_restraint"),
        api_ergonomics=_opt_float(raw_judge, "api_ergonomics"),
        test_quality=_opt_float(raw_judge, "test_quality"),
        minimalism_hygiene=_opt_float(raw_judge, "minimalism_hygiene"),
        total=raw_tot,
        defect_flags=flags,
    )


def _append_unique(items: list[str], candidate: str) -> None:
    if candidate and candidate not in items:
        items.append(candidate)


def _extract_rules_from_text(text: str) -> list[str]:
    found: list[str] = []
    for match in _RULE_BRACKET_RE.findall(text) + _SOURCE_TAG_RE.findall(text):
        _append_unique(found, match)
    if _CYC_COG_RE.search(text):
        _append_unique(found, "complexity-hotspot")
    for needle, rule_id in _TEXT_RULE_HINTS:
        if needle in text:
            _append_unique(found, rule_id)
    return found or ["unspecified-rule"]


def _parse_guard_bullet(bullet: str, session_ref: str) -> HookEvent | None:
    is_fix = bullet.startswith("- FIX ")
    if not (is_fix or bullet.startswith("- NOTE ")):
        return None
    rest = bullet[6:].strip()
    path_token = rest.split(" ", 1)[0].rstrip(":")
    rel_file = _normalize_rel_path(path_token)
    colon_idx = rest.find("): ")
    payload = rest[colon_idx + 3 :] if colon_idx >= 0 else (rest.split(": ", 1)[1] if ": " in rest else rest)
    items = [seg.strip() for seg in payload.split(";") if seg.strip()]
    item_count = max(1, len(items))
    return HookEvent(
        session_ref=session_ref,
        hook="astcheck-guard",
        kind="FIX" if is_fix else "NOTE",
        rel_file=rel_file,
        rules=_extract_rules_from_text(payload),
        item_count=item_count,
        is_truncated=is_fix and item_count >= 6,
        resolution="pending" if is_fix else "unknown",
    )


def extract_message_text(msg: dict[str, Any]) -> str:
    content = msg.get("content")
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "\n".join(str(c.get("text", "")) for c in content if isinstance(c, dict) and c.get("type") == "text")


def _extract_edited_paths_from_call(call: dict[str, Any]) -> list[str]:
    args = call.get("arguments")
    if not isinstance(args, dict):
        return []
    name = str(call.get("name") or "")
    raw_paths: list[str] = []
    if name == "write" and isinstance(args.get("path"), str):
        raw_paths.append(args["path"])
    elif name == "edit" and isinstance(args.get("input"), str):
        raw_paths.extend(_EDIT_OPEN_RE.findall(args["input"]))
    return [norm for p in raw_paths if (norm := _normalize_rel_path(p))]


@dataclass
class _TraceClock:
    t0: float | None = None
    first_edit_t: float | None = None
    last_commit_t: float | None = None
    last_t: float | None = None
    pending_verify_start: float | None = None
    verify_wait_s: float = 0.0


@dataclass
class _TraceCounts:
    edit_count: int = 0
    verify_cmd_count: int = 0
    advisor_blockers: int = 0
    stop_continuations: int = 0


def _record_edited_call_files(
    block: dict[str, Any],
    ts: float | None,
    clock: _TraceClock,
    counts: _TraceCounts,
    call_files: dict[str, list[str]],
) -> None:
    files = _extract_edited_paths_from_call(block)
    if not files:
        return
    counts.edit_count += 1
    if clock.first_edit_t is None:
        clock.first_edit_t = ts
    call_id = str(block.get("id") or "")
    if call_id:
        call_files[call_id] = files


def _inspect_tool_call_block(
    block: dict[str, Any],
    ts: float | None,
    clock: _TraceClock,
    counts: _TraceCounts,
    call_files: dict[str, list[str]],
) -> None:
    _record_edited_call_files(block, ts, clock, counts, call_files)
    args = block.get("arguments")
    if block.get("name") not in ("bash", "eval") or not isinstance(args, dict):
        return
    cmd_str = str(args.get("command") or args.get("code") or "")
    if _VERIFY_CMD_RE.search(cmd_str):
        counts.verify_cmd_count += 1
        clock.pending_verify_start = ts
    if _COMMIT_CMD_RE.search(cmd_str) and ts is not None:
        clock.last_commit_t = ts


def _scan_assistant_calls(
    msg: dict[str, Any],
    ts: float | None,
    clock: _TraceClock,
    counts: _TraceCounts,
    call_files: dict[str, list[str]],
) -> None:
    content = msg.get("content")
    if not isinstance(content, list):
        return
    for block in content:
        if isinstance(block, dict) and block.get("type") == "toolCall":
            _inspect_tool_call_block(block, ts, clock, counts, call_files)


def _collect_hook_events_from_text(text: str, session_ref: str) -> list[HookEvent]:
    events: list[HookEvent] = []
    if "[astcheck-guard]" in text:
        for line in text.splitlines():
            ev = _parse_guard_bullet(line.strip(), session_ref)
            if ev is not None:
                events.append(ev)
    if "[quality-gate] Blocked git commit" in text:
        events.append(
            HookEvent(
                session_ref=session_ref,
                hook="quality-gate",
                kind="BLOCK",
                rel_file=None,
                rules=_extract_rules_from_text(text),
                item_count=max(1, text.count("\n- ")),
                is_truncated=False,
                resolution="commit_blocked",
            )
        )
    if "[tool-loop-guard]" in text:
        events.append(
            HookEvent(
                session_ref=session_ref,
                hook="tool-loop-guard",
                kind="NUDGE",
                rel_file=None,
                rules=["loop-or-drift-nudge"],
                item_count=1,
                is_truncated=False,
                resolution="observed",
            )
        )
    return events


def _note_persisted_in_advisories(ev: HookEvent, final_advisories: list[str]) -> str:
    if not ev.rel_file or not final_advisories:
        return "unknown"
    target_base = Path(ev.rel_file).name
    for adv_line in final_advisories:
        if f"{target_base}:" in adv_line and any(f" {rule}:" in adv_line for rule in ev.rules):
            return "persisted_at_head"
    return "unknown"


def _find_next_file_edit_outcome(
    start_idx: int,
    rel_file: str,
    steps: list[tuple[str, set[str], list[HookEvent]]],
) -> HookEvent | str | None:
    for kind, edited_files, step_events in steps[start_idx + 1 :]:
        if kind != "edit_ok" or rel_file not in edited_files:
            continue
        for cand in step_events:
            if cand.kind == "FIX" and cand.rel_file == rel_file:
                return cand
        return "clean"
    return None


def _classify_next_edit(prev_rules: list[str], outcome: HookEvent | str | None) -> tuple[str, list[str]]:
    if outcome is None:
        return "unrevisited", []
    if isinstance(outcome, str):
        return "resolved_next_edit", []
    overlap = [r for r in prev_rules if r in outcome.rules]
    fresh = [r for r in outcome.rules if r not in prev_rules]
    if overlap:
        return "persisted_next_edit", fresh
    if outcome.is_truncated:
        return "truncated_ambiguous", fresh
    return "resolved_next_edit", fresh


def _resolve_single_event(
    idx: int,
    ev: HookEvent,
    steps: list[tuple[str, set[str], list[HookEvent]]],
    final_advisories: list[str],
    transitions: list[RuleTransition],
) -> HookEvent:
    if ev.kind == "NOTE":
        return HookEvent(**{**asdict(ev), "resolution": _note_persisted_in_advisories(ev, final_advisories)})
    if ev.kind != "FIX" or not ev.rel_file:
        return ev
    outcome = _find_next_file_edit_outcome(idx, ev.rel_file, steps)
    resolution, fresh_rules = _classify_next_edit(ev.rules, outcome)
    if isinstance(outcome, HookEvent):
        for r_from in ev.rules:
            for r_to in fresh_rules:
                transitions.append(RuleTransition(outcome.session_ref, ev.rel_file, r_from, r_to))
    return HookEvent(**{**asdict(ev), "resolution": resolution})


def _resolve_fix_outcomes_and_transitions(
    steps: list[tuple[str, set[str], list[HookEvent]]],
    final_advisories: list[str],
) -> tuple[list[HookEvent], list[RuleTransition]]:
    """Resolve FIX status only on a subsequent non-error edit of the same file with <6 FIX items."""
    flat_events: list[HookEvent] = []
    transitions: list[RuleTransition] = []
    for idx, (_, _, step_events) in enumerate(steps):
        for ev in step_events:
            flat_events.append(_resolve_single_event(idx, ev, steps, final_advisories, transitions))
    return flat_events, transitions


def _compute_phase_timing(clock: _TraceClock, counts: _TraceCounts, wall_s: float) -> PhaseTiming:
    if clock.t0 is None or clock.last_t is None:
        return PhaseTiming(0.0, 0.0, 0.0, wall_s, counts.edit_count, counts.verify_cmd_count)
    total_obs = max(wall_s, max(0.0, clock.last_t - clock.t0))
    pre_edit = max(0.0, (clock.first_edit_t - clock.t0)) if clock.first_edit_t is not None else total_obs
    tail_s = max(0.0, (clock.last_t - clock.last_commit_t)) if clock.last_commit_t is not None else 0.0
    ver_s = min(max(0.0, total_obs - pre_edit), clock.verify_wait_s)
    edit_s = max(0.0, total_obs - pre_edit - ver_s - tail_s)
    return PhaseTiming(
        pre_first_edit_s=round(pre_edit, 2),
        edit_loop_s=round(edit_s, 2),
        verification_wait_s=round(ver_s, 2),
        post_commit_or_stop_tail_s=round(tail_s, 2),
        edit_count=counts.edit_count,
        verify_cmd_count=counts.verify_cmd_count,
    )


def _handle_custom_message(obj: dict[str, Any], counts: _TraceCounts) -> None:
    ctype = str(obj.get("customType") or "")
    content = str(obj.get("content") or "")
    if ctype == "advisor" and 'severity="blocker"' in content:
        counts.advisor_blockers += 1
    elif ctype == "session-stop-continuation":
        counts.stop_continuations += 1


def _handle_tool_or_dev_message(
    role: str,
    msg: dict[str, Any],
    ref: str,
    ts: float | None,
    ctx: tuple[_TraceClock, dict[str, list[str]], list[tuple[str, set[str], list[HookEvent]]]],
) -> None:
    clock, call_files, steps = ctx
    evs = _collect_hook_events_from_text(extract_message_text(msg), ref)
    if role == "toolResult":
        if clock.pending_verify_start is not None and ts is not None:
            clock.verify_wait_s += max(0.0, ts - clock.pending_verify_start)
            clock.pending_verify_start = None
        cid = str(msg.get("toolCallId") or "")
        edited = set(call_files.get(cid, [])) if not msg.get("isError") else set()
        steps.append(("edit_ok" if edited else "other", edited, evs))
    elif steps and steps[-1][0] == "edit_ok":
        steps[-1][2].extend(evs)
    elif evs:
        steps.append(("dev", set(), evs))


def _dispatch_session_object(
    obj: dict[str, Any],
    ref: str,
    clock: _TraceClock,
    counts: _TraceCounts,
    ctx: tuple[dict[str, list[str]], list[tuple[str, set[str], list[HookEvent]]]],
) -> None:
    ts = _parse_ts_seconds(obj.get("timestamp"))
    if ts is not None:
        if clock.t0 is None:
            clock.t0 = ts
        clock.last_t = ts
    if obj.get("type") == "custom_message":
        _handle_custom_message(obj, counts)
        return
    msg = obj.get("message")
    if not isinstance(msg, dict):
        return
    role = str(msg.get("role") or "")
    call_files, steps = ctx
    if role == "assistant":
        _scan_assistant_calls(msg, ts, clock, counts, call_files)
    elif role in ("toolResult", "developer"):
        _handle_tool_or_dev_message(role, msg, ref, ts, (clock, call_files, steps))


def iter_jsonl_dicts(path: Path) -> list[tuple[int, dict[str, Any]]]:
    """Read valid JSON object lines with 1-based line numbers from a JSONL file."""
    rows: list[tuple[int, dict[str, Any]]] = []
    for line_no, raw in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), start=1):
        if not raw.strip():
            continue
        try:
            obj = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            rows.append((line_no, obj))
    return rows


def parse_session_trace(sessions_dir: Path, wall_s: float, final_advisories: list[str]) -> SessionTrace | None:
    if not sessions_dir.is_dir():
        return None
    primary_files = [
        p for p in sorted(sessions_dir.glob("*.jsonl")) if "__advisor" not in p.name and p.name != "changes.jsonl"
    ]
    if not primary_files:
        return None
    jf = primary_files[0]
    clock = _TraceClock()
    counts = _TraceCounts()
    call_files: dict[str, list[str]] = {}
    steps: list[tuple[str, set[str], list[HookEvent]]] = []
    for line_no, obj in iter_jsonl_dicts(jf):
        _dispatch_session_object(obj, f"{jf.name}:{line_no}", clock, counts, (call_files, steps))
    events, transitions = _resolve_fix_outcomes_and_transitions(steps, final_advisories)
    phases = _compute_phase_timing(clock, counts, wall_s)
    return SessionTrace(phases, events, transitions, counts.advisor_blockers, counts.stop_continuations)


def _scope_has_diff_work(scope: ScopeMetrics | None) -> bool:
    if scope is None:
        return False
    if scope.delta.production_lines != 0 or scope.delta.total_cognitive != 0:
        return True
    return scope.coverage is not None and scope.coverage.total_diff_blocks > 0


def _classify_uncommitted_stop(
    clean_tree: bool,
    exit_code: int,
    wall_s: float,
    worktree: ScopeMetrics | None,
) -> str:
    if not _scope_has_diff_work(worktree) and clean_tree:
        return "empty_no_edit"
    if exit_code == 0 and wall_s < DEFAULT_MAX_TIME_S - 30.0:
        return "premature_dirty_yield"
    if worktree is not None and worktree.gates.test_pass and worktree.gates.build_pass:
        return "timeout_passing_worktree"
    return "timeout_broken_or_untested"


def classify_stop_mode(
    complete: bool,
    commits: int,
    clean_tree: bool,
    exit_code: int,
    wall_s: float,
    scopes: tuple[ScopeMetrics | None, ScopeMetrics | None],
) -> str:
    committed, worktree = scopes
    if complete:
        return "clean_commit"
    if commits == 0:
        return _classify_uncommitted_stop(clean_tree, exit_code, wall_s, worktree)
    if not clean_tree:
        return "dirty_after_partial_commit"
    return "timeout_after_clean_commit" if (committed is not None and committed.gates.passed) else "committed_gate_fail"


def _mean_or_none(vals: list[float]) -> float | None:
    return round(sum(vals) / len(vals), 2) if vals else None


def _numeric_pair_mean(d1: dict[str, Any], k1: str, d2: dict[str, Any], k2: str) -> float | None:
    vals = [v for v in (_opt_float(d1, k1), _opt_float(d2, k2)) if v is not None]
    return _mean_or_none(vals)


def _score_pair_from_ab_item(item: dict[str, Any]) -> tuple[float | None, float | None, list[str]]:
    if "pass1_cand_first" in item:
        p1 = _dict_field(item, "pass1_cand_first")
        p2 = _dict_field(item, "pass2_opus_first")
        c_mean = _numeric_pair_mean(p1, "cand_score", p2, "cand_score")
        o_mean = _numeric_pair_mean(p1, "opus_score", p2, "opus_score")
        raw_reasons = list(p1.get("reasons") or []) + list(p2.get("reasons") or [])
        return c_mean, o_mean, list(dict.fromkeys(str(r) for r in raw_reasons))
    p1 = _dict_field(item, "pass1_mid_as_A")
    p2 = _dict_field(item, "pass2_frontier_as_A")
    c_mean = _numeric_pair_mean(p1, "a_score", p2, "b_score")
    o_mean = _numeric_pair_mean(p1, "b_score", p2, "a_score")
    return c_mean, o_mean, [str(g) for g in (item.get("mid_gaps") or [])]


def _parse_ab_item(item: dict[str, Any]) -> tuple[str, AbPairResult] | None:
    cand_run = item.get("cand_run")
    if not cand_run:
        return None
    c_mean, o_mean, reasons = _score_pair_from_ab_item(item)
    margin = round(c_mean - o_mean, 2) if c_mean is not None and o_mean is not None else None
    winner = str(item.get("winner") or item.get("verdict") or "UNKNOWN")
    opus_run = str(item["opus_run"]) if item.get("opus_run") else None
    return str(cand_run), AbPairResult(opus_run, winner, c_mean, o_mean, margin, reasons)


def _read_ab_items(ab_file: Path) -> list[dict[str, Any]]:
    try:
        raw = json.loads(ab_file.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return []
    items = raw if isinstance(raw, list) else (raw.get("comparisons") if isinstance(raw, dict) else None)
    return [x for x in items if isinstance(x, dict)] if isinstance(items, list) else []


def _load_ab_index(root: Path) -> dict[str, AbPairResult]:
    ab_by_run_key: dict[str, AbPairResult] = {}
    for ab_file in sorted(root.rglob("ab*.json")):
        for item in _read_ab_items(ab_file):
            parsed = _parse_ab_item(item)
            if parsed is not None:
                ab_by_run_key[parsed[0]] = parsed[1]
    return ab_by_run_key


def _new_onnx_entry(raw_key: str, row: dict[str, Any], cand: str) -> dict[str, Any]:
    raw_probs = row.get("probabilities")
    probs: dict[str, Any] = raw_probs if isinstance(raw_probs, dict) else {}
    uncached_lat = _opt_float(row, "latencyMs") if not row.get("cached") else None
    loc = f"{row.get('file') or ''}:{_int_field(row, 'line')}"
    return {
        "key": raw_key,
        "rule": str(row.get("rule") or "unknown"),
        "location": loc,
        "original_severity": str(row.get("originalSeverity") or "error"),
        "same_domain_logic": _opt_float(probs, "sameDomainLogic"),
        "merge_needs_mode_flag": _opt_float(probs, "mergeNeedsModeFlag"),
        "crosses_layer_boundary": _opt_float(probs, "crossesLayerBoundary"),
        "would_action": str(row.get("wouldAction") or "keep"),
        "uncached_latency_ms": uncached_lat,
        "eval_occurrences": 1,
        "cache_hits": 1 if row.get("cached") else 0,
        "candidates_seen": [cand],
    }


def _merge_onnx_row(by_key: dict[str, dict[str, Any]], row: dict[str, Any], cand: str) -> None:
    fallback_seed = json.dumps(row, sort_keys=True).encode("utf-8")
    raw_key = str(row.get("key") or hashlib.sha256(fallback_seed).hexdigest())
    entry = by_key.get(raw_key)
    if entry is None:
        by_key[raw_key] = _new_onnx_entry(raw_key, row, cand)
        return
    entry["eval_occurrences"] += 1
    if row.get("cached"):
        entry["cache_hits"] += 1
    elif entry["uncached_latency_ms"] is None:
        entry["uncached_latency_ms"] = _opt_float(row, "latencyMs")
    if cand not in entry["candidates_seen"]:
        entry["candidates_seen"].append(cand)


def _load_onnx_decisions(paths: list[Path]) -> tuple[list[OnnxUniqueDecision], int]:
    by_key: dict[str, dict[str, Any]] = {}
    total_rows = 0
    for root in paths:
        shadow_files = [root] if root.is_file() else sorted(root.rglob("adjudicator-shadow.jsonl"))
        for sf in shadow_files:
            cand = sf.parent.name
            for _, row in iter_jsonl_dicts(sf):
                _merge_onnx_row(by_key, row, cand)
                total_rows += 1
    decisions = [OnnxUniqueDecision(**val) for val in by_key.values()]
    decisions.sort(key=lambda d: (d.rule, d.location, d.key))
    return decisions, total_rows


def _path_defaults(rf: Path) -> tuple[str, str, str, int]:
    segs = list(rf.parts)
    if len(segs) >= 5 and segs[-2].startswith("r") and segs[-2][1:].isdigit():
        return segs[-5], segs[-4], segs[-3], int(segs[-2][1:])
    cand = segs[-3] if len(segs) >= 3 else "default"
    task = segs[-2] if len(segs) >= 2 else "unknown"
    return cand, cand, task, 1


def _infer_producer(rf: Path, raw: dict[str, Any]) -> str:
    if raw.get("schema_version") == "bench_run.v1":
        return str(raw.get("producer") or "gobench-suite-v1")
    segs = list(rf.parts)
    if "arm" in raw or (len(segs) >= 5 and segs[-2].startswith("r")):
        return "runner-v5"
    return "suite-legacy"


def _str_or_default(mapping: dict[str, Any], key: str, default: str) -> str:
    val = mapping.get(key)
    return str(val) if val else default


def _infer_identity(rf: Path, raw: dict[str, Any], det: dict[str, Any], holdouts: frozenset[str]) -> RunIdentity:
    c_def, a_def, t_def, r_def = _path_defaults(rf)
    cand = _str_or_default(raw, "candidate", c_def)
    arm = _str_or_default(raw, "arm", a_def)
    task_id = _str_or_default(raw, "task_id", t_def)
    task_name = _str_or_default(raw, "task_name", _str_or_default(det, "task", task_id))
    repeat = _int_field(raw, "repeat") or r_def
    run_key = _str_or_default(raw, "run_key", f"{cand}__{arm}__{task_id}__r{repeat}")
    return RunIdentity(
        run_key=run_key,
        producer=_infer_producer(rf, raw),
        source_path=str(rf),
        candidate=cand,
        arm=arm,
        model=_str_or_default(raw, "model", "unknown"),
        thinking=_str_or_default(raw, "thinking", "unknown"),
        advisor=str(raw["advisor"]) if raw.get("advisor") else None,
        task_id=task_id,
        task_name=task_name,
        mode=_str_or_default(det, "mode", "feature"),
        repeat=repeat,
        is_holdout={task_id, task_name} & holdouts != set(),
    )


def _build_run_execution(
    raw: dict[str, Any],
    det: dict[str, Any],
    scopes: tuple[ScopeMetrics | None, ScopeMetrics | None],
    trace: SessionTrace | None,
) -> RunExecution:
    commits = _int_field(det, "commits")
    clean_tree = bool(det.get("clean_tree", True))
    exit_code = _int_field(det, "exit_code")
    complete = bool(det.get("complete"))
    wall_s = _opt_float(raw, "wall_s") or 0.0
    reverted = trace is not None and trace.phases.edit_count > 0 and scopes == (None, None) and clean_tree
    stop_mode = "reverted_or_clean_exit" if reverted else classify_stop_mode(complete, commits, clean_tree, exit_code, wall_s, scopes)
    return RunExecution(
        wall_s=wall_s,
        max_time_s=DEFAULT_MAX_TIME_S,
        workers=int(raw["workers"]) if isinstance(raw.get("workers"), int) else None,
        loadavg_1m=_opt_float(raw, "loadavg_1m"),
        commits=commits,
        clean_tree=clean_tree,
        exit_code=exit_code,
        complete=complete,
        invalid=bool(det.get("invalid", False)),
        stop_mode=stop_mode,
        base_coverage_total=_opt_float(det, "base_coverage_total"),
        telemetry=_dict_field(raw, "telemetry"),
    )


def _load_one_run(
    rf: Path,
    ab_index: dict[str, AbPairResult],
    holdouts: frozenset[str],
) -> RunRecord | None:
    try:
        raw = json.loads(rf.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None
    if not isinstance(raw, dict) or not isinstance(raw.get("det"), dict):
        return None
    det = raw["det"]
    ident = _infer_identity(rf, raw, det, holdouts)
    commits = _int_field(det, "commits")
    clean_tree = bool(det.get("clean_tree", True))
    scopes = (
        _resolve_clean_scopes(ident.producer, det, commits)
        if clean_tree and not isinstance(raw.get("partial_worktree"), dict)
        else _resolve_dirty_scopes(ident.producer, det, raw.get("partial_worktree"), commits)
    )
    final_adv = [str(x) for x in (det.get("similarity_advisories") or [])]
    wall_s = _opt_float(raw, "wall_s") or 0.0
    trace = None if ident.is_holdout else parse_session_trace(rf.parent / "sessions", wall_s, final_adv)
    exec_info = _build_run_execution(raw, det, scopes, trace)
    return RunRecord(
        identity=ident,
        execution=exec_info,
        committed_scope=scopes[0],
        worktree_scope=scopes[1],
        judge=_parse_judge_score(raw.get("judge")),
        ab_result=ab_index.get(ident.run_key),
        session_trace=trace,
    )


def _collect_dedup_runs(
    result_files: list[Path],
    ab_index: dict[str, AbPairResult],
    holdouts: frozenset[str],
) -> list[RunRecord]:
    seen_paths: set[Path] = set()
    by_key: dict[str, tuple[RunRecord, bool]] = {}
    for rf in result_files:
        if rf in seen_paths:
            continue
        seen_paths.add(rf)
        rec = _load_one_run(rf, ab_index, holdouts)
        if rec is None:
            continue
        dir_matches = _path_defaults(rf)[0] == rec.identity.candidate
        prev = by_key.get(rec.identity.run_key)
        if prev is None or (dir_matches and not prev[1]):
            by_key[rec.identity.run_key] = (rec, dir_matches)
    return [entry[0] for entry in by_key.values()]


def load_dataset(
    paths: list[Path],
    holdout_tasks: set[str] | frozenset[str] | None = None,
) -> BenchDataset:
    """Ingest v5 and suite.py benchmark trees into a normalized BenchDataset."""
    holdouts = frozenset(DEFAULT_HOLDOUT_TASKS if holdout_tasks is None else holdout_tasks)
    ab_index: dict[str, AbPairResult] = {}
    result_files: list[Path] = []
    for raw_p in paths:
        root = Path(raw_p).resolve()
        if root.is_file() and root.name == "result.json":
            result_files.append(root)
            ab_index.update(_load_ab_index(root.parent))
        elif root.is_dir():
            ab_index.update(_load_ab_index(root))
            result_files.extend(sorted(root.rglob("result.json")))

    runs = _collect_dedup_runs(result_files, ab_index, holdouts)
    runs.sort(key=lambda r: (r.identity.candidate, r.identity.arm, r.identity.task_id, r.identity.repeat))
    onnx_unique, onnx_total = _load_onnx_decisions([Path(p).resolve() for p in paths])
    return BenchDataset(
        schema_version=BENCH_DATASET_SCHEMA,
        holdout_tasks=sorted(holdouts),
        runs=runs,
        onnx_unique_decisions=onnx_unique,
        onnx_total_rows=onnx_total,
    )
