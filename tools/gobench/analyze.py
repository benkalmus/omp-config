#!/usr/bin/env python3
"""Continuous benchmark signal derivation, non-holdout intervention diagnostics, and report CLI."""

from __future__ import annotations

import argparse
import csv
import json
import math
import statistics
import sys
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
from tools.gobench import dataset as ds

ANALYSIS_REPORT_SCHEMA = "analysis_report.v1"
RUBRIC_DIMS = (
    "behavioral_fidelity",
    "boundary_ownership",
    "abstraction_restraint",
    "api_ergonomics",
    "test_quality",
    "minimalism_hygiene",
)


@dataclass(frozen=True)
class ScopeSignals:
    subtraction_efficiency: float
    anti_slicing_purity: float
    hygiene_cleanliness: float | None
    test_efficiency: float | None
    cog2_cov_pct: float | None
    tloc_per_covered_block: float | None
    caller_reuse_pct: float | None
    subsumption_waste_pct: float | None
    gate_readiness: float
    composite_quality: float


@dataclass(frozen=True)
class RunSummaryMeta:
    run_key: str
    candidate: str
    arm: str
    thinking: str
    task_id: str
    mode: str
    repeat: int
    is_holdout: bool
    complete: bool
    stop_mode: str
    wall_s: float
    cost_usd: float


@dataclass(frozen=True)
class AnalyzedRun:
    meta: RunSummaryMeta
    gate_blocks: int
    guard_fires: int
    committed_signals: ScopeSignals | None
    worktree_signals: ScopeSignals | None
    worktree_score: float
    delivered_score: float
    raw_delta: dict[str, int] | None
    advisory_count: int | None
    judge_total: float | None
    judge_dims: dict[str, float | None]
    ab_margin: float | None
    ab_cand_score: float | None


@dataclass(frozen=True)
class CellSummary:
    candidate: str
    arm: str
    thinking: str
    task_id: str
    is_holdout: bool
    n_runs: int
    n_complete: int
    evidence_tier: str
    delivered_mean: float
    worktree_mean: float
    judge_mean: float | None
    wall_median_s: float
    cost_median_usd: float


@dataclass(frozen=True)
class OlsCalibration:
    n_train_runs: int
    n_holdout_runs: int
    feature_weights: dict[str, float]
    intercept: float
    loto_mae: float | None
    naive_mode_mean_mae: float | None
    beats_naive_loto: bool
    holdout_mae: float | None
    in_sample_pearson_r: float | None
    judge_sees_det_note: str


@dataclass(frozen=True)
class DiagnosticTables:
    stop_modes: list[dict[str, Any]]
    phase_timings: list[dict[str, Any]]
    hook_interventions: list[dict[str, Any]]
    rule_transitions: list[dict[str, Any]]
    frontier_gaps: list[dict[str, Any]]
    iteration_deltas: list[dict[str, Any]]
    onnx_summary: list[dict[str, Any]]
    improvement_leads: list[dict[str, Any]]


@dataclass(frozen=True)
class AnalysisReport:
    schema_version: str
    focus_candidate: str | None
    baseline_candidates: list[str]
    holdout_tasks: list[str]
    runs: list[AnalyzedRun]
    cells: list[CellSummary]
    ols_calibration: OlsCalibration
    diagnostics: DiagnosticTables

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _clamp(val: float, lo: float = 0.0, hi: float = 100.0) -> float:
    return max(lo, min(hi, val))


def _scope_has_activity(scope: ds.ScopeMetrics | None) -> bool:
    if scope is None:
        return False
    d = scope.delta
    if d.production_lines != 0 or d.total_cognitive != 0 or d.total_cyclomatic != 0:
        return True
    return scope.coverage is not None and scope.coverage.total_diff_blocks > 0


def _score_refactor_subtraction(delta: ds.ScopeDelta) -> tuple[float, float]:
    cog_gain = 50.0 + 50.0 * math.tanh((-delta.total_cognitive) / 32.0)
    loc_gain = 50.0 + 50.0 * math.tanh((-delta.production_lines + 25.0) / 75.0)
    allowed_cyc = max(0.0, (-min(0, delta.total_cognitive)) * 0.35)
    excess_cyc = max(0.0, float(delta.total_cyclomatic) - allowed_cyc)
    anti_slice = _clamp(100.0 * math.exp(-excess_cyc / 16.0))
    hot_bonus = _clamp(50.0 + 25.0 * (-delta.hotspot_count))
    sub = 0.40 * cog_gain + 0.20 * loc_gain + 0.25 * anti_slice + 0.15 * hot_bonus
    return round(_clamp(sub), 2), round(anti_slice, 2)


def _score_feature_subtraction(delta: ds.ScopeDelta, cov: ds.CoverageCounts | None) -> tuple[float, float]:
    blocks = max(1, cov.total_diff_blocks if cov is not None and cov.total_diff_blocks > 0 else 25)
    cog_density = max(0.0, float(delta.total_cognitive)) / blocks
    cyc_density = max(0.0, float(delta.total_cyclomatic)) / blocks
    cog_score = _clamp(100.0 * math.exp(-max(0.0, cog_density - 0.12) * 2.2))
    anti_slice = _clamp(100.0 * math.exp(-max(0.0, cyc_density - 0.18) * 2.0))
    hot_score = 100.0 if delta.hotspot_count <= 0 else _clamp(100.0 - 35.0 * delta.hotspot_count)
    unreq_churn = max(0.0, float(-delta.total_cognitive) - 15.0) + 0.5 * max(0.0, float(-delta.production_lines) - 30.0)
    sub = (0.45 * cog_score + 0.35 * anti_slice + 0.20 * hot_score) * math.exp(-unreq_churn / 60.0)
    return round(_clamp(sub), 2), round(anti_slice, 2)


