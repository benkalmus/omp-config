#!/usr/bin/env python3
"""Matplotlib diagnostic figure suite consuming analysis_report.v1.json without recomputing metrics."""

from __future__ import annotations

import argparse
import importlib
import json
import re
from collections import defaultdict
from functools import cache
from pathlib import Path
from typing import Any

ARM_COLORS = {
    "opus-high": "#1b9e77",
    "haiku-med": "#d95f02",
    "haiku-high": "#e6ab02",
    "terra-low": "#66a61e",
    "terra-med": "#2b5c8f",
    "terra-high": "#1f78b4",
    "neon-med": "#7570b3",
    "neon-high": "#984ea3",
    "luna-med": "#e7298a",
    "luna-high": "#a65628",
    "luna-xhigh": "#666666",
}

FAMILY_ORDER = (
    ("terra", ("terra-low", "terra-med", "terra-high"), "#2b5c8f"),
    ("haiku", ("haiku-med", "haiku-high"), "#d95f02"),
    ("neon", ("neon-med", "neon-high"), "#7570b3"),
    ("luna", ("luna-med", "luna-high", "luna-xhigh"), "#a65628"),
)

RUBRIC_LABELS = (
    ("behavioral_fidelity", "Behavioral"),
    ("boundary_ownership", "Boundary"),
    ("abstraction_restraint", "Restraint"),
    ("api_ergonomics", "Ergonomics"),
    ("test_quality", "Tests"),
    ("minimalism_hygiene", "Minimalism"),
)


@cache
def _load_pyplot() -> Any:
    mpl = importlib.import_module("matplotlib")
    mpl.use("Agg")
    return importlib.import_module("matplotlib.pyplot")


def _cand_sort_key(name: str) -> tuple[int, int, str]:
    if name.startswith(("baseline", "base")):
        return (0, 0, name)
    match = re.match(r"^iter(\d+)$", name)
    if match:
        return (1, int(match.group(1)), name)
    return (2, 0, name)


def _style_axis(ax: Any, title: str, ylabel: str = "", xlabel: str = "") -> None:
    ax.set_title(title, fontsize=10.5, fontweight="bold", pad=7)
    ax.set_ylabel(ylabel, fontsize=9)
    ax.set_xlabel(xlabel, fontsize=9)
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    ax.grid(True, linestyle="--", linewidth=0.5, alpha=0.45)
    ax.tick_params(labelsize=8)


def _save_and_close(fig: Any, out_path: Path) -> Path:
    plt = _load_pyplot()
    fig.savefig(out_path, dpi=180, bbox_inches="tight")
    plt.close(fig)
    return out_path


def _plot_arm_trajectory_points(
    ax: Any,
    x: int,
    color: str,
    rep_runs: list[dict[str, Any]],
) -> None:
    for idx_r, r in enumerate(rep_runs):
        jitter = (idx_r - 1) * 0.08
        ax.scatter(x + jitter, r["delivered_score"], color=color, s=16, alpha=0.55, zorder=3)
        if not r["meta"]["complete"] and r["worktree_score"] > r["delivered_score"] + 3.0:
            ax.scatter(
                x + jitter, r["worktree_score"], facecolors="none", edgecolors=color, s=26, linewidths=1.0, zorder=3
            )


def _plot_arm_trajectory_series(
    ax: Any,
    arm: str,
    task_id: str,
    ordered_cands: list[str],
    cells_by_key: dict[tuple[str, str, str], dict[str, Any]],
    runs_by_key: dict[tuple[str, str, str], list[dict[str, Any]]],
) -> None:
    color = ARM_COLORS.get(arm, "#333333")
    xs_line: list[int] = []
    ys_deliv: list[float] = []
    ys_wt: list[float] = []
    for idx, cand in enumerate(ordered_cands):
        cell = cells_by_key.get((cand, arm, task_id))
        if cell is None:
            continue
        xs_line.append(idx)
        ys_deliv.append(float(cell["delivered_mean"]))
        ys_wt.append(float(cell["worktree_mean"]))
        _plot_arm_trajectory_points(ax, idx, color, runs_by_key.get((cand, arm, task_id), []))
    if xs_line:
        ax.plot(xs_line, ys_deliv, color=color, linewidth=1.8, marker="o", markersize=4, label=f"{arm} delivered")
        ax.plot(xs_line, ys_wt, color=color, linewidth=1.0, linestyle=":", alpha=0.75)


