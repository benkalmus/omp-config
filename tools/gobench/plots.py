#!/usr/bin/env python3
"""Wide, plain-English matplotlib figure suite consuming analysis_report.v1.json without recomputing metrics."""

from __future__ import annotations

import argparse
import importlib
import json
import math
import re
from collections import defaultdict
from functools import cache
from pathlib import Path
from typing import Any

# Consistent color and marker shape per model family across every figure.
FAMILY_STYLE: dict[str, tuple[str, str, str]] = {
    "opus": ("#1b9e77", "D", "Opus"),
    "haiku": ("#d95f02", "o", "Haiku"),
    "terra": ("#2b5c8f", "s", "Terra"),
    "neon": ("#7570b3", "^", "Neon"),
    "luna": ("#a65628", "P", "Luna"),
}

ARM_DISPLAY: dict[str, str] = {
    "opus-high": "Opus (high)",
    "haiku-med": "Haiku (med)",
    "haiku-high": "Haiku (high)",
    "terra-low": "Terra (low)",
    "terra-med": "Terra (med)",
    "terra-high": "Terra (high)",
    "neon-med": "Neon (med)",
    "neon-high": "Neon (high)",
    "luna-med": "Luna (med)",
    "luna-high": "Luna (high)",
    "luna-xhigh": "Luna (xhigh)",
}

TASK_TITLES: dict[str, str] = {
    "a1": "Cross-Package Dedup (a1)",
    "a2": "Search Dispatch Refactor (a2)",
    "a3": "Placeholder Preview API (a3 — Unseen Test)",
    "a4": "Query Validator Dedup (a4)",
    "a5": "Extension Params Merge (a5)",
}

TUNING_TASK_ORDER = ("a1", "a2", "a4", "a5")
ALL_TASK_ORDER = ("a1", "a2", "a4", "a5", "a3")
CORE_ARMS = ("haiku-med", "terra-med", "luna-high")

STOP_MODE_LABELS: dict[str, str] = {
    "clean_commit": "Finished & committed cleanly",
    "timeout_after_clean_commit": "Committed cleanly, then timed out",
    "timeout_passing_worktree": "Timed out (tests passing, not committed)",
    "premature_dirty_yield": "Stopped early without committing (tests passing)",
    "dirty_after_partial_commit": "Stopped with uncommitted leftover edits",
    "committed_gate_fail": "Committed, but failed a quality check",
    "timeout_broken_or_untested": "Timed out with failing build or tests",
    "empty_no_edit": "Made no code changes",
}

RULE_PLAIN_NAMES: dict[str, str] = {
    "complexity-hotspot": "Function too complex",
    "type-lifetime": "Single-use struct / param bag",
    "cyclomatic-slicing": "Too many helper slices",
    "runaway-slicing": "Runaway micro-helper slicing",
    "mode-param": "Boolean/string mode flag",
    "weak-test-assertion": "Weak test assertion",
    "unused-receiver": "Unused method receiver",
    "parallel-method-structs": "Parallel twin structs",
    "dup-code": "Duplicate code",
    "untested-caller-package": "Caller package untested",
    "missing-tests": "Missing tests for changed code",
    "unspecified-rule": "Other guard check",
}

RUBRIC_LABELS = (
    ("behavioral_fidelity", "Correct\nBehavior"),
    ("boundary_ownership", "Clean\nBoundaries"),
    ("abstraction_restraint", "Avoids Over-\nAbstraction"),
    ("api_ergonomics", "Clean\nAPIs"),
    ("test_quality", "Strong\nTests"),
    ("minimalism_hygiene", "Minimal\nDiff"),
)

FAMILY_EFFORT_SEQS = (
    ("terra", ("terra-low", "terra-med", "terra-high")),
    ("haiku", ("haiku-med", "haiku-high")),
    ("neon", ("neon-med", "neon-high")),
    ("luna", ("luna-med", "luna-high", "luna-xhigh")),
)


@cache
def _load_pyplot() -> Any:
    mpl = importlib.import_module("matplotlib")
    mpl.use("Agg")
    return importlib.import_module("matplotlib.pyplot")


def _arm_style(arm: str) -> tuple[str, str, str]:
    fam = arm.split("-", 1)[0]
    color, marker, _ = FAMILY_STYLE.get(fam, ("#444444", "o", arm))
    if arm.endswith("-low"):
        color = "#5fa2ce" if fam == "terra" else color
    elif arm.endswith(("-high", "-xhigh")) and fam in ("haiku", "terra", "neon"):
        darker = {"haiku": "#a63603", "terra": "#08306b", "neon": "#54278f"}
        color = darker.get(fam, color)
    return color, marker, ARM_DISPLAY.get(arm, arm)


def _task_label(task_id: str) -> str:
    return TASK_TITLES.get(task_id, task_id)


def _cand_sort_key(name: str) -> tuple[int, int, str]:
    if name == "base-fixed":
        return (0, 0, name)
    if name.startswith("baseline"):
        return (0, 1, name)
    match = re.match(r"^iter(\d+)$", name)
    if match:
        return (1, int(match.group(1)), name)
    return (2, 0, name)


def _short_cand_label(cand: str) -> str:
    if cand == "base-fixed":
        return "Base"
    if cand.startswith("baseline"):
        return "Base0"
    return cand.replace("iter", "i")