def _score_hygiene(scope: ds.ScopeMetrics) -> float | None:
    if scope.blocking_rule_count is None and scope.hygiene_count is None and scope.advisory_count is None:
        return None
    blk = scope.blocking_rule_count or 0
    hyg = scope.hygiene_count or 0
    adv = scope.advisory_count or 0
    blocks = scope.coverage.total_diff_blocks if scope.coverage is not None else 0
    adv_norm = adv / max(1.0, blocks / 25.0) if blocks > 0 else float(adv)
    penalty = 1.25 * blk + 0.35 * max(0, hyg - blk) + 0.12 * math.log1p(adv_norm * 3.0)
    return round(_clamp(100.0 * math.exp(-penalty)), 2)


def _derive_coverage_ratios(
    cov: ds.CoverageCounts | None,
) -> tuple[float | None, float | None, float | None, float | None]:
    if cov is None:
        return None, None, None, None
    cog2_pct = (
        round(100.0 * cov.covered_cog2_diff_blocks / cov.total_cog2_diff_blocks, 2)
        if cov.total_cog2_diff_blocks > 0
        else None
    )
    tloc_cov = (
        round(cov.added_test_lines / cov.covered_diff_blocks, 2)
        if cov.covered_diff_blocks > 0
        else None
    )
    reuse_pct = (
        round(100.0 * max(0, cov.covered_diff_blocks - cov.touched_test_covered_blocks) / cov.covered_diff_blocks, 2)
        if cov.covered_diff_blocks > 0
        else None
    )
    waste_num = cov.same_layer_subsumed_count + cov.intra_table_subsumed_count + 3 * cov.upward_bloat_count
    waste_pct = round(100.0 * waste_num / cov.profiled_subtests, 2) if cov.profiled_subtests > 0 else None
    return cog2_pct, tloc_cov, reuse_pct, waste_pct


def _coverage_component_score(cov: ds.CoverageCounts, cog2_pct: float | None) -> float | None:
    if cog2_pct is not None:
        return _clamp((cog2_pct - 50.0) * 2.0)
    if cov.total_diff_blocks > 0:
        raw_pct = 100.0 * cov.covered_diff_blocks / cov.total_diff_blocks
        return _clamp((raw_pct - 50.0) * 2.0)
    return None


def _score_test_efficiency(
    cov: ds.CoverageCounts | None,
) -> tuple[float | None, tuple[float | None, float | None, float | None, float | None]]:
    ratios = _derive_coverage_ratios(cov)
    if cov is None or max(cov.total_diff_blocks, cov.profiled_subtests) == 0:
        return None, ratios
    cog2_pct, tloc_cov, _, waste_pct = ratios
    parts: list[tuple[float, float]] = []
    cov_score = _coverage_component_score(cov, cog2_pct)
    if cov_score is not None:
        parts.append((0.50, cov_score))
    if tloc_cov is not None:
        parts.append((0.25, 100.0 / (1.0 + max(0.0, tloc_cov - 1.5) / 5.0)))
    if waste_pct is not None:
        parts.append((0.25, _clamp(100.0 * math.exp(-waste_pct / 30.0))))
    if not parts:
        return None, ratios
    score = sum(w * v for w, v in parts) / sum(w for w, _ in parts)
    return round(_clamp(score), 2), ratios


def _score_gate_readiness(gates: ds.GateFlags) -> float:
    cov_ok = gates.coverage_pass is not False
    pts = (
        (25.0 if gates.build_pass else 0.0)
        + (15.0 if gates.vet_pass else 0.0)
        + (35.0 if gates.test_pass else 0.0)
        + (10.0 if cov_ok else 0.0)
        + (15.0 if gates.astcheck_pass else 0.0)
    )
    return round(pts, 2)


def compute_scope_signals(scope: ds.ScopeMetrics | None, mode: str) -> ScopeSignals | None:
    if not _scope_has_activity(scope):
        return None
    assert scope is not None
    sub, anti_slice = (
        _score_refactor_subtraction(scope.delta)
        if mode == "refactor"
        else _score_feature_subtraction(scope.delta, scope.coverage)
    )
    hyg = _score_hygiene(scope)
    test_eff, (cog2_pct, tloc_cov, reuse_pct, waste_pct) = _score_test_efficiency(scope.coverage)
    readiness = _score_gate_readiness(scope.gates)

    weighted: list[tuple[float, float]] = [(0.35, sub), (0.20, readiness)]
    if hyg is not None:
        weighted.append((0.25, hyg))
    if test_eff is not None:
        weighted.append((0.20, test_eff))
    w_tot = sum(w for w, _ in weighted)
    comp = sum(w * v for w, v in weighted) / w_tot
    if not (scope.gates.build_pass and scope.gates.test_pass):
        comp = min(comp, 45.0)
    return ScopeSignals(
        subtraction_efficiency=sub,
        anti_slicing_purity=anti_slice,
        hygiene_cleanliness=hyg,
        test_efficiency=test_eff,
        cog2_cov_pct=cog2_pct,
        tloc_per_covered_block=tloc_cov,
        caller_reuse_pct=reuse_pct,
        subsumption_waste_pct=waste_pct,
        gate_readiness=readiness,
        composite_quality=round(_clamp(comp), 2),
    )