def _index_trajectory_inputs(
    cells: list[dict[str, Any]],
    runs: list[dict[str, Any]],
) -> tuple[list[str], dict[tuple[str, str, str], dict[str, Any]], dict[tuple[str, str, str], list[dict[str, Any]]], dict[str, float]]:
    core_arms = {"haiku-med", "terra-med", "luna-high"}
    cands = sorted(
        {c["candidate"] for c in cells if c["arm"] in core_arms and not c["is_holdout"]},
        key=_cand_sort_key,
    )
    cells_by_key = {(c["candidate"], c["arm"], c["task_id"]): c for c in cells}
    runs_by_key: dict[tuple[str, str, str], list[dict[str, Any]]] = defaultdict(list)
    opus_lists: dict[str, list[float]] = defaultdict(list)
    for r in runs:
        m = r["meta"]
        runs_by_key[(m["candidate"], m["arm"], m["task_id"])].append(r)
        if m["arm"] == "opus-high" and m["complete"]:
            opus_lists[m["task_id"]].append(float(r["delivered_score"]))
    opus_means = {t: sum(vals) / len(vals) for t, vals in opus_lists.items() if vals}
    return cands, cells_by_key, runs_by_key, opus_means


def plot_iteration_trajectories(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    cands, cells_by_key, runs_by_key, opus_means = _index_trajectory_inputs(
        report.get("cells") or [], report.get("runs") or []
    )
    short_labels = ["bf" if c == "base-fixed" else c.replace("baseline", "b0").replace("iter", "i") for c in cands]
    fig, axes = plt.subplots(2, 2, figsize=(14, 8.5), constrained_layout=True)
    for ax, tid in zip(axes.flat, ("a2", "a4", "a1", "a5"), strict=False):
        for arm in ("haiku-med", "terra-med", "luna-high"):
            _plot_arm_trajectory_series(ax, arm, tid, cands, cells_by_key, runs_by_key)
        if tid in opus_means:
            ax.axhline(opus_means[tid], color=ARM_COLORS["opus-high"], linestyle="--", linewidth=1.3, label="opus-high ref")
        ax.set_ylim(-3, 104)
        ax.set_xticks(range(len(cands)))
        ax.set_xticklabels(short_labels, rotation=45, ha="right", fontsize=7.5)
        _style_axis(ax, f"Task {tid}: Delivered (solid) vs Worktree (dotted/open)", ylabel="Continuous Score (0-100)")
    handles, labels = axes[0, 0].get_legend_handles_labels()
    if handles:
        fig.legend(handles, labels, loc="upper center", ncol=4, frameon=False, fontsize=9, bbox_to_anchor=(0.5, 1.03))
    return _save_and_close(fig, out_dir / "01_iteration_trajectories.png")


def _extract_raw_metric_value(run: dict[str, Any], metric_key: str) -> float | None:
    delta = run.get("raw_delta") or {}
    sig = run.get("committed_signals") or run.get("worktree_signals") or {}
    if metric_key in ("total_cognitive", "total_cyclomatic", "production_lines"):
        val = delta.get(metric_key)
        return float(val) if isinstance(val, (int, float)) else None
    if metric_key == "advisory_count":
        val = run.get("advisory_count")
        return float(val) if isinstance(val, (int, float)) else None
    val = sig.get(metric_key)
    return float(val) if isinstance(val, (int, float)) else None


def _scatter_metric_runs(
    ax: Any,
    runs: list[dict[str, Any]],
    task_index: dict[str, int],
    arm: str,
    offset: float,
    metric_key: str,
) -> None:
    color = ARM_COLORS.get(arm, "#555555")
    for r in runs:
        if r["meta"]["arm"] != arm or r["meta"]["task_id"] not in task_index:
            continue
        val = _extract_raw_metric_value(r, metric_key)
        if val is None:
            continue
        is_comp = bool(r["meta"]["complete"])
        x_pos = task_index[r["meta"]["task_id"]] + offset
        ax.scatter(
            x_pos,
            val,
            facecolors=color if is_comp else "none",
            edgecolors=color,
            marker="o" if is_comp else "^",
            s=28,
            linewidths=1.1,
            alpha=0.85,
        )


def _plot_single_raw_metric_panel(
    ax: Any,
    runs: list[dict[str, Any]],
    tasks: list[str],
    arms: list[str],
    metric_key: str,
    title: str,
) -> None:
    n_arms = max(1, len(arms))
    width = 0.72 / n_arms
    task_index = {tid: idx for idx, tid in enumerate(tasks)}
    holdout_ids = {r["meta"]["task_id"] for r in runs if r["meta"]["is_holdout"]}
    for a_idx, arm in enumerate(arms):
        offset = (a_idx - (n_arms - 1) / 2.0) * width
        _scatter_metric_runs(ax, runs, task_index, arm, offset, metric_key)
    labels = [f"{t}\n[HOLDOUT]" if t in holdout_ids else t for t in tasks]
    ax.set_xticks(range(len(tasks)))
    ax.set_xticklabels(labels, fontsize=8.5)
    if metric_key in ("total_cognitive", "total_cyclomatic", "production_lines"):
        ax.axhline(0.0, color="#888888", linewidth=0.9, linestyle=":")
    _style_axis(ax, title)


def _select_focus_runs_and_arms(report: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str], list[str]]:
    focus = report.get("focus_candidate")
    focus_runs: list[dict[str, Any]] = []
    seen_arms: set[str] = set()
    seen_tasks: set[str] = set()
    for r in report.get("runs") or []:
        m = r["meta"]
        if m["candidate"] == focus or m["arm"] == "opus-high":
            focus_runs.append(r)
            seen_arms.add(str(m["arm"]))
            seen_tasks.add(str(m["task_id"]))
    preferred = ("opus-high", "haiku-med", "terra-med", "luna-high", "terra-low")
    arms = [a for a in preferred if a in seen_arms]
    return focus_runs, sorted(seen_tasks), arms