def _style_axis(ax: Any, title: str, ylabel: str = "", xlabel: str = "") -> None:
    ax.set_title(title, fontsize=11, fontweight="bold", pad=8)
    ax.set_ylabel(ylabel, fontsize=9.5)
    ax.set_xlabel(xlabel, fontsize=9.5)
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    ax.grid(True, linestyle="--", linewidth=0.5, alpha=0.4)
    ax.tick_params(labelsize=8.5)


def _save_and_close(fig: Any, out_path: Path) -> Path:
    plt = _load_pyplot()
    fig.savefig(out_path, dpi=180, bbox_inches="tight")
    plt.close(fig)
    return out_path


def _index_cells_and_runs(
    report: dict[str, Any],
) -> tuple[dict[tuple[str, str, str], dict[str, Any]], dict[tuple[str, str, str], list[dict[str, Any]]], dict[str, float]]:
    cells_by_key = {(c["candidate"], c["arm"], c["task_id"]): c for c in (report.get("cells") or [])}
    runs_by_key: dict[tuple[str, str, str], list[dict[str, Any]]] = defaultdict(list)
    opus_scores: dict[str, list[float]] = defaultdict(list)
    for r in report.get("runs") or []:
        m = r["meta"]
        runs_by_key[(m["candidate"], m["arm"], m["task_id"])].append(r)
        if m["arm"] == "opus-high" and m["complete"]:
            opus_scores[m["task_id"]].append(float(r["delivered_score"]))
    opus_means = {tid: sum(vals) / len(vals) for tid, vals in opus_scores.items() if vals}
    return cells_by_key, runs_by_key, opus_means


def _select_full_suite_checkpoints(cells: list[dict[str, Any]]) -> list[str]:
    tasks_per_cand: dict[str, set[str]] = defaultdict(set)
    arms_per_cand: dict[str, set[str]] = defaultdict(set)
    for c in cells:
        if c["arm"] in CORE_ARMS and not c["is_holdout"]:
            cand = str(c["candidate"])
            tasks_per_cand[cand].add(str(c["task_id"]))
            arms_per_cand[cand].add(str(c["arm"]))
    multi = [c for c, tids in tasks_per_cand.items() if len(tids) >= 4 and len(arms_per_cand[c]) >= 2]
    chosen = multi if multi else list(tasks_per_cand.keys())
    return sorted(chosen, key=_cand_sort_key)


def _select_all_tuning_candidates(cells: list[dict[str, Any]]) -> list[str]:
    cands = {str(c["candidate"]) for c in cells if c["arm"] in CORE_ARMS and not c["is_holdout"]}
    return sorted(cands, key=_cand_sort_key)


def _plot_arm_series_with_gaps(
    ax: Any,
    arm: str,
    task_id: str,
    cands: list[str],
    cells_by_key: dict[tuple[str, str, str], dict[str, Any]],
    runs_by_key: dict[tuple[str, str, str], list[dict[str, Any]]],
) -> None:
    color, marker, label = _arm_style(arm)
    xs = list(range(len(cands)))
    ys: list[float] = []
    for idx, cand in enumerate(cands):
        cell = cells_by_key.get((cand, arm, task_id))
        if cell is None:
            ys.append(math.nan)
            continue
        mean_val = float(cell["delivered_mean"])
        ys.append(mean_val)
        n_runs = int(cell["n_runs"])
        face = color if n_runs >= 2 else "white"
        size = 46 if n_runs >= 2 else 30
        ax.scatter([idx], [mean_val], marker=marker, s=size, facecolor=face, edgecolor=color, linewidths=1.4, zorder=4)
        for r_idx, rep in enumerate(runs_by_key.get((cand, arm, task_id), [])):
            jitter = (r_idx - 1) * 0.08
            ax.scatter([idx + jitter], [rep["delivered_score"]], marker=marker, s=14, color=color, alpha=0.32, zorder=3)
    ax.plot(xs, ys, color=color, marker=marker, markersize=5.5, linewidth=1.8, alpha=0.85, label=label, zorder=2)


def _checkpoint_xtick_labels(cands: list[str], cells: list[dict[str, Any]]) -> list[str]:
    max_n: dict[str, int] = defaultdict(int)
    for c in cells:
        if c["arm"] in CORE_ARMS and not c["is_holdout"]:
            cand = str(c["candidate"])
            max_n[cand] = max(max_n[cand], int(c["n_runs"]))
    return [f"{_short_cand_label(c)}\n(N={max_n[c]})" for c in cands]