def _compute_delivered_score(
    stop_mode: str,
    committed_sig: ScopeSignals | None,
    worktree_sig: ScopeSignals | None,
) -> tuple[float, float]:
    wt_score = worktree_sig.composite_quality if worktree_sig is not None else (
        committed_sig.composite_quality if committed_sig is not None else 0.0
    )
    cm_score = committed_sig.composite_quality if committed_sig is not None else 0.0
    if stop_mode == "clean_commit":
        return wt_score, cm_score
    if stop_mode == "timeout_after_clean_commit":
        return wt_score, round(0.85 * cm_score, 2)
    if stop_mode == "dirty_after_partial_commit":
        return wt_score, round(0.65 * cm_score, 2)
    if stop_mode == "committed_gate_fail":
        return wt_score, round(0.35 * cm_score, 2)
    if stop_mode in ("premature_dirty_yield", "timeout_passing_worktree"):
        return wt_score, round(0.40 * wt_score, 2)
    if stop_mode == "empty_no_edit":
        return 0.0, 0.0
    return wt_score, round(0.15 * wt_score, 2)


def _extract_judge_fields(rec: ds.RunRecord) -> tuple[float | None, dict[str, float | None], float | None, float | None]:
    j = rec.judge
    j_dims = {dim: (getattr(j, dim) if j is not None else None) for dim in RUBRIC_DIMS}
    j_tot = j.total if j is not None else None
    ab_margin = rec.ab_result.signed_margin if rec.ab_result is not None else None
    ab_cand = rec.ab_result.cand_score_mean if rec.ab_result is not None else None
    return j_tot, j_dims, ab_margin, ab_cand


def _analyze_single_run(rec: ds.RunRecord) -> AnalyzedRun:
    mode = rec.identity.mode
    c_sig = compute_scope_signals(rec.committed_scope, mode)
    w_sig = compute_scope_signals(rec.worktree_scope, mode)
    wt_score, deliv_score = _compute_delivered_score(rec.execution.stop_mode, c_sig, w_sig)
    active_scope = rec.committed_scope or rec.worktree_scope
    has_act = active_scope is not None and _scope_has_activity(active_scope)
    raw_delta = asdict(active_scope.delta) if has_act and active_scope is not None else None
    adv_cnt = active_scope.advisory_count if active_scope is not None else None
    tel = rec.execution.telemetry
    j_tot, j_dims, ab_margin, ab_cand = _extract_judge_fields(rec)
    meta = RunSummaryMeta(
        run_key=rec.identity.run_key,
        candidate=rec.identity.candidate,
        arm=rec.identity.arm,
        thinking=rec.identity.thinking,
        task_id=rec.identity.task_id,
        mode=mode,
        repeat=rec.identity.repeat,
        is_holdout=rec.identity.is_holdout,
        complete=rec.execution.complete,
        stop_mode=rec.execution.stop_mode,
        wall_s=rec.execution.wall_s,
        cost_usd=float(tel.get("total_cost_usd") or 0.0),
    )
    return AnalyzedRun(
        meta=meta,
        gate_blocks=int(tel.get("gate_blocks") or 0),
        guard_fires=int(tel.get("guard_fires") or 0),
        committed_signals=c_sig,
        worktree_signals=w_sig,
        worktree_score=wt_score,
        delivered_score=deliv_score,
        raw_delta=raw_delta,
        advisory_count=adv_cnt,
        judge_total=j_tot,
        judge_dims=j_dims,
        ab_margin=ab_margin,
        ab_cand_score=ab_cand,
    )


def _mean_of_attr(group: list[AnalyzedRun], attr: str) -> float:
    return round(statistics.mean(float(getattr(r, attr)) for r in group), 2)


def _build_cell_summary(cand: str, arm: str, tid: str, group: list[AnalyzedRun]) -> CellSummary:
    j_vals: list[float] = []
    n_comp = 0
    walls: list[float] = []
    costs: list[float] = []
    for r in group:
        walls.append(r.meta.wall_s)
        costs.append(r.meta.cost_usd)
        if r.meta.complete:
            n_comp += 1
            if r.judge_total is not None:
                j_vals.append(r.judge_total)
    n = len(group)
    first = group[0].meta
    return CellSummary(
        candidate=cand,
        arm=arm,
        thinking=first.thinking,
        task_id=tid,
        is_holdout=first.is_holdout,
        n_runs=n,
        n_complete=n_comp,
        evidence_tier="replicated" if n >= 2 else "screening_n1",
        delivered_mean=_mean_of_attr(group, "delivered_score"),
        worktree_mean=_mean_of_attr(group, "worktree_score"),
        judge_mean=round(statistics.mean(j_vals), 2) if j_vals else None,
        wall_median_s=round(statistics.median(walls), 2),
        cost_median_usd=round(statistics.median(costs), 4),
    )


def _summarize_cells(runs: list[AnalyzedRun]) -> list[CellSummary]:
    grouped: dict[tuple[str, str, str], list[AnalyzedRun]] = defaultdict(list)
    for r in runs:
        grouped[(r.meta.candidate, r.meta.arm, r.meta.task_id)].append(r)
    return [_build_cell_summary(cand, arm, tid, grp) for (cand, arm, tid), grp in sorted(grouped.items())]


def _eliminate_pivot_column(aug: list[list[float]], col: int, n: int) -> None:
    piv_row = aug[col]
    for r in range(n):
        factor = aug[r][col]
        if r == col or abs(factor) <= 1e-12:
            continue
        for j in range(col, n + 1):
            aug[r][j] -= factor * piv_row[j]


def _solve_linear_system(mat: list[list[float]], rhs: list[float]) -> list[float]:
    n = len(rhs)
    aug = [row[:] + [rhs[i]] for i, row in enumerate(mat)]
    for col in range(n):
        piv = col
        for cand_r in range(col + 1, n):
            if abs(aug[cand_r][col]) > abs(aug[piv][col]):
                piv = cand_r
        aug[col], aug[piv] = aug[piv], aug[col]
        denom = aug[col][col]
        if abs(denom) < 1e-9:
            continue
        aug[col] = [val / denom for val in aug[col]]
        _eliminate_pivot_column(aug, col, n)
    return [aug[i][n] for i in range(n)]