def plot_granular_raw_metrics(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    focus_runs, tasks, arms = _select_focus_runs_and_arms(report)
    specs = (
        ("total_cognitive", "Δ Total Cognitive (solid=commit, open=partial)"),
        ("total_cyclomatic", "Δ Total Cyclomatic (slicing check)"),
        ("production_lines", "Δ Production Lines"),
        ("advisory_count", "New Similarity Advisories vs HEAD"),
        ("cog2_cov_pct", "Patch Block Coverage % (cog >= 2)"),
        ("tloc_per_covered_block", "Added Test Lines / Covered Diff Block"),
    )
    fig, axes = plt.subplots(2, 3, figsize=(15, 8.5), constrained_layout=True)
    for ax, (m_key, m_title) in zip(axes.flat, specs, strict=False):
        _plot_single_raw_metric_panel(ax, focus_runs, tasks, arms, m_key, m_title)
    legend_handles = [
        plt.Line2D([0], [0], marker="o", color="w", markerfacecolor=ARM_COLORS.get(a, "#444"), markersize=7, label=a)
        for a in arms
    ]
    if legend_handles:
        fig.legend(handles=legend_handles, loc="upper center", ncol=len(arms), frameon=False, fontsize=9, bbox_to_anchor=(0.5, 1.03))
    return _save_and_close(fig, out_dir / "02_granular_raw_metrics.png")


def _draw_stacked_barh(
    ax: Any,
    labels: list[str],
    series_list: list[tuple[str, str, list[float]]],
    title: str,
    xlabel: str,
) -> None:
    y_pos = list(range(len(labels)))
    lefts = [0.0] * len(labels)
    for s_label, color, vals in series_list:
        if any(vals):
            ax.barh(y_pos, vals, left=lefts, color=color, height=0.64, label=s_label, alpha=0.9)
            lefts = [lv + vv for lv, vv in zip(lefts, vals, strict=False)]
    ax.set_yticks(y_pos)
    ax.set_yticklabels(labels, fontsize=8)
    ax.invert_yaxis()
    ax.legend(loc="lower right", fontsize=8, frameon=True)
    _style_axis(ax, title, xlabel=xlabel)


def _float_col(rows: list[dict[str, Any]], key: str) -> list[float]:
    return [float(r.get(key) or 0.0) for r in rows]


def _plot_phase_bars(ax: Any, phase_rows: list[dict[str, Any]]) -> None:
    top = phase_rows[:14]
    if not top:
        _style_axis(ax, "Phase Wall-Time Split (no non-holdout traces)")
        return
    labels = [f"{r['arm']}/{r['task_id']} (n={r['n_runs']})" for r in top]
    series = [
        ("Pre-First-Edit Discovery", "#7570b3", _float_col(top, "mean_pre_first_edit_s")),
        ("Edit & Rework Loop", "#2b5c8f", _float_col(top, "mean_edit_loop_s")),
        ("Build/Test/Check Wait", "#d95f02", _float_col(top, "mean_verification_wait_s")),
        ("Post-Commit / Stop Tail", "#66a61e", _float_col(top, "mean_tail_s")),
    ]
    _draw_stacked_barh(ax, labels, series, "Non-Holdout Phase Wall-Time Attribution (s)", "Mean Seconds")


def _stop_mode_color(mode: str) -> str:
    if mode == "clean_commit":
        return "#1b9e77"
    if "premature" in mode or "passing" in mode:
        return "#e6ab02"
    return "#d95f02"


def _plot_stop_modes(ax: Any, stop_rows: list[dict[str, Any]]) -> None:
    if not stop_rows:
        _style_axis(ax, "Terminal Stop Modes (no non-holdout runs)")
        return
    modes = [str(r["stop_mode"]) for r in stop_rows]
    counts = [int(r["count"]) for r in stop_rows]
    wt_scores = [float(r["mean_worktree_score"]) for r in stop_rows]
    colors = [_stop_mode_color(m) for m in modes]
    y_pos = list(range(len(modes)))
    bars = ax.barh(y_pos, counts, color=colors, height=0.6)
    for bar, wt in zip(bars, wt_scores, strict=False):
        ax.text(bar.get_width() + 0.2, bar.get_y() + bar.get_height() / 2.0, f"wt={wt:.1f}", va="center", fontsize=8)
    ax.set_yticks(y_pos)
    ax.set_yticklabels(modes, fontsize=8.5)
    ax.invert_yaxis()
    ax.set_xlim(0, max(counts) * 1.28 + 1)
    _style_axis(ax, "Terminal Stop Modes (Tuning Tasks Only, Annotated w/ Worktree Score)", xlabel="Run Count")


def plot_phase_and_stop_modes(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    diag = report.get("diagnostics") or {}
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(14.5, 6.0), constrained_layout=True)
    _plot_phase_bars(ax1, diag.get("phase_timings") or [])
    _plot_stop_modes(ax2, diag.get("stop_modes") or [])
    return _save_and_close(fig, out_dir / "03_phase_time_and_stop_modes.png")


def _plot_fix_resolution_bars(ax: Any, hook_rows: list[dict[str, Any]]) -> None:
    fix_rows = [r for r in hook_rows if r.get("kind") in ("FIX", "BLOCK")][:12]
    if not fix_rows:
        _style_axis(ax, "Hook FIX & BLOCK Outcomes (none recorded)")
        return
    labels = [f"{r['kind']}:{r['rule']}" for r in fix_rows]
    buckets = (
        ("resolved_next_edit", "Resolved Next Edit", "#1b9e77"),
        ("persisted_next_edit", "Persisted Next Edit", "#d95f02"),
        ("truncated_ambiguous", "Truncated (>=6 items)", "#e6ab02"),
        ("unrevisited", "Unrevisited Before Exit", "#7570b3"),
        ("commit_blocked", "Commit Gate Block", "#e7298a"),
    )
    series = [
        (b_lbl, col, [float((r.get("resolutions") or {}).get(b_key, 0)) for r in fix_rows])
        for b_key, b_lbl, col in buckets
    ]
    _draw_stacked_barh(ax, labels, series, "Hook FIX & Commit-Block Outcomes (Non-Holdout)", "Event Count")


def _plot_rule_transitions(ax: Any, trans_rows: list[dict[str, Any]]) -> None:
    top = trans_rows[:12]
    if not top:
        _style_axis(ax, "Observed Same-File FIX Transitions (none recorded)")
        return
    labels = [f"{r['from_rule']} → {r['to_rule']}" for r in top]
    counts = [int(r["count"]) for r in top]
    y_pos = list(range(len(labels)))
    ax.barh(y_pos, counts, color="#2b5c8f", height=0.6)
    ax.set_yticks(y_pos)
    ax.set_yticklabels(labels, fontsize=8)
    ax.invert_yaxis()
    _style_axis(ax, "Observed Next-Edit Rule Transitions (Same File, Non-Holdout)", xlabel="Transition Count")


def plot_hook_interventions(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    diag = report.get("diagnostics") or {}
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(14.5, 5.8), constrained_layout=True)
    _plot_fix_resolution_bars(ax1, diag.get("hook_interventions") or [])
    _plot_rule_transitions(ax2, diag.get("rule_transitions") or [])
    return _save_and_close(fig, out_dir / "04_hook_interventions_and_transitions.png")


def _plot_ab_margins(ax: Any, gaps: list[dict[str, Any]]) -> None:
    if not gaps:
        _style_axis(ax, "Blinded A/B Margin vs Opus (no paired A/B runs)")
        return
    labels = [f"{g['arm']}/{g['task_id']}{' [H]' if g['is_holdout'] else ''}" for g in gaps]
    margins = [float(g["signed_margin"] or 0.0) for g in gaps]
    colors = ["#1b9e77" if m >= 0 else "#d95f02" for m in margins]
    y_pos = list(range(len(labels)))
    ax.barh(y_pos, margins, color=colors, height=0.62)
    ax.axvline(0.0, color="#333333", linewidth=1.0, linestyle="--")
    ax.set_yticks(y_pos)
    ax.set_yticklabels(labels, fontsize=8)
    ax.invert_yaxis()
    _style_axis(ax, "Blinded 2-Pass A/B Margin (cand - opus, run_key-matched)", xlabel="Score Margin (0-100 scale)")


def _completed_tuning_runs_for_arm(runs: list[dict[str, Any]], arm: str, focus: str | None) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for r in runs:
        m = r["meta"]
        if m["arm"] == arm and not m["is_holdout"] and m["complete"] and (arm == "opus-high" or m["candidate"] == focus):
            out.append(r)
    return out


def _mean_dim_score(runs: list[dict[str, Any]], dim_key: str) -> float:
    vals = [float(r["judge_dims"][dim_key]) for r in runs if r["judge_dims"].get(dim_key) is not None]
    return sum(vals) / len(vals) if vals else 0.0


def _plot_rubric_profile(ax: Any, runs: list[dict[str, Any]], focus: str | None) -> None:
    xs = list(range(len(RUBRIC_LABELS)))
    for arm in ("opus-high", "haiku-med", "terra-med", "luna-high"):
        matched = _completed_tuning_runs_for_arm(runs, arm, focus)
        if matched:
            means = [_mean_dim_score(matched, dim_key) for dim_key, _ in RUBRIC_LABELS]
            ax.plot(xs, means, marker="o", linewidth=1.9, color=ARM_COLORS.get(arm, "#444"), label=f"{arm} (n={len(matched)})")
    ax.set_xticks(xs)
    ax.set_xticklabels([lbl for _, lbl in RUBRIC_LABELS], rotation=25, ha="right", fontsize=8.5)
    ax.set_ylim(0.0, 2.15)
    ax.legend(loc="lower left", fontsize=8, frameon=True)
    _style_axis(ax, "6-Dimension Rubric Subscore Means (Completed Tuning)", ylabel="Rubric Subscore (0-2)")


def _collect_refactor_points(runs: list[dict[str, Any]], focus: str | None) -> dict[str, tuple[list[float], list[float]]]:
    by_arm: dict[str, tuple[list[float], list[float]]] = {}
    for r in runs:
        m = r["meta"]
        delta = r.get("raw_delta")
        if m["mode"] != "refactor" or delta is None:
            continue
        if m["candidate"] != focus and m["arm"] != "opus-high":
            continue
        xs, ys = by_arm.setdefault(str(m["arm"]), ([], []))
        xs.append(-float(delta["total_cognitive"]))
        ys.append(float(delta["total_cyclomatic"]))
    return by_arm


def _plot_antislicing_scatter(ax: Any, runs: list[dict[str, Any]], focus: str | None) -> None:
    by_arm = _collect_refactor_points(runs, focus)
    for arm in ("opus-high", "haiku-med", "terra-med", "terra-low", "luna-high"):
        pts = by_arm.get(arm)
        if pts:
            ax.scatter(pts[0], pts[1], color=ARM_COLORS.get(arm, "#555"), s=38, alpha=0.8, label=arm)
    ax.plot([0, 60], [0, 21], color="#888888", linestyle="--", linewidth=1.0, label="0.35 cyc/cog guide")
    ax.legend(loc="upper left", fontsize=8, frameon=True)
    _style_axis(
        ax,
        "Refactor Anti-Slicing: -ΔCognitive vs ΔCyclomatic",
        xlabel="-Δ Total Cognitive (more = deeper cut)",
        ylabel="Δ Total Cyclomatic (lower = less slicing)",
    )


def plot_frontier_gap_and_subscores(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    diag = report.get("diagnostics") or {}
    runs = report.get("runs") or []
    focus = report.get("focus_candidate")
    fig, (ax1, ax2, ax3) = plt.subplots(1, 3, figsize=(16.5, 5.5), constrained_layout=True)
    _plot_ab_margins(ax1, diag.get("frontier_gaps") or [])
    _plot_rubric_profile(ax2, runs, focus)
    _plot_antislicing_scatter(ax3, runs, focus)
    return _save_and_close(fig, out_dir / "05_frontier_gap_and_subscores.png")


def _summarize_arm_cells(grp: list[dict[str, Any]]) -> tuple[float, float, float, float, int]:
    med_w = sorted(float(c["wall_median_s"]) for c in grp)[len(grp) // 2]
    mean_d = sum(float(c["delivered_mean"]) for c in grp) / len(grp)
    mean_wt = sum(float(c["worktree_mean"]) for c in grp) / len(grp)
    mean_cost = sum(float(c["cost_median_usd"]) for c in grp) / len(grp)
    n_tot = sum(int(c["n_runs"]) for c in grp)
    return med_w, mean_d, mean_wt, mean_cost, n_tot


def _plot_family_pareto(
    ax: Any,
    fam_name: str,
    arm_seq: tuple[str, ...],
    color: str,
    by_arm: dict[str, list[dict[str, Any]]],
) -> None:
    pts_x: list[float] = []
    pts_deliv: list[float] = []
    for arm in arm_seq:
        grp = by_arm.get(arm)
        if not grp:
            continue
        med_w, mean_d, mean_wt, mean_cost, n_tot = _summarize_arm_cells(grp)
        pts_x.append(med_w)
        pts_deliv.append(mean_d)
        size = max(35.0, mean_cost * 95.0)
        ax.scatter(med_w, mean_d, color=color, s=size, alpha=0.85, zorder=4)
        if mean_wt > mean_d + 3.0:
            ax.scatter(med_w, mean_wt, facecolors="none", edgecolors=color, s=size, linestyle="--", zorder=3)
        ax.annotate(f"{arm} (N={n_tot})", (med_w, mean_d), xytext=(5, 4), textcoords="offset points", fontsize=7.5, color=color)
    if len(pts_x) >= 2:
        ax.plot(pts_x, pts_deliv, color=color, linewidth=1.6, alpha=0.8, label=f"{fam_name} (low→high)")


def _plot_thinking_pareto_panel(ax: Any, cells: list[dict[str, Any]], focus: str | None) -> None:
    by_arm: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for c in cells:
        if not c["is_holdout"] and (c["candidate"] == focus or c["arm"] == "opus-high"):
            by_arm[c["arm"]].append(c)
    for fam_name, arm_seq, color in FAMILY_ORDER:
        _plot_family_pareto(ax, fam_name, arm_seq, color, by_arm)
    if "opus-high" in by_arm:
        ow, od, _, _, _ = _summarize_arm_cells(by_arm["opus-high"])
        ax.scatter(ow, od, color=ARM_COLORS["opus-high"], s=150, marker="*", zorder=5, label="opus-high ref")
    ax.axvline(900.0, color="#c0392b", linestyle="--", linewidth=1.3, label="900s runner cap")
    ax.set_ylim(-3, 102)
    ax.legend(loc="lower left", fontsize=8, frameon=True)
    _style_axis(
        ax,
        "Thinking-Level Scaling: Delivered (solid) & Worktree (open) vs Wall Time",
        xlabel="Median Wall Time (s)",
        ylabel="Mean Score Across Tuning Tasks (0-100)",
    )


def _annotate_onnx_bars(ax: Any, onnx_rows: list[dict[str, Any]], totals: list[int]) -> None:
    for idx, (row, total) in enumerate(zip(onnx_rows, totals, strict=False)):
        ml = row.get("median_same_domain_logic")
        tag = f"med_logic={ml:.3f}" if isinstance(ml, (int, float)) else "n/a"
        ax.text(total + 8, idx, tag, va="center", fontsize=8)


def _plot_onnx_summary_panel(ax: Any, onnx_rows: list[dict[str, Any]]) -> None:
    if not onnx_rows:
        _style_axis(ax, "Deduplicated ONNX Rule Summary (no shadow logs)")
        return
    rules = [str(r["rule"]).replace("dup-code:", "") for r in onnx_rows]
    kept = [int((r.get("actions") or {}).get("keep", 0)) for r in onnx_rows]
    supp = [int((r.get("actions") or {}).get("suppress", 0)) for r in onnx_rows]
    totals = [k + s for k, s in zip(kept, supp, strict=False)]
    y_pos = list(range(len(rules)))
    ax.barh(y_pos, kept, color="#1b9e77", height=0.6, label="Unique Kept")
    ax.barh(y_pos, supp, left=kept, color="#d95f02", height=0.6, label="Unique Suppressed")
    _annotate_onnx_bars(ax, onnx_rows, totals)
    ax.set_yticks(y_pos)
    ax.set_yticklabels(rules, fontsize=8.5)
    ax.invert_yaxis()
    ax.set_xlim(0, max(totals) * 1.32 + 10)
    ax.legend(loc="lower right", fontsize=8, frameon=True)
    _style_axis(ax, "Key-Deduplicated ONNX Decisions by Subrule", xlabel="Unique Code Pairs")


def plot_thinking_and_onnx(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    diag = report.get("diagnostics") or {}
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(15, 5.8), constrained_layout=True)
    _plot_thinking_pareto_panel(ax1, report.get("cells") or [], report.get("focus_candidate"))
    _plot_onnx_summary_panel(ax2, diag.get("onnx_summary") or [])
    return _save_and_close(fig, out_dir / "06_thinking_pareto_and_onnx.png")


def render_all_figures(report: dict[str, Any], out_dir: Path) -> list[Path]:
    """Render all 6 diagnostic matplotlib PNG figures from analysis_report.v1.json."""
    out_dir.mkdir(parents=True, exist_ok=True)
    return [
        plot_iteration_trajectories(report, out_dir),
        plot_granular_raw_metrics(report, out_dir),
        plot_phase_and_stop_modes(report, out_dir),
        plot_hook_interventions(report, out_dir),
        plot_frontier_gap_and_subscores(report, out_dir),
        plot_thinking_and_onnx(report, out_dir),
    ]


def main() -> None:
    ap = argparse.ArgumentParser(description="Render matplotlib figures from an existing analysis_report.v1.json.")
    ap.add_argument("--report", required=True, type=Path, help="Path to analysis_report.v1.json")
    ap.add_argument("--out-dir", required=True, type=Path, help="Output directory for PNG figures")
    args = ap.parse_args()

    report_data = json.loads(args.report.read_text(encoding="utf-8"))
    render_all_figures(report_data, args.out_dir.resolve())


if __name__ == "__main__":
    main()