def plot_checkpoint_progress(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    cells = report.get("cells") or []
    cands = _select_full_suite_checkpoints(cells)
    cells_by_key, runs_by_key, opus_means = _index_cells_and_runs(report)
    x_labels = _checkpoint_xtick_labels(cands, cells)

    fig, axes = plt.subplots(1, 4, figsize=(18, 5.4), sharey=True, constrained_layout=True)
    for idx, (ax, tid) in enumerate(zip(axes, TUNING_TASK_ORDER, strict=False)):
        for arm in CORE_ARMS:
            _plot_arm_series_with_gaps(ax, arm, tid, cands, cells_by_key, runs_by_key)
        if tid in opus_means:
            ax.axhline(opus_means[tid], color="#1b9e77", linestyle="--", linewidth=1.5, label="Opus (high) ref")
        ax.set_ylim(-4, 104)
        ax.set_xticks(range(len(cands)))
        ax.set_xticklabels(x_labels, fontsize=8)
        ylabel = "Final Score (0–100, penalizes missed commits)" if idx == 0 else ""
        _style_axis(ax, _task_label(tid), ylabel=ylabel, xlabel="Full-Suite Checkpoint Version")

    handles, labels = axes[0].get_legend_handles_labels()
    fig.suptitle(
        "Progress Across Multi-Model Full-Suite Checkpoints (Solid Marker = N>=2, White Center = N=1)",
        fontsize=12.5,
        fontweight="bold",
        y=1.05,
    )
    if handles:
        fig.legend(handles, labels, loc="upper center", ncol=4, frameon=True, fontsize=9.5, bbox_to_anchor=(0.5, -0.02))
    return _save_and_close(fig, out_dir / "01_checkpoint_progress.png")


def plot_all_versions_history(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    cells = report.get("cells") or []
    cands = _select_all_tuning_candidates(cells)
    cells_by_key, runs_by_key, opus_means = _index_cells_and_runs(report)
    x_labels = [_short_cand_label(c) for c in cands]

    fig, axes = plt.subplots(4, 1, figsize=(18.5, 11.5), sharex=True, constrained_layout=True)
    for ax, tid in zip(axes, TUNING_TASK_ORDER, strict=False):
        for arm in CORE_ARMS:
            _plot_arm_series_with_gaps(ax, arm, tid, cands, cells_by_key, runs_by_key)
        if tid in opus_means:
            ax.axhline(opus_means[tid], color="#1b9e77", linestyle="--", linewidth=1.4, label="Opus (high) ref")
        ax.set_ylim(-4, 104)
        ax.set_xticks(range(len(cands)))
        ax.set_xticklabels(x_labels, rotation=35, ha="right", fontsize=8)
        _style_axis(ax, _task_label(tid), ylabel="Final Score (0–100)")

    axes[-1].set_xlabel("All Tested Harness Versions (Blank Gaps = Version Not Tested on That Task)", fontsize=10)
    handles, labels = axes[0].get_legend_handles_labels()
    fig.suptitle(
        "Complete History Across All Tested Versions (Solid Marker = Multi-Run Avg N>=2, White Center = Single Run N=1)",
        fontsize=12.5,
        fontweight="bold",
        y=1.02,
    )
    if handles:
        fig.legend(handles, labels, loc="upper center", ncol=4, frameon=True, fontsize=9.5, bbox_to_anchor=(0.5, -0.01))
    return _save_and_close(fig, out_dir / "02_all_versions_history.png")


def _draw_disk_vs_final_bars(
    ax: Any,
    tasks: list[str],
    focus_cells: dict[tuple[str, str], dict[str, Any]],
    opus_means: dict[str, float],
) -> None:
    width = 0.24
    for a_idx, arm in enumerate(CORE_ARMS):
        color, _, label = _arm_style(arm)
        offsets = [t_i + (a_idx - 1) * width for t_i in range(len(tasks))]
        disk_vals = [float(focus_cells.get((arm, t), {}).get("worktree_mean", 0.0)) for t in tasks]
        final_vals = [float(focus_cells.get((arm, t), {}).get("delivered_mean", 0.0)) for t in tasks]
        ax.bar(
            offsets,
            disk_vals,
            width=width * 0.9,
            color=color,
            alpha=0.28,
            edgecolor=color,
            linestyle="--",
            linewidth=1.1,
            label=f"{label}: Code on Disk" if a_idx == 0 else None,
        )
        ax.bar(offsets, final_vals, width=width * 0.9, color=color, alpha=0.9, label=f"{label}: Final Score")
    for t_i, tid in enumerate(tasks):
        if tid in opus_means:
            ax.plot(
                [t_i - 0.36, t_i + 0.36],
                [opus_means[tid], opus_means[tid]],
                color="#1b9e77",
                linestyle="--",
                linewidth=2.0,
                label="Opus (high) ref" if t_i == 0 else None,
            )


def plot_code_on_disk_vs_final_score(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    focus = str(report.get("focus_candidate") or "iter39")
    cells_by_key, _, opus_means = _index_cells_and_runs(report)
    focus_cells = {(arm, tid): cell for (cand, arm, tid), cell in cells_by_key.items() if cand == focus}
    tasks = [tid for tid in ALL_TASK_ORDER if any((arm, tid) in focus_cells for arm in CORE_ARMS)]

    fig, ax = plt.subplots(figsize=(17, 5.5), constrained_layout=True)
    _draw_disk_vs_final_bars(ax, tasks, focus_cells, opus_means)
    ax.set_xticks(range(len(tasks)))
    ax.set_xticklabels([_task_label(t).replace(" (", "\n(") for t in tasks], fontsize=9.5)
    ax.set_ylim(0, 106)
    ax.legend(loc="upper center", bbox_to_anchor=(0.5, -0.14), ncol=5, fontsize=9, frameon=True)
    _style_axis(
        ax,
        f"{focus}: Solid Bar = Final Score (Committed) vs Shaded Top = Good Code on Disk Lost to Timeout / No Commit",
        ylabel="Quality Score (0–100)",
    )
    return _save_and_close(fig, out_dir / "03_code_on_disk_vs_final_score.png")


def _is_passing_eval_run(run: dict[str, Any]) -> bool:
    sig = run.get("committed_signals") or run.get("worktree_signals")
    return sig is not None and float(sig.get("gate_readiness") or 0.0) >= 60.0


def _focus_and_opus_runs(report: dict[str, Any]) -> list[dict[str, Any]]:
    focus = report.get("focus_candidate")
    return [
        r
        for r in (report.get("runs") or [])
        if (r["meta"]["candidate"] == focus or r["meta"]["arm"] == "opus-high") and _is_passing_eval_run(r)
    ]


def _raw_metric_lookup(run: dict[str, Any], metric_key: str) -> Any:
    delta = run.get("raw_delta") or {}
    if metric_key == "neg_cognitive":
        raw = delta.get("total_cognitive")
        return -float(raw) if isinstance(raw, (int, float)) else None
    if metric_key == "total_cyclomatic":
        return delta.get("total_cyclomatic")
    if metric_key == "advisory_count":
        return run.get("advisory_count")
    sig = run.get("committed_signals") or run.get("worktree_signals") or {}
    return sig.get(metric_key)


def _extract_panel_metric(run: dict[str, Any], metric_key: str) -> float | None:
    val = _raw_metric_lookup(run, metric_key)
    return float(val) if isinstance(val, (int, float)) else None


def _scatter_task_metric_panel(
    ax: Any,
    runs: list[dict[str, Any]],
    tasks: tuple[str, ...],
    arms: tuple[str, ...],
    spec: tuple[str, str, str],
) -> None:
    metric_key, title, ylabel = spec
    width = 0.68 / max(1, len(arms))
    t_idx = {tid: i for i, tid in enumerate(tasks)}
    for a_i, arm in enumerate(arms):
        color, marker, label = _arm_style(arm)
        offset = (a_i - (len(arms) - 1) / 2.0) * width
        pts = [
            (t_idx[str(r["meta"]["task_id"])] + offset, val)
            for r in runs
            if r["meta"]["arm"] == arm and str(r["meta"]["task_id"]) in t_idx
            if (val := _extract_panel_metric(r, metric_key)) is not None
        ]
        if pts:
            xs, ys = zip(*pts, strict=False)
            ax.scatter(xs, ys, color=color, marker=marker, s=44, alpha=0.82, label=label)
    ax.set_xticks(range(len(tasks)))
    ax.set_xticklabels([_task_label(t) for t in tasks], rotation=20, ha="right", fontsize=8.5)
    ax.axhline(0.0, color="#888888", linestyle=":", linewidth=0.9)
    _style_axis(ax, title, ylabel=ylabel)


def _plot_antislicing_panel(ax: Any, runs: list[dict[str, Any]], arms: tuple[str, ...]) -> None:
    for arm in arms:
        color, marker, label = _arm_style(arm)
        xs: list[float] = []
        ys: list[float] = []
        for r in runs:
            delta = r.get("raw_delta")
            if r["meta"]["arm"] == arm and r["meta"]["mode"] == "refactor" and delta is not None:
                xs.append(-float(delta["total_cognitive"]))
                ys.append(float(delta["total_cyclomatic"]))
        if xs:
            ax.scatter(xs, ys, color=color, marker=marker, s=46, alpha=0.82, label=label)
    ax.plot([0, 60], [0, 21], color="#666666", linestyle="--", linewidth=1.1, label="Target max (0.35 branches/cog)")
    ax.legend(loc="upper left", fontsize=8, frameon=True)
    _style_axis(
        ax,
        "Refactor Anti-Slicing Check (Bottom-Right = Best)",
        ylabel="Extra Branches Added (Δ Cyclomatic)",
        xlabel="Complexity Removed (-Δ Cognitive)",
    )


def _finish_three_panel_row(fig: Any, ax_first: Any, out_path: Path) -> Path:
    handles, labels = ax_first.get_legend_handles_labels()
    if handles:
        fig.legend(handles, labels, loc="upper center", ncol=4, frameon=True, fontsize=9.5, bbox_to_anchor=(0.5, -0.03))
    return _save_and_close(fig, out_path)


def plot_complexity_and_branch_cuts(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    runs = _focus_and_opus_runs(report)
    arms = ("opus-high", "haiku-med", "terra-med", "luna-high")
    fig, (ax1, ax2, ax3) = plt.subplots(1, 3, figsize=(18, 5.4), constrained_layout=True)
    _scatter_task_metric_panel(
        ax1,
        runs,
        ("a1", "a2", "a4"),
        arms,
        ("neg_cognitive", "Refactor Complexity Removed (Higher = Deeper Cleanup)", "Cognitive Complexity Removed (-Δ)"),
    )
    _scatter_task_metric_panel(
        ax2,
        runs,
        ALL_TASK_ORDER,
        arms,
        ("total_cyclomatic", "Extra Branches Added (Lower = Less Helper Slicing)", "Cyclomatic Branches Added (Δ)"),
    )
    _plot_antislicing_panel(ax3, runs, arms)
    return _finish_three_panel_row(fig, ax1, out_dir / "04_complexity_and_branch_cuts.png")


def plot_test_coverage_and_lean_tests(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    runs = _focus_and_opus_runs(report)
    arms = ("opus-high", "haiku-med", "terra-med", "luna-high")
    fig, axes = plt.subplots(1, 3, figsize=(18, 5.4), constrained_layout=True)
    specs = (
        ("cog2_cov_pct", "Changed Non-Trivial Code Covered by Tests (%)", "Patch Block Coverage % (cog >= 2)"),
        ("tloc_per_covered_block", "Test Lines Added per Covered Code Block (Lower = Leaner)", "Added Test Lines / Covered Block"),
        ("advisory_count", "Duplicate-Code Warnings Left at Commit (Lower = Cleaner)", "Remaining Advisory Count"),
    )
    for ax, spec in zip(axes, specs, strict=False):
        _scatter_task_metric_panel(ax, runs, ALL_TASK_ORDER, arms, spec)
    return _finish_three_panel_row(fig, axes[0], out_dir / "05_test_coverage_and_lean_tests.png")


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
    ax.set_yticklabels(labels, fontsize=8.5)
    ax.invert_yaxis()
    ax.legend(loc="lower right", fontsize=8.5, frameon=True)
    _style_axis(ax, title, xlabel=xlabel)


def _float_col(rows: list[dict[str, Any]], key: str) -> list[float]:
    return [float(r.get(key) or 0.0) for r in rows]


def _select_phase_rows(phase_rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    core = [r for r in phase_rows if r.get("arm") in CORE_ARMS]
    return core if core else phase_rows[:12]


def plot_where_runs_spent_time(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    diag = report.get("diagnostics") or {}
    rows = _select_phase_rows(diag.get("phase_timings") or [])
    fig, ax = plt.subplots(figsize=(16.5, 5.8), constrained_layout=True)
    if not rows:
        _style_axis(ax, "Where Runs Spent Their Time (No Tuning Session Logs)")
        return _save_and_close(fig, out_dir / "06_where_runs_spent_time.png")
    labels = [
        f"{ARM_DISPLAY.get(str(r['arm']), str(r['arm']))} — {_task_label(str(r['task_id']))} (N={r['n_runs']})"
        for r in rows
    ]
    series = [
        ("1. Reading code (before first edit)", "#7570b3", _float_col(rows, "mean_pre_first_edit_s")),
        ("2. Editing & fixing code", "#2b5c8f", _float_col(rows, "mean_edit_loop_s")),
        ("3. Running build, tests & checks", "#d95f02", _float_col(rows, "mean_verification_wait_s")),
        ("4. Committing & finishing", "#66a61e", _float_col(rows, "mean_tail_s")),
    ]
    _draw_stacked_barh(
        ax,
        labels,
        series,
        "Where Core Model Runs Spent Their Time on Tuning Tasks (Average Seconds)",
        "Average Elapsed Time (Seconds)",
    )
    ax.axvline(900.0, color="#c0392b", linestyle="--", linewidth=1.4, label="900s (15 min) run time limit")
    ax.legend(loc="lower right", fontsize=8.5, frameon=True)
    return _save_and_close(fig, out_dir / "06_where_runs_spent_time.png")


def _stop_mode_color(mode: str) -> str:
    if mode == "clean_commit":
        return "#1b9e77"
    if mode in ("timeout_after_clean_commit", "timeout_passing_worktree", "premature_dirty_yield", "dirty_after_partial_commit"):
        return "#e6ab02"
    return "#d95f02"


def _plot_stop_counts_panel(ax: Any, stop_rows: list[dict[str, Any]]) -> None:
    if not stop_rows:
        _style_axis(ax, "How Tuning Runs Ended (No Runs)")
        return
    labels = [STOP_MODE_LABELS.get(str(r["stop_mode"]), str(r["stop_mode"])) for r in stop_rows]
    counts = [int(r["count"]) for r in stop_rows]
    wt_scores = [float(r["mean_worktree_score"]) for r in stop_rows]
    colors = [_stop_mode_color(str(r["stop_mode"])) for r in stop_rows]
    y_pos = list(range(len(labels)))
    bars = ax.barh(y_pos, counts, color=colors, height=0.62)
    for bar, cnt, wt in zip(bars, counts, wt_scores, strict=False):
        noun = "run" if cnt == 1 else "runs"
        ax.text(
            bar.get_width() + 0.3,
            bar.get_y() + bar.get_height() / 2.0,
            f"{cnt} {noun} (avg code on disk: {wt:.0f}/100)",
            va="center",
            fontsize=8.5,
        )
    ax.set_yticks(y_pos)
    ax.set_yticklabels(labels, fontsize=9)
    ax.invert_yaxis()
    ax.set_xlim(0, max(counts) * 1.48 + 2)
    _style_axis(ax, "How Tuning Runs Ended (With Average Code Quality on Disk)", xlabel="Number of Runs")


def _bucket_stop_category(mode: str) -> str:
    if mode == "clean_commit":
        return "clean"
    if mode in ("timeout_after_clean_commit", "timeout_passing_worktree", "premature_dirty_yield", "dirty_after_partial_commit"):
        return "unfinished_good"
    return "broken"


def _plot_stop_by_arm_panel(ax: Any, runs: list[dict[str, Any]], focus: str | None) -> None:
    counts_by_arm: dict[str, dict[str, int]] = defaultdict(lambda: {"clean": 0, "unfinished_good": 0, "broken": 0})
    for r in runs:
        m = r["meta"]
        if m["candidate"] == focus and not m["is_holdout"]:
            counts_by_arm[str(m["arm"])][_bucket_stop_category(str(m["stop_mode"]))] += 1
    arms = sorted(counts_by_arm.keys(), key=lambda a: (0 if a in CORE_ARMS else 1, a))
    if not arms:
        _style_axis(ax, "Run Endings by Model (No Focus Runs)")
        return
    labels = [f"{ARM_DISPLAY.get(a, a)} (N={sum(counts_by_arm[a].values())})" for a in arms]
    series = [
        ("Finished & committed cleanly", "#1b9e77", [100.0 * counts_by_arm[a]["clean"] / sum(counts_by_arm[a].values()) for a in arms]),
        ("Good code on disk, missed clean commit", "#e6ab02", [100.0 * counts_by_arm[a]["unfinished_good"] / sum(counts_by_arm[a].values()) for a in arms]),
        ("Failed build/tests or no edit", "#d95f02", [100.0 * counts_by_arm[a]["broken"] / sum(counts_by_arm[a].values()) for a in arms]),
    ]
    _draw_stacked_barh(ax, labels, series, "Share of Run Endings by Model (%)", "Percent of Tuning Runs (%)")
    ax.legend(loc="upper center", bbox_to_anchor=(0.5, -0.15), ncol=2, fontsize=8.5, frameon=True)
    ax.set_xlim(0, 105)


def plot_how_runs_ended(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    diag = report.get("diagnostics") or {}
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(17.5, 5.4), constrained_layout=True)
    _plot_stop_counts_panel(ax1, diag.get("stop_modes") or [])
    _plot_stop_by_arm_panel(ax2, report.get("runs") or [], report.get("focus_candidate"))
    return _save_and_close(fig, out_dir / "07_how_runs_ended.png")


def _plain_rule_label(rule: str, kind: str = "") -> str:
    plain = RULE_PLAIN_NAMES.get(rule, rule)
    if kind == "BLOCK":
        return f"Commit blocked: {plain}"
    return plain


def _plot_fix_outcomes_panel(ax: Any, hook_rows: list[dict[str, Any]]) -> None:
    fix_rows = [r for r in hook_rows if r.get("kind") in ("FIX", "BLOCK")][:12]
    if not fix_rows:
        _style_axis(ax, "Guard & Commit-Gate Outcomes (None Recorded)")
        return
    labels = [_plain_rule_label(str(r["rule"]), str(r["kind"])) for r in fix_rows]
    buckets = (
        ("resolved_next_edit", "Fixed on very next edit", "#1b9e77"),
        ("persisted_next_edit", "Still present on next edit", "#d95f02"),
        ("truncated_ambiguous", "6+ items (truncated)", "#e6ab02"),
        ("unrevisited", "File not edited again before exit", "#7570b3"),
        ("commit_blocked", "Blocked at git commit", "#e7298a"),
    )
    series = [
        (b_lbl, col, [float((r.get("resolutions") or {}).get(b_key, 0)) for r in fix_rows])
        for b_key, b_lbl, col in buckets
    ]
    _draw_stacked_barh(ax, labels, series, "How Models Responded to Live Guard Warnings (Tuning Tasks)", "Warning Count")


def _plot_transitions_panel(ax: Any, trans_rows: list[dict[str, Any]]) -> None:
    top = trans_rows[:10]
    if not top:
        _style_axis(ax, "Rule-to-Rule Chains on Next Edit (None Recorded)")
        return
    labels = [
        f"{_plain_rule_label(str(r['from_rule']))} → {_plain_rule_label(str(r['to_rule']))}"
        for r in top
    ]
    counts = [int(r["count"]) for r in top]
    y_pos = list(range(len(labels)))
    ax.barh(y_pos, counts, color="#2b5c8f", height=0.6)
    ax.set_xticks(list(range(max(counts) + 2)))
    ax.set_yticks(y_pos)
    ax.set_yticklabels(labels, fontsize=8.5)
    ax.invert_yaxis()
    _style_axis(ax, "When Fixing One Rule Triggered Another (Same File, Next Edit)", xlabel="Observed Count")


def plot_guard_fixes_and_rule_chains(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    diag = report.get("diagnostics") or {}
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(18, 5.6), constrained_layout=True)
    _plot_fix_outcomes_panel(ax1, diag.get("hook_interventions") or [])
    _plot_transitions_panel(ax2, diag.get("rule_transitions") or [])
    return _save_and_close(fig, out_dir / "08_guard_fixes_and_rule_chains.png")


def _select_focus_ab_gaps(gaps: list[dict[str, Any]], focus: str | None) -> list[dict[str, Any]]:
    matched = [g for g in gaps if g.get("candidate") == focus] if focus else list(gaps)
    selected = matched if matched else list(gaps)
    return sorted(selected, key=lambda g: (ALL_TASK_ORDER.index(g["task_id"]) if g["task_id"] in ALL_TASK_ORDER else 9, str(g["arm"])))


def _annotate_ab_bars(ax: Any, bars: Any, margins: list[float], rows: list[dict[str, Any]]) -> None:
    for bar, m_val, g in zip(bars, margins, rows, strict=False):
        verdict = str(g.get("winner") or "")
        x_txt = m_val - 1.5 if m_val < 0 else m_val + 1.0
        align = "right" if m_val < 0 else "left"
        ax.text(x_txt, bar.get_y() + bar.get_height() / 2.0, f"{m_val:+.1f} ({verdict})", va="center", ha=align, fontsize=8)


def _plot_ab_focus_panel(ax: Any, gaps: list[dict[str, Any]], focus: str | None) -> None:
    rows = _select_focus_ab_gaps(gaps, focus)
    if not rows:
        _style_axis(ax, "Blinded Head-to-Head vs Opus (No Paired Runs)")
        return
    labels = [f"{ARM_DISPLAY.get(str(g['arm']), str(g['arm']))} — {_task_label(str(g['task_id']))}" for g in rows]
    margins = [float(g["signed_margin"] or 0.0) for g in rows]
    colors = ["#1b9e77" if m >= -2.0 else "#d95f02" for m in margins]
    y_pos = list(range(len(labels)))
    bars = ax.barh(y_pos, margins, color=colors, height=0.62, alpha=0.88)
    _annotate_ab_bars(ax, bars, margins, rows)
    ax.axvline(0.0, color="#222222", linestyle="--", linewidth=1.1)
    ax.set_yticks(y_pos)
    ax.set_yticklabels(labels, fontsize=8.5)
    ax.invert_yaxis()
    ax.set_xlim(min(-30.0, min(margins) * 1.24), 12.0)
    title_cand = focus if focus else "All"
    _style_axis(
        ax,
        f"{title_cand} Blinded 2-Pass Judge Margin vs Opus (0 = Tie, Negative = Opus Ahead)",
        xlabel="Score Difference: Candidate Minus Opus (-100 to +100)",
    )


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


def _plot_rubric_profile_panel(ax: Any, runs: list[dict[str, Any]], focus: str | None) -> None:
    xs = list(range(len(RUBRIC_LABELS)))
    for arm in ("opus-high", "haiku-med", "terra-med", "luna-high"):
        matched = _completed_tuning_runs_for_arm(runs, arm, focus)
        if matched:
            color, marker, label = _arm_style(arm)
            means = [_mean_dim_score(matched, dim_key) for dim_key, _ in RUBRIC_LABELS]
            ax.plot(xs, means, marker=marker, markersize=6.5, linewidth=2.0, color=color, label=f"{label} (N={len(matched)})")
    ax.set_xticks(xs)
    ax.set_xticklabels([lbl for _, lbl in RUBRIC_LABELS], fontsize=8.5)
    ax.set_ylim(0.0, 2.18)
    ax.legend(loc="lower left", fontsize=8.5, frameon=True)
    _style_axis(ax, "Judge Rubric Breakdown on Completed Tuning Runs (0–2 Scale)", ylabel="Average Rubric Score (0–2)")


def plot_head_to_head_vs_opus(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    diag = report.get("diagnostics") or {}
    focus = report.get("focus_candidate")
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(18, 5.8), constrained_layout=True)
    _plot_ab_focus_panel(ax1, diag.get("frontier_gaps") or [], focus)
    _plot_rubric_profile_panel(ax2, report.get("runs") or [], focus)
    return _save_and_close(fig, out_dir / "09_head_to_head_vs_opus.png")


def _summarize_arm_tuning_cells(grp: list[dict[str, Any]]) -> tuple[float, float, float, int]:
    med_w = sorted(float(c["wall_median_s"]) for c in grp)[len(grp) // 2]
    mean_d = sum(float(c["delivered_mean"]) for c in grp) / len(grp)
    mean_cost = sum(float(c["cost_median_usd"]) for c in grp) / len(grp)
    min_n = min(int(c["n_runs"]) for c in grp)
    return med_w, mean_d, mean_cost, min_n


# Explicit non-colliding callout offsets (dx, dy) in points for thinking-effort labels.
EFFORT_LABEL_OFFSETS: dict[str, tuple[int, int]] = {
    "terra-low": (6, -24),
    "terra-med": (-105, 16),
    "terra-high": (-60, 32),
    "neon-med": (-125, -24),
    "neon-high": (-35, -42),
    "haiku-med": (12, 16),
    "haiku-high": (-95, -28),
    "opus-high": (-45, 22),
    "luna-med": (-145, -18),
    "luna-high": (-145, -2),
    "luna-xhigh": (-145, 12),
}


def _plot_family_effort_curve(
    ax: Any,
    fam: str,
    arm_seq: tuple[str, ...],
    by_arm: dict[str, list[dict[str, Any]]],
) -> None:
    color, marker, fam_label = FAMILY_STYLE[fam]
    xs: list[float] = []
    ys: list[float] = []
    for arm in arm_seq:
        grp = by_arm.get(arm)
        if not grp:
            continue
        med_w, mean_d, mean_cost, min_n = _summarize_arm_tuning_cells(grp)
        xs.append(med_w)
        ys.append(mean_d)
        face = color if min_n >= 2 else "white"
        ax.scatter([med_w], [mean_d], marker=marker, s=72, facecolor=face, edgecolor=color, linewidths=1.7, zorder=4)
        dx, dy = EFFORT_LABEL_OFFSETS.get(arm, (6, 5))
        short_lvl = arm.split("-", 1)[1]
        tag = f"{fam_label} {short_lvl} (N={min_n}/task, ${mean_cost:.2f})"
        ax.annotate(
            tag,
            (med_w, mean_d),
            xytext=(dx, dy),
            textcoords="offset points",
            fontsize=8,
            color=color,
            arrowprops={"arrowstyle": "-", "color": color, "lw": 0.6, "alpha": 0.6},
        )
    if len(xs) >= 2:
        ax.plot(xs, ys, color=color, linewidth=1.9, alpha=0.85, label=f"{fam_label} family (low → high)")


def _plot_thinking_effort_panel(ax: Any, cells: list[dict[str, Any]], focus: str | None) -> None:
    by_arm: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for c in cells:
        if not c["is_holdout"] and (c["candidate"] == focus or c["arm"] == "opus-high"):
            by_arm[str(c["arm"])].append(c)
    for fam, arm_seq in FAMILY_EFFORT_SEQS:
        _plot_family_effort_curve(ax, fam, arm_seq, by_arm)
    if "opus-high" in by_arm:
        ow, od, ocost, on = _summarize_arm_tuning_cells(by_arm["opus-high"])
        ax.scatter([ow], [od], marker="D", s=95, color="#1b9e77", zorder=5, label="Opus (high) reference")
        dx, dy = EFFORT_LABEL_OFFSETS["opus-high"]
        ax.annotate(f"Opus high (N={on}/task, ${ocost:.2f})", (ow, od), xytext=(dx, dy), textcoords="offset points", fontsize=8, color="#1b9e77")
    ax.axvline(900.0, color="#c0392b", linestyle="--", linewidth=1.3, label="900s (15 min) time limit")
    ax.set_ylim(0, 96)
    ax.set_xlim(200, 980)
    ax.legend(loc="lower left", fontsize=8.5, frameon=True)
    _style_axis(
        ax,
        "Thinking Effort Scaling (Solid Marker = N=3/task, White Center = N=1/task)",
        xlabel="Median Run Time Across Tuning Tasks (Seconds)",
        ylabel="Mean Final Score Across 4 Tuning Tasks (0–100)",
    )


ONNX_PLAIN_NAMES: dict[str, str] = {
    "dup-code:shared-block": "Shared code block",
    "dup-code:shared-skeleton": "Shared function skeleton",
    "dup-code:similar-struct": "Similar struct fields",
    "dup-code:similar-function": "Similar function logic",
    "dup-code:parallel-method": "Parallel struct methods",
    "dup-code:duplicate-struct": "Exact duplicate struct",
}


def _annotate_onnx_bars(ax: Any, onnx_rows: list[dict[str, Any]], totals: list[int]) -> None:
    for idx, (row, total) in enumerate(zip(onnx_rows, totals, strict=False)):
        ml = row.get("median_same_domain_logic")
        tag = f"{total} pairs (median same-logic={ml:.2f})" if isinstance(ml, (int, float)) else f"{total} pairs"
        ax.text(total + 10, idx, tag, va="center", fontsize=8.5)


def _plot_onnx_filter_panel(ax: Any, onnx_rows: list[dict[str, Any]]) -> None:
    if not onnx_rows:
        _style_axis(ax, "Duplicate-Code ONNX Filter Decisions (No Logs)")
        return
    labels = [ONNX_PLAIN_NAMES.get(str(r["rule"]), str(r["rule"])) for r in onnx_rows]
    kept = [int((r.get("actions") or {}).get("keep", 0)) for r in onnx_rows]
    supp = [int((r.get("actions") or {}).get("suppress", 0)) for r in onnx_rows]
    totals = [k + s for k, s in zip(kept, supp, strict=False)]
    y_pos = list(range(len(labels)))
    ax.barh(y_pos, kept, color="#1b9e77", height=0.6, label="Kept as real warning")
    ax.barh(y_pos, supp, left=kept, color="#d95f02", height=0.6, label="Filtered out as false positive")
    _annotate_onnx_bars(ax, onnx_rows, totals)
    ax.set_yticks(y_pos)
    ax.set_yticklabels(labels, fontsize=9)
    ax.invert_yaxis()
    ax.set_xlim(0, max(totals) * 1.38 + 20)
    ax.legend(loc="lower right", fontsize=8.5, frameon=True)
    _style_axis(ax, "Duplicate-Code ONNX Filter Decisions by Pattern Type", xlabel="Unique Code Pairs Checked")


def plot_thinking_effort_and_dup_filter(report: dict[str, Any], out_dir: Path) -> Path:
    plt = _load_pyplot()
    diag = report.get("diagnostics") or {}
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(18, 5.8), constrained_layout=True)
    _plot_thinking_effort_panel(ax1, report.get("cells") or [], report.get("focus_candidate"))
    _plot_onnx_filter_panel(ax2, diag.get("onnx_summary") or [])
    return _save_and_close(fig, out_dir / "10_thinking_effort_and_dup_filter.png")


def _clean_stale_numbered_pngs(out_dir: Path) -> None:
    for old_png in out_dir.glob("[0-9][0-9]_*.png"):
        old_png.unlink()


def render_all_figures(report: dict[str, Any], out_dir: Path) -> list[Path]:
    """Render all 10 wide, plain-English diagnostic PNG figures from analysis_report.v1.json."""
    out_dir.mkdir(parents=True, exist_ok=True)
    _clean_stale_numbered_pngs(out_dir)
    return [
        plot_checkpoint_progress(report, out_dir),
        plot_all_versions_history(report, out_dir),
        plot_code_on_disk_vs_final_score(report, out_dir),
        plot_complexity_and_branch_cuts(report, out_dir),
        plot_test_coverage_and_lean_tests(report, out_dir),
        plot_where_runs_spent_time(report, out_dir),
        plot_how_runs_ended(report, out_dir),
        plot_guard_fixes_and_rule_chains(report, out_dir),
        plot_head_to_head_vs_opus(report, out_dir),
        plot_thinking_effort_and_dup_filter(report, out_dir),
    ]


def main() -> None:
    ap = argparse.ArgumentParser(description="Render wide matplotlib figures from an existing analysis_report.v1.json.")
    ap.add_argument("--report", required=True, type=Path, help="Path to analysis_report.v1.json")
    ap.add_argument("--out-dir", required=True, type=Path, help="Output directory for PNG figures")
    args = ap.parse_args()

    report_data = json.loads(args.report.read_text(encoding="utf-8"))
    render_all_figures(report_data, args.out_dir.resolve())


if __name__ == "__main__":
    main()