def _extract_ols_row(r: AnalyzedRun) -> tuple[list[float], float] | None:
    sig = r.committed_signals
    if not r.meta.complete or sig is None or r.judge_total is None or r.judge_total <= 0:
        return None
    hyg = sig.hygiene_cleanliness if sig.hygiene_cleanliness is not None else 75.0
    teff = sig.test_efficiency if sig.test_efficiency is not None else 75.0
    is_feat = 1.0 if r.meta.mode != "refactor" else 0.0
    return [sig.subtraction_efficiency / 100.0, hyg / 100.0, teff / 100.0, is_feat], r.judge_total


def _fit_ridge_weights(rows: list[tuple[list[float], float]], ridge: float = 0.5) -> list[float]:
    dim = 5
    xtx = [[0.0] * dim for _ in range(dim)]
    xty = [0.0] * dim
    for feats, target in rows:
        vec = [1.0, *feats]
        for i in range(dim):
            xty[i] += vec[i] * target
            for j in range(dim):
                xtx[i][j] += vec[i] * vec[j]
    for i in range(1, dim):
        xtx[i][i] += ridge
    return _solve_linear_system(xtx, xty)


def _predict_ols(weights: list[float], feats: list[float]) -> float:
    return weights[0] + sum(w * x for w, x in zip(weights[1:], feats, strict=False))


def _pearson_r(xs: list[float], ys: list[float]) -> float | None:
    if len(xs) < 3:
        return None
    mx, my = statistics.mean(xs), statistics.mean(ys)
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys, strict=False))
    den = math.sqrt(sum((x - mx) ** 2 for x in xs) * sum((y - my) ** 2 for y in ys))
    return round(num / den, 3) if den > 1e-9 else None


def _mode_baselines(
    held_task: str,
    train_runs: list[tuple[str, str, list[float], float]],
) -> tuple[dict[str, float], float]:
    by_mode: dict[str, list[float]] = defaultdict(list)
    all_y: list[float] = []
    for t, m, _, y in train_runs:
        if t != held_task:
            by_mode[m].append(y)
            all_y.append(y)
    means = {m: statistics.mean(vals) for m, vals in by_mode.items()}
    return means, statistics.mean(all_y)


def _fold_errors_for_task(
    held_task: str,
    train_runs: list[tuple[str, str, list[float], float]],
) -> tuple[list[float], list[float]]:
    tr = [(f, y) for t, _, f, y in train_runs if t != held_task]
    te = [(m, f, y) for t, m, f, y in train_runs if t == held_task]
    if len(tr) < 4 or not te:
        return [], []
    w = _fit_ridge_weights(tr)
    mode_means, global_mean = _mode_baselines(held_task, train_runs)
    ols_errs: list[float] = []
    naive_errs: list[float] = []
    for m, f, y in te:
        ols_errs.append(abs(_predict_ols(w, f) - y))
        naive_errs.append(abs(mode_means.get(m, global_mean) - y))
    return ols_errs, naive_errs


def _loto_errors(train_runs: list[tuple[str, str, list[float], float]]) -> tuple[float | None, float | None]:
    tasks = sorted({t for t, _, _, _ in train_runs})
    if len(tasks) < 2:
        return None, None
    ols_all: list[float] = []
    naive_all: list[float] = []
    for held_task in tasks:
        o_fold, n_fold = _fold_errors_for_task(held_task, train_runs)
        ols_all.extend(o_fold)
        naive_all.extend(n_fold)
    if not ols_all:
        return None, None
    return round(statistics.mean(ols_all), 3), round(statistics.mean(naive_all), 3)


def _partition_ols_items(
    runs: list[AnalyzedRun],
) -> tuple[list[tuple[str, str, list[float], float]], list[tuple[list[float], float]]]:
    train_items: list[tuple[str, str, list[float], float]] = []
    holdout_items: list[tuple[list[float], float]] = []
    for r in runs:
        extracted = _extract_ols_row(r)
        if extracted is None:
            continue
        if r.meta.is_holdout:
            holdout_items.append(extracted)
        else:
            train_items.append((r.meta.task_id, r.meta.mode, extracted[0], extracted[1]))
    return train_items, holdout_items


def fit_rubric_ols(runs: list[AnalyzedRun]) -> OlsCalibration:
    train_items, holdout_items = _partition_ols_items(runs)
    note = "Judge prompt includes combined_delta, coverage_efficiency, and hygiene_findings; correlation measures rubric alignment rather than blind external validation."
    if len(train_items) < 5:
        return OlsCalibration(len(train_items), len(holdout_items), {}, 0.0, None, None, False, None, None, note)

    weights = _fit_ridge_weights([(f, y) for _, _, f, y in train_items])
    preds = [_predict_ols(weights, f) for _, _, f, _ in train_items]
    actuals = [y for _, _, _, y in train_items]
    loto_mae, naive_mae = _loto_errors(train_items)
    beats = loto_mae is not None and naive_mae is not None and loto_mae < naive_mae
    ho_mae = (
        round(statistics.mean(abs(_predict_ols(weights, f) - y) for f, y in holdout_items), 3)
        if holdout_items
        else None
    )
    names = ("subtraction_efficiency", "hygiene_cleanliness", "test_efficiency", "is_feature_mode")
    f_weights = {name: round(weights[idx + 1], 4) for idx, name in enumerate(names)}
    return OlsCalibration(
        n_train_runs=len(train_items),
        n_holdout_runs=len(holdout_items),
        feature_weights=f_weights,
        intercept=round(weights[0], 4),
        loto_mae=loto_mae,
        naive_mode_mean_mae=naive_mae,
        beats_naive_loto=beats,
        holdout_mae=ho_mae,
        in_sample_pearson_r=_pearson_r(preds, actuals),
        judge_sees_det_note=note,
    )


def _is_diagnostic_target_run(r: AnalyzedRun, candidate_filter: str | None) -> bool:
    if r.meta.is_holdout or r.meta.arm == "opus-high":
        return False
    return candidate_filter is None or r.meta.candidate == candidate_filter


def _build_stop_mode_table(runs: list[AnalyzedRun], candidate_filter: str | None) -> list[dict[str, Any]]:
    subset = [r for r in runs if _is_diagnostic_target_run(r, candidate_filter)]
    by_mode: dict[str, list[AnalyzedRun]] = defaultdict(list)
    for r in subset:
        by_mode[r.meta.stop_mode].append(r)
    rows: list[dict[str, Any]] = []
    for mode, grp in sorted(by_mode.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        rows.append({
            "stop_mode": mode,
            "count": len(grp),
            "share_pct": round(100.0 * len(grp) / len(subset), 1) if subset else 0.0,
            "total_wall_s": round(sum(r.meta.wall_s for r in grp), 1),
            "mean_worktree_score": _mean_of_attr(grp, "worktree_score"),
            "sample_runs": [r.meta.run_key for r in grp[:4]],
        })
    return rows


def _non_holdout_traced_records(dataset: ds.BenchDataset, candidate_filter: str | None) -> list[ds.RunRecord]:
    out: list[ds.RunRecord] = []
    for rec in dataset.runs:
        if rec.identity.is_holdout or rec.session_trace is None:
            continue
        if candidate_filter is None or rec.identity.candidate == candidate_filter:
            out.append(rec)
    return out


def _summarize_phase_group(arm: str, tid: str, grp: list[ds.RunRecord]) -> dict[str, Any]:
    pre: list[float] = []
    edit: list[float] = []
    ver: list[float] = []
    tail: list[float] = []
    loads: list[float] = []
    for r in grp:
        assert r.session_trace is not None
        p = r.session_trace.phases
        pre.append(p.pre_first_edit_s)
        edit.append(p.edit_loop_s)
        ver.append(p.verification_wait_s)
        tail.append(p.post_commit_or_stop_tail_s)
        if r.execution.loadavg_1m is not None:
            loads.append(r.execution.loadavg_1m)
    return {
        "arm": arm,
        "task_id": tid,
        "n_runs": len(grp),
        "mean_pre_first_edit_s": round(statistics.mean(pre), 1),
        "mean_edit_loop_s": round(statistics.mean(edit), 1),
        "mean_verification_wait_s": round(statistics.mean(ver), 1),
        "mean_tail_s": round(statistics.mean(tail), 1),
        "mean_loadavg_1m": round(statistics.mean(loads), 2) if loads else None,
    }


def _build_phase_timing_table(dataset: ds.BenchDataset, candidate_filter: str | None) -> list[dict[str, Any]]:
    grouped: dict[tuple[str, str], list[ds.RunRecord]] = defaultdict(list)
    for rec in _non_holdout_traced_records(dataset, candidate_filter):
        grouped[(rec.identity.arm, rec.identity.task_id)].append(rec)
    return [_summarize_phase_group(arm, tid, grp) for (arm, tid), grp in sorted(grouped.items())]


def _append_bounded_ref(bucket: list[str], ref: str, cap: int = 3) -> None:
    if len(bucket) < cap and ref not in bucket:
        bucket.append(ref)


def _record_trace_interventions(
    rec: ds.RunRecord,
    by_rule: dict[tuple[str, str, str], Counter[str]],
    refs_by_rule: dict[tuple[str, str, str], list[str]],
    trans_counts: Counter[tuple[str, str]],
    trans_refs: dict[tuple[str, str], list[str]],
) -> None:
    assert rec.session_trace is not None
    rk = rec.identity.run_key
    for ev in rec.session_trace.interventions:
        for rule in ev.rules:
            key = (ev.hook, ev.kind, rule)
            by_rule[key][ev.resolution] += 1
            _append_bounded_ref(refs_by_rule[key], f"{rk}@{ev.session_ref}")
    for tr in rec.session_trace.transitions:
        tkey = (tr.from_rule, tr.to_rule)
        trans_counts[tkey] += 1
        _append_bounded_ref(trans_refs[tkey], f"{rk}@{tr.session_ref} ({tr.rel_file})")


def _build_hook_intervention_table(
    dataset: ds.BenchDataset,
    candidate_filter: str | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    by_rule: dict[tuple[str, str, str], Counter[str]] = defaultdict(Counter)
    refs_by_rule: dict[tuple[str, str, str], list[str]] = defaultdict(list)
    trans_counts: Counter[tuple[str, str]] = Counter()
    trans_refs: dict[tuple[str, str], list[str]] = defaultdict(list)

    for rec in _non_holdout_traced_records(dataset, candidate_filter):
        _record_trace_interventions(rec, by_rule, refs_by_rule, trans_counts, trans_refs)

    hook_rows = [
        {
            "hook": hook,
            "kind": kind,
            "rule": rule,
            "total_fires": sum(cnts.values()),
            "resolutions": dict(cnts),
            "sample_refs": refs_by_rule[(hook, kind, rule)],
        }
        for (hook, kind, rule), cnts in sorted(by_rule.items(), key=lambda kv: -sum(kv[1].values()))
    ]
    trans_rows = [
        {"from_rule": r_from, "to_rule": r_to, "count": count, "sample_refs": trans_refs[(r_from, r_to)]}
        for (r_from, r_to), count in trans_counts.most_common(20)
    ]
    return hook_rows, trans_rows


def _scope_delta_gaps(
    c_scope: ds.ScopeMetrics | None,
    o_scope: ds.ScopeMetrics | None,
) -> tuple[int | None, int | None, int | None, int | None]:
    if c_scope is None or o_scope is None:
        return None, None, None, None
    return (
        c_scope.delta.total_cyclomatic - o_scope.delta.total_cyclomatic,
        c_scope.delta.total_cognitive - o_scope.delta.total_cognitive,
        c_scope.delta.production_lines - o_scope.delta.production_lines,
        (c_scope.advisory_count or 0) - (o_scope.advisory_count or 0),
    )


def _rubric_dim_deltas(c_an: AnalyzedRun, o_an: AnalyzedRun) -> dict[str, float]:
    out: dict[str, float] = {}
    for dim in RUBRIC_DIMS:
        cv, ov = c_an.judge_dims.get(dim), o_an.judge_dims.get(dim)
        if cv is not None and ov is not None:
            out[dim] = round(cv - ov, 2)
    return out


def _build_frontier_gap_row(
    rec: ds.RunRecord,
    opus_rec: ds.RunRecord,
    analyzed_by_key: dict[str, AnalyzedRun],
) -> dict[str, Any]:
    ab = rec.ab_result
    assert ab is not None
    c_scope = rec.committed_scope or rec.worktree_scope
    o_scope = opus_rec.committed_scope or opus_rec.worktree_scope
    cyc_ex, cog_gap, loc_ex, adv_ex = _scope_delta_gaps(c_scope, o_scope)
    c_an = analyzed_by_key[rec.identity.run_key]
    o_an = analyzed_by_key[opus_rec.identity.run_key]
    return {
        "cand_run": rec.identity.run_key,
        "opus_run": ab.opus_run,
        "candidate": rec.identity.candidate,
        "arm": rec.identity.arm,
        "task_id": rec.identity.task_id,
        "is_holdout": rec.identity.is_holdout,
        "winner": ab.winner,
        "cand_score_mean": ab.cand_score_mean,
        "opus_score_mean": ab.opus_score_mean,
        "signed_margin": ab.signed_margin,
        "cyc_excess_vs_opus": cyc_ex,
        "cog_gap_vs_opus": cog_gap,
        "loc_excess_vs_opus": loc_ex,
        "advisory_excess_vs_opus": adv_ex,
        "rubric_dim_deltas": _rubric_dim_deltas(c_an, o_an),
        "reasons": ab.reasons[:3],
    }


def _build_frontier_gap_table(dataset: ds.BenchDataset, analyzed_by_key: dict[str, AnalyzedRun]) -> list[dict[str, Any]]:
    rec_by_key = {r.identity.run_key: r for r in dataset.runs}
    rows: list[dict[str, Any]] = []
    for rec in dataset.runs:
        ab = rec.ab_result
        if ab is not None and ab.opus_run and ab.opus_run in rec_by_key:
            rows.append(_build_frontier_gap_row(rec, rec_by_key[ab.opus_run], analyzed_by_key))
    rows.sort(key=lambda r: (bool(r["is_holdout"]), str(r["arm"]), str(r["task_id"])))
    return rows


def _cell_delta_row(base_cand: str, focus_cand: str, bc: CellSummary, fc: CellSummary) -> dict[str, Any]:
    min_n = min(fc.n_runs, bc.n_runs)
    j_delta = (
        round(fc.judge_mean - bc.judge_mean, 2)
        if fc.judge_mean is not None and bc.judge_mean is not None
        else None
    )
    return {
        "baseline_candidate": base_cand,
        "focus_candidate": focus_cand,
        "arm": fc.arm,
        "task_id": fc.task_id,
        "is_holdout": fc.is_holdout,
        "n_baseline": bc.n_runs,
        "n_focus": fc.n_runs,
        "evidence_tier": "replicated" if min_n >= 2 else "screening_n1",
        "complete_rate_delta_pct": round(100.0 * (fc.n_complete / fc.n_runs - bc.n_complete / bc.n_runs), 1),
        "delivered_score_delta": round(fc.delivered_mean - bc.delivered_mean, 2),
        "worktree_score_delta": round(fc.worktree_mean - bc.worktree_mean, 2),
        "judge_mean_delta": j_delta,
        "wall_median_delta_s": round(fc.wall_median_s - bc.wall_median_s, 1),
    }


def _build_iteration_deltas(
    cells: list[CellSummary],
    focus_candidate: str | None,
    baselines: list[str],
) -> list[dict[str, Any]]:
    if not focus_candidate or not baselines:
        return []
    by_key = {(c.candidate, c.arm, c.task_id): c for c in cells}
    focus_cells = [c for c in cells if c.candidate == focus_candidate]
    deltas: list[dict[str, Any]] = []
    for base_cand in baselines:
        for fc in focus_cells:
            bc = by_key.get((base_cand, fc.arm, fc.task_id))
            if bc is not None:
                deltas.append(_cell_delta_row(base_cand, focus_candidate, bc, fc))
    return deltas


def _median_non_none(vals: list[float | None], digits: int = 4) -> float | None:
    clean = [v for v in vals if v is not None]
    return round(statistics.median(clean), digits) if clean else None


def _summarize_onnx_group(rule: str, grp: list[ds.OnnxUniqueDecision]) -> dict[str, Any]:
    actions = Counter(d.would_action for d in grp)
    return {
        "rule": rule,
        "unique_pairs": len(grp),
        "total_eval_occurrences": sum(d.eval_occurrences for d in grp),
        "cache_hits": sum(d.cache_hits for d in grp),
        "actions": dict(actions),
        "median_same_domain_logic": _median_non_none([d.same_domain_logic for d in grp], 4),
        "median_crosses_layer_boundary": _median_non_none([d.crosses_layer_boundary for d in grp], 4),
        "median_uncached_latency_ms": _median_non_none([d.uncached_latency_ms for d in grp], 2),
    }


def _summarize_onnx(decisions: list[ds.OnnxUniqueDecision]) -> list[dict[str, Any]]:
    by_rule: dict[str, list[ds.OnnxUniqueDecision]] = defaultdict(list)
    for d in decisions:
        by_rule[d.rule].append(d)
    return [_summarize_onnx_group(rule, grp) for rule, grp in sorted(by_rule.items(), key=lambda kv: -len(kv[1]))]


def _lead_from_stop_modes(stop_modes: list[dict[str, Any]]) -> dict[str, Any] | None:
    for row in stop_modes:
        if row["stop_mode"] == "premature_dirty_yield" and row["count"] > 0:
            return {
                "id": "headless-uncommitted-dirty-stop",
                "owner": "omp/.omp/agent/hooks/post/quality-gate.ts (isDirtyStopEligible)",
                "evidence_type": "observed_stop_mode",
                "finding": f"{row['count']} non-holdout run(s) exited early with dirty worktrees (mean worktree_score={row['mean_worktree_score']}) before attempting git commit.",
                "evidence_refs": row["sample_runs"],
            }
    return None


def _lead_from_frontier_gaps(frontier_gaps: list[dict[str, Any]]) -> dict[str, Any] | None:
    cyc_vals: list[float] = []
    margins: list[float] = []
    refs: list[str] = []
    for g in frontier_gaps:
        if g["is_holdout"] or g.get("cyc_excess_vs_opus") is None:
            continue
        cyc_vals.append(float(g["cyc_excess_vs_opus"]))
        if g.get("signed_margin") is not None:
            margins.append(float(g["signed_margin"]))
        if len(refs) < 4:
            refs.append(str(g["cand_run"]))
    if not cyc_vals:
        return None
    med_cyc = round(statistics.median(cyc_vals), 1)
    med_margin = round(statistics.median(margins), 1) if margins else 0.0
    return {
        "id": "anti-slicing-branch-unification",
        "owner": "omp/.omp/agent/hooks/lib/topology-resolver.ts & astcheck-guard.ts",
        "evidence_type": "ab_paired_observation",
        "finding": f"Across {len(cyc_vals)} A/B-paired tuning runs (median margin {med_margin} pts vs Opus), candidate diffs carry median +{med_cyc} excess cyclomatic branches over Opus.",
        "evidence_refs": refs,
    }


def _is_low_logic_structural_onnx(row: dict[str, Any]) -> bool:
    structural = {"dup-code:similar-struct", "dup-code:parallel-method", "dup-code:duplicate-struct"}
    med_logic = row.get("median_same_domain_logic")
    return row.get("rule") in structural and isinstance(med_logic, (int, float)) and med_logic <= 0.05


def _lead_from_onnx(onnx_rows: list[dict[str, Any]]) -> dict[str, Any] | None:
    low = [r for r in onnx_rows if _is_low_logic_structural_onnx(r)]
    if not low:
        return None
    names = ", ".join(f"{r['rule']} (n={r['unique_pairs']}, med_logic={r['median_same_domain_logic']})" for r in low)
    return {
        "id": "onnx-structural-rule-eligibility",
        "owner": "omp/.omp/agent/hooks/lib/adjudicator.ts (DEFAULT_ELIGIBLE_RULES)",
        "evidence_type": "deduplicated_shadow_distribution",
        "finding": f"Unique structural pairs score <=0.05 on sameDomainLogic ({names}), causing fpVerdictForTension (<=0.25) to suppress any non-diff-minted pair unless excluded from ONNX eligibility.",
        "evidence_refs": [r["rule"] for r in low],
    }


def _synthesize_improvement_leads(
    stop_modes: list[dict[str, Any]],
    hook_rows: list[dict[str, Any]],
    trans_rows: list[dict[str, Any]],
    frontier_gaps: list[dict[str, Any]],
    onnx_rows: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    _ = hook_rows
    candidates = [
        _lead_from_stop_modes(stop_modes),
        _lead_from_frontier_gaps(frontier_gaps),
        _lead_from_onnx(onnx_rows),
    ]
    leads = [item for item in candidates if item is not None]
    if trans_rows:
        top_t = trans_rows[0]
        leads.append({
            "id": "observed-rule-transition-hotspot",
            "owner": "omp/.omp/agent/hooks/post/astcheck-guard.ts",
            "evidence_type": "observed_transcript_sequence",
            "finding": f"Most frequent next-edit FIX transition on the same file: {top_t['from_rule']} -> {top_t['to_rule']} ({top_t['count']} occurrence(s)).",
            "evidence_refs": top_t["sample_refs"],
        })
    return leads


def analyze(
    dataset: ds.BenchDataset,
    focus_candidate: str | None = None,
    baseline_candidates: list[str] | None = None,
) -> AnalysisReport:
    """Derive all continuous signals, OLS calibration, and non-holdout diagnostics once."""
    analyzed_runs = [_analyze_single_run(rec) for rec in dataset.runs]
    analyzed_by_key = {r.meta.run_key: r for r in analyzed_runs}
    cells = _summarize_cells(analyzed_runs)
    ols = fit_rubric_ols(analyzed_runs)

    cands_present = sorted({r.meta.candidate for r in analyzed_runs})
    resolved_focus = focus_candidate if focus_candidate in cands_present else (cands_present[-1] if cands_present else None)
    baselines = baseline_candidates or [c for c in ("iter26", "base-fixed") if c in cands_present and c != resolved_focus]

    stop_modes = _build_stop_mode_table(analyzed_runs, resolved_focus)
    phase_timings = _build_phase_timing_table(dataset, resolved_focus)
    hook_rows, trans_rows = _build_hook_intervention_table(dataset, resolved_focus)
    frontier_gaps = _build_frontier_gap_table(dataset, analyzed_by_key)
    iter_deltas = _build_iteration_deltas(cells, resolved_focus, baselines)
    onnx_rows = _summarize_onnx(dataset.onnx_unique_decisions)
    leads = _synthesize_improvement_leads(stop_modes, hook_rows, trans_rows, frontier_gaps, onnx_rows)

    diag = DiagnosticTables(
        stop_modes=stop_modes,
        phase_timings=phase_timings,
        hook_interventions=hook_rows,
        rule_transitions=trans_rows,
        frontier_gaps=frontier_gaps,
        iteration_deltas=iter_deltas,
        onnx_summary=onnx_rows,
        improvement_leads=leads,
    )
    return AnalysisReport(
        schema_version=ANALYSIS_REPORT_SCHEMA,
        focus_candidate=resolved_focus,
        baseline_candidates=baselines,
        holdout_tasks=dataset.holdout_tasks,
        runs=analyzed_runs,
        cells=cells,
        ols_calibration=ols,
        diagnostics=diag,
    )


def _signal_csv_fields(sig: ScopeSignals | None) -> dict[str, Any]:
    if sig is None:
        return {
            "subtraction_efficiency": None,
            "anti_slicing_purity": None,
            "hygiene_cleanliness": None,
            "test_efficiency": None,
            "cog2_cov_pct": None,
            "tloc_per_covered_block": None,
            "caller_reuse_pct": None,
            "subsumption_waste_pct": None,
        }
    return {
        "subtraction_efficiency": sig.subtraction_efficiency,
        "anti_slicing_purity": sig.anti_slicing_purity,
        "hygiene_cleanliness": sig.hygiene_cleanliness,
        "test_efficiency": sig.test_efficiency,
        "cog2_cov_pct": sig.cog2_cov_pct,
        "tloc_per_covered_block": sig.tloc_per_covered_block,
        "caller_reuse_pct": sig.caller_reuse_pct,
        "subsumption_waste_pct": sig.subsumption_waste_pct,
    }


def _run_to_csv_row(r: AnalyzedRun) -> dict[str, Any]:
    sig = r.committed_signals or r.worktree_signals
    d = r.raw_delta or {}
    m = r.meta
    return {
        **asdict(m),
        "gate_blocks": r.gate_blocks,
        "guard_fires": r.guard_fires,
        "delivered_score": r.delivered_score,
        "worktree_score": r.worktree_score,
        **_signal_csv_fields(sig),
        "delta_loc": d.get("production_lines"),
        "delta_cog": d.get("total_cognitive"),
        "delta_cyc": d.get("total_cyclomatic"),
        "delta_hotspots": d.get("hotspot_count"),
        "advisory_count": r.advisory_count,
        "judge_total": r.judge_total,
        "ab_margin": r.ab_margin,
    }


def write_granular_csv(report: AnalysisReport, csv_path: Path) -> None:
    fieldnames = [
        "run_key", "candidate", "arm", "thinking", "task_id", "mode", "repeat", "is_holdout",
        "complete", "stop_mode", "wall_s", "cost_usd", "gate_blocks", "guard_fires",
        "delivered_score", "worktree_score", "subtraction_efficiency", "anti_slicing_purity",
        "hygiene_cleanliness", "test_efficiency", "cog2_cov_pct", "tloc_per_covered_block",
        "caller_reuse_pct", "subsumption_waste_pct", "delta_loc", "delta_cog", "delta_cyc",
        "delta_hotspots", "advisory_count", "judge_total", "ab_margin",
    ]
    with csv_path.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=fieldnames)
        writer.writeheader()
        for r in report.runs:
            writer.writerow(_run_to_csv_row(r))


def main() -> None:
    ap = argparse.ArgumentParser(description="Normalize benchmark runs, derive continuous signals, and optionally plot.")
    ap.add_argument("--runs-dir", required=True, nargs="+", type=Path, help="One or more benchmark run directories")
    ap.add_argument("--out-dir", required=True, type=Path, help="Output directory for JSON, CSV, and figures")
    ap.add_argument("--focus", default=None, help="Candidate name to focus diagnostic tables on (e.g. iter39)")
    ap.add_argument("--baselines", default=None, help="Comma-separated baseline candidates (e.g. iter26,base-fixed)")
    ap.add_argument("--holdout-tasks", default="a3,a3-open-api-feature", help="Comma-separated holdout task IDs")
    ap.add_argument("--no-plots", action="store_true", help="Skip matplotlib figure rendering")
    args = ap.parse_args()

    holdouts = {t.strip() for t in args.holdout_tasks.split(",") if t.strip()}
    baselines = [b.strip() for b in args.baselines.split(",") if b.strip()] if args.baselines else None
    dataset = ds.load_dataset(args.runs_dir, holdout_tasks=holdouts)
    report = analyze(dataset, focus_candidate=args.focus, baseline_candidates=baselines)

    out_dir = args.out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    dataset_path = out_dir / "bench_dataset.v1.json"
    report_path = out_dir / "analysis_report.v1.json"
    csv_path = out_dir / "runs_granular.csv"

    dataset_path.write_text(json.dumps(dataset.to_dict(), indent=2) + "\n", encoding="utf-8")
    report_path.write_text(json.dumps(report.to_dict(), indent=2) + "\n", encoding="utf-8")
    write_granular_csv(report, csv_path)

    if not args.no_plots:
        import importlib

        gobench_plots = importlib.import_module("tools.gobench.plots")
        gobench_plots.render_all_figures(report.to_dict(), out_dir)


if __name__ == "__main__":
    main()
