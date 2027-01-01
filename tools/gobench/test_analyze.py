#!/usr/bin/env python3
"""Unit and integration tests for gobench dataset normalization, continuous signal derivation, and matplotlib rendering."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tools.gobench import analyze as an
from tools.gobench import dataset as ds
from tools.gobench import plots as pl
from tools.gobench import suite as su


def _base_gates(passed: bool = True) -> dict[str, bool]:
    return {
        "base_sha_verified": True,
        "build_pass": passed,
        "vet_pass": passed,
        "lint_pass": True,
        "test_pass": passed,
        "coverage_pass": passed,
        "astcheck_pass": passed,
        "protected_files_untouched": True,
        "simplification_pass": passed,
    }


def _write_run_json(path: Path, payload: dict[str, Any] | list[Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")


class TestGobenchAnalyzeAndPlots(unittest.TestCase):
    def test_empty_diff_and_unmeasured_partial_hygiene_and_zero_cog2_denominator(self) -> None:
        # Setup: 1) untouched empty-diff run, 2) uncommitted v5 partial with unmeasured hygiene & 0 cog2 blocks
        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td)
            empty_run = {
                "run_key": "iter39__terra-low__a2__r1",
                "candidate": "iter39",
                "arm": "terra-low",
                "model": "terra",
                "thinking": "low",
                "task_id": "a2",
                "wall_s": 42.5,
                "det": {
                    "mode": "refactor",
                    "commits": 0,
                    "clean_tree": True,
                    "exit_code": 0,
                    "complete": False,
                    "passed": True,
                    "gates": _base_gates(True),
                    "combined_delta": {"production_lines": 0, "total_cognitive": 0, "total_cyclomatic": 0, "hotspot_count": 0},
                    "coverage_efficiency": {"total_diff_blocks": 0, "covered_diff_blocks": 0, "total_cog2_diff_blocks": 0},
                    "hygiene_findings": [],
                    "blocking_rule_findings": [],
                    "similarity_advisories": [],
                },
                "judge": {"total": 0, "defect_flags": ["empty_diff"]},
            }
            partial_run = {
                "run_key": "iter39__terra-med__a2__r2",
                "candidate": "iter39",
                "arm": "terra-med",
                "model": "terra",
                "thinking": "medium",
                "task_id": "a2",
                "wall_s": 415.0,
                "det": {
                    "mode": "refactor",
                    "commits": 0,
                    "clean_tree": False,
                    "exit_code": 0,
                    "complete": False,
                    "passed": True,
                    "gates": _base_gates(True),
                    "combined_delta": {"production_lines": 0, "total_cognitive": 0, "total_cyclomatic": 0, "hotspot_count": 0},
                    "coverage_efficiency": {},
                },
                "partial_worktree": {
                    "build_pass": True,
                    "vet_pass": True,
                    "test_pass": True,
                    "astcheck_pass": True,
                    "passed": True,
                    "combined_delta": {"production_lines": -18, "total_cognitive": -24, "total_cyclomatic": 4, "hotspot_count": -2},
                    "coverage_efficiency": {
                        "total_diff_blocks": 20,
                        "covered_diff_blocks": 18,
                        "total_cog2_diff_blocks": 0,
                        "covered_cog2_diff_blocks": 0,
                        "cog2_patch_block_cov_pct": 100.0,
                        "added_test_lines": 18,
                        "touched_test_covered_diff_blocks": 6,
                        "profiled_subtests": 4,
                    },
                },
                "judge": {"total": 0, "defect_flags": ["empty_diff"]},
            }
            _write_run_json(tmp_path / "iter39/terra-low/a2/r1/result.json", empty_run)
            _write_run_json(tmp_path / "iter39/terra-med/a2/r2/result.json", partial_run)

            # Action
            dataset = ds.load_dataset([tmp_path])
            report = an.analyze(dataset, focus_candidate="iter39")
            by_key = {r.meta.run_key: r for r in report.runs}

            # Assert
            empty_an = by_key["iter39__terra-low__a2__r1"]
            self.assertEqual(empty_an.meta.stop_mode, "empty_no_edit")
            self.assertEqual(empty_an.worktree_score, 0.0)
            self.assertEqual(empty_an.delivered_score, 0.0)

            part_an = by_key["iter39__terra-med__a2__r2"]
            self.assertEqual(part_an.meta.stop_mode, "premature_dirty_yield")
            self.assertIsNone(part_an.committed_signals)
            self.assertIsNotNone(part_an.worktree_signals)
            assert part_an.worktree_signals is not None
            self.assertIsNone(part_an.worktree_signals.hygiene_cleanliness)
            self.assertIsNone(part_an.worktree_signals.cog2_cov_pct)
            self.assertEqual(part_an.worktree_signals.tloc_per_covered_block, 1.0)
            self.assertAlmostEqual(part_an.worktree_signals.caller_reuse_pct or 0.0, 66.67, delta=0.05)
            self.assertGreater(part_an.worktree_score, 60.0)
            self.assertGreater(part_an.delivered_score, 0.0)
            self.assertLess(part_an.delivered_score, part_an.worktree_score)

    def test_mode_specific_subtraction_and_antislicing_curves(self) -> None:
        # Setup
        cases = (
            ("refactor-rewards-deletion-over-slicing", "refactor", (-50, 5, -30, 80), (-50, 24, 90, 80), 70.0),
            ("feature-rewards-clean-block-density", "feature", (10, 12, 65, 90), (45, 48, 65, 90), 85.0),
        )
        gates = ds.GateFlags(True, True, True, True, True, True)

        for case_id, mode, clean_vals, noisy_vals, min_clean_sub in cases:
            with self.subTest(case=case_id):
                cov_a = ds.CoverageCounts(
                    clean_vals[3], clean_vals[3], clean_vals[3], clean_vals[3], 20, clean_vals[3], 5, 0, 0, 0, 100.0
                )
                cov_b = ds.CoverageCounts(noisy_vals[3], noisy_vals[3], 10, 10, 20, 10, 5, 0, 0, 0, 100.0)
                scope_clean = ds.ScopeMetrics(
                    "committed_head",
                    gates,
                    92.0,
                    ds.ScopeDelta(clean_vals[2], clean_vals[0], clean_vals[1], -1),
                    cov_a,
                    0,
                    0,
                    0,
                    [],
                )
                scope_noisy = ds.ScopeMetrics(
                    "committed_head",
                    gates,
                    92.0,
                    ds.ScopeDelta(noisy_vals[2], noisy_vals[0], noisy_vals[1], 0),
                    cov_b,
                    0,
                    0,
                    0,
                    [],
                )

                # Action
                sig_clean = an.compute_scope_signals(scope_clean, mode)
                sig_noisy = an.compute_scope_signals(scope_noisy, mode)

                # Assert
                self.assertIsNotNone(sig_clean)
                self.assertIsNotNone(sig_noisy)
                assert sig_clean is not None and sig_noisy is not None
                self.assertGreater(sig_clean.subtraction_efficiency, sig_noisy.subtraction_efficiency)
                self.assertGreater(sig_clean.anti_slicing_purity, sig_noisy.anti_slicing_purity)
                self.assertGreaterEqual(sig_clean.subtraction_efficiency, min_clean_sub)

    def test_score_single_diff_distinguishes_empty_from_unjudged_and_error(self) -> None:
        # Setup
        cases = (
            ("empty-diff-returns-zero", "", 2, (0, "{}"), 0.0, "empty_diff"),
            ("zero-samples-returns-none", "+func X() {}\n", 0, (0, "{}"), None, "not_judged"),
            ("judge-failure-returns-none", "+func X() {}\n", 2, (1, "rate limit"), None, "judge_error"),
        )
        for case_id, diff_text, samples, mock_rc_out, want_total, want_flag in cases:
            with self.subTest(case=case_id):
                # Action
                with patch.object(su, "_run_judge_prompt", return_value=mock_rc_out):
                    res = su.score_single_diff("sample-task", "spec", {"gates": _base_gates(True)}, diff_text, samples=samples)
                parsed = ds._parse_judge_score(res)

                # Assert
                self.assertEqual(res["total"], want_total)
                self.assertIn(want_flag, res["defect_flags"])
                self.assertIsNotNone(parsed)
                assert parsed is not None
                self.assertEqual(parsed.total, want_total)

    def test_transcript_note_dedup_and_truncated_fix_and_holdout_exclusion(self) -> None:
        # Setup: tuning run a4 + holdout run a3
        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td)
            tuning_dir = tmp_path / "iter39/haiku-med/a4/r1"
            sess_dir = tuning_dir / "sessions"
            sess_dir.mkdir(parents=True)
            six_items = "; ".join(f"alpha.go:{10 + i} fn{i} (cyc=12, cog=16)" for i in range(6))
            events = [
                {
                    "timestamp": 1000.0,
                    "message": {
                        "role": "assistant",
                        "content": [
                            {"type": "toolCall", "id": "c1", "name": "write", "arguments": {"path": "pkg/v/alpha.go"}},
                            {"type": "toolCall", "id": "c2", "name": "write", "arguments": {"path": "pkg/v/beta.go"}},
                        ],
                    },
                },
                {"timestamp": 1001.0, "message": {"role": "toolResult", "toolCallId": "c1", "isError": False, "content": ""}},
                {
                    "timestamp": 1001.1,
                    "message": {
                        "role": "developer",
                        "content": (
                            "[astcheck-guard]\n"
                            "- NOTE pkg/v/alpha.go (near-limit): alpha.go:12 [80%] dup-code: sample\n"
                            "- FIX pkg/v/alpha.go (max_cyc=12): alpha.go:20 [85%] mode-param: flag"
                        ),
                    },
                },
                {"timestamp": 1002.0, "message": {"role": "toolResult", "toolCallId": "c2", "isError": False, "content": ""}},
                {
                    "timestamp": 1002.1,
                    "message": {
                        "role": "developer",
                        "content": (
                            "[astcheck-guard]\n"
                            "- NOTE pkg/v/beta.go (near-limit): beta.go:30 [80%] dup-code: sample\n"
                            "- FIX pkg/v/beta.go (max_cyc=11): beta.go:40 [85%] max-params: 7 params"
                        ),
                    },
                },
                {
                    "timestamp": 1010.0,
                    "message": {
                        "role": "assistant",
                        "content": [
                            {"type": "toolCall", "id": "c3", "name": "write", "arguments": {"path": "pkg/v/alpha.go"}},
                            {"type": "toolCall", "id": "c4", "name": "write", "arguments": {"path": "pkg/v/beta.go"}},
                        ],
                    },
                },
                {"timestamp": 1011.0, "message": {"role": "toolResult", "toolCallId": "c3", "isError": False, "content": ""}},
                {
                    "timestamp": 1011.1,
                    "message": {"role": "developer", "content": f"[astcheck-guard]\n- FIX pkg/v/alpha.go (max_cyc=12): {six_items}"},
                },
                {"timestamp": 1012.0, "message": {"role": "toolResult", "toolCallId": "c4", "isError": False, "content": ""}},
                {
                    "timestamp": 1012.1,
                    "message": {
                        "role": "developer",
                        "content": "[astcheck-guard]\n- FIX pkg/v/beta.go (max_cyc=9): beta.go:42 [88%] single-use-param-bag: bag",
                    },
                },
            ]
            (sess_dir / "main.jsonl").write_text("\n".join(json.dumps(e) for e in events), encoding="utf-8")
            _write_run_json(
                tuning_dir / "result.json",
                {
                    "run_key": "iter39__haiku-med__a4__r1",
                    "candidate": "iter39",
                    "arm": "haiku-med",
                    "model": "haiku",
                    "thinking": "medium",
                    "task_id": "a4",
                    "wall_s": 120.0,
                    "det": {
                        "mode": "refactor",
                        "commits": 1,
                        "clean_tree": True,
                        "exit_code": 0,
                        "complete": True,
                        "passed": True,
                        "gates": _base_gates(True),
                        "combined_delta": {"production_lines": -10, "total_cognitive": -15, "total_cyclomatic": 2, "hotspot_count": -1},
                        "similarity_advisories": ["pkg/v: beta.go:30 dup-code: sample"],
                    },
                    "judge": {"total": 8.5},
                },
            )

            holdout_dir = tmp_path / "iter39/haiku-med/a3/r1"
            (holdout_dir / "sessions").mkdir(parents=True)
            (holdout_dir / "sessions/main.jsonl").write_text(
                json.dumps(
                    {
                        "timestamp": 1.0,
                        "message": {"role": "developer", "content": "[astcheck-guard]\n- FIX pkg/h.go: [90%] holdout-secret-rule: leaked"},
                    }
                ),
                encoding="utf-8",
            )
            _write_run_json(
                holdout_dir / "result.json",
                {
                    "run_key": "iter39__haiku-med__a3__r1",
                    "candidate": "iter39",
                    "arm": "haiku-med",
                    "model": "haiku",
                    "thinking": "medium",
                    "task_id": "a3",
                    "wall_s": 200.0,
                    "det": {
                        "mode": "feature",
                        "commits": 1,
                        "clean_tree": True,
                        "exit_code": 0,
                        "complete": True,
                        "passed": True,
                        "gates": _base_gates(True),
                        "combined_delta": {"production_lines": 50, "total_cognitive": 8, "total_cyclomatic": 9, "hotspot_count": 0},
                    },
                    "judge": {"total": 11.0},
                },
            )

            # Action
            dataset = ds.load_dataset([tmp_path])
            report = an.analyze(dataset, focus_candidate="iter39")

            # Assert
            by_task = {r.identity.task_id: r for r in dataset.runs}
            self.assertTrue(by_task["a3"].identity.is_holdout)
            self.assertIsNone(by_task["a3"].session_trace)
            hook_rules = {row["rule"] for row in report.diagnostics.hook_interventions}
            self.assertNotIn("holdout-secret-rule", hook_rules)

            a4_trace = by_task["a4"].session_trace
            self.assertIsNotNone(a4_trace)
            assert a4_trace is not None
            by_kind_file = {(ev.kind, Path(ev.rel_file or "").name, ev.rules[0]): ev.resolution for ev in a4_trace.interventions}
            self.assertEqual(by_kind_file[("NOTE", "alpha.go", "dup-code")], "unknown")
            self.assertEqual(by_kind_file[("NOTE", "beta.go", "dup-code")], "persisted_at_head")
            self.assertEqual(by_kind_file[("FIX", "alpha.go", "mode-param")], "truncated_ambiguous")
            self.assertEqual(by_kind_file[("FIX", "beta.go", "max-params")], "resolved_next_edit")
            self.assertTrue(any(t.from_rule == "max-params" and t.to_rule == "single-use-param-bag" for t in a4_trace.transitions))

    def test_suite_v1_record_end_to_end_through_analyze_and_matplotlib_plots(self) -> None:
        # Setup: suite.py-formatted bench_run.v1 records + run_key-only A/B + duplicate-key ONNX shadow rows
        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td)
            runs_dir = tmp_path / "runs"
            opus_rec: dict[str, Any] = {
                "schema_version": su.BENCH_RUN_SCHEMA,
                "producer": "gobench-suite-v1",
                "run_key": "iter26__opus-high__a4__r1",
                "candidate": "iter26",
                "arm": "opus-high",
                "model": "opus",
                "thinking": "high",
                "task_id": "a4",
                "task_name": "a4-validator-subtraction",
                "repeat": 1,
                "wall_s": 480.0,
                "telemetry": {"total_cost_usd": 1.8, "gate_blocks": 0, "guard_fires": 0},
                "det": {
                    "mode": "refactor",
                    "commits": 1,
                    "clean_tree": True,
                    "exit_code": 0,
                    "complete": True,
                    "passed": True,
                    "gates": _base_gates(True),
                    "combined_delta": {"production_lines": 40, "total_cognitive": -50, "total_cyclomatic": 6, "hotspot_count": -3},
                    "coverage_efficiency": {
                        "total_diff_blocks": 80,
                        "covered_diff_blocks": 78,
                        "total_cog2_diff_blocks": 70,
                        "covered_cog2_diff_blocks": 68,
                        "added_test_lines": 24,
                        "touched_test_covered_diff_blocks": 40,
                        "profiled_subtests": 20,
                        "same_layer_subsumed": [],
                        "intra_table_subsumed_count": 0,
                        "cross_layer_upward_bloat": [],
                    },
                    "hygiene_findings": [],
                    "blocking_rule_findings": [],
                    "similarity_advisories": [],
                },
                "judge": {
                    "behavioral_fidelity": 2,
                    "boundary_ownership": 2,
                    "abstraction_restraint": 2,
                    "api_ergonomics": 2,
                    "test_quality": 1,
                    "minimalism_hygiene": 1,
                    "total": 10.0,
                    "defect_flags": [],
                },
            }
            for rep, j_tot in ((1, 8.5), (2, 9.0)):
                cand_rec = {
                    **opus_rec,
                    "run_key": f"iter39__haiku-med__a4__r{rep}",
                    "candidate": "iter39",
                    "arm": "haiku-med",
                    "model": "haiku",
                    "thinking": "medium",
                    "repeat": rep,
                    "wall_s": 420.0 + rep * 15,
                    "telemetry": {"total_cost_usd": 0.55, "gate_blocks": 0, "guard_fires": 1},
                    "judge": {**opus_rec["judge"], "abstraction_restraint": 1.5, "total": j_tot},
                }
                _write_run_json(runs_dir / f"iter39/haiku-med/a4/r{rep}/result.json", cand_rec)
            failed_rec = {
                **opus_rec,
                "run_key": "iter39__luna-high__a4__r1",
                "candidate": "iter39",
                "arm": "luna-high",
                "model": "luna",
                "thinking": "high",
                "repeat": 1,
                "wall_s": 900.0,
                "det": {**opus_rec["det"], "commits": 0, "clean_tree": False, "complete": False, "passed": False, "gates": _base_gates(False)},
                "judge": {"total": 0, "defect_flags": ["empty_diff"]},
            }
            _write_run_json(runs_dir / "iter39/luna-high/a4/r1/result.json", failed_rec)
            _write_run_json(runs_dir / "iter26/opus-high/a4/r1/result.json", opus_rec)

            ab_payload = [
                {
                    "task_id": "a4",
                    "winner": "OPUS",
                    "cand_run": "iter39__haiku-med__a4__r2",
                    "opus_run": "iter26__opus-high__a4__r1",
                    "pass1_cand_first": {"cand_score": 72, "opus_score": 86, "reasons": ["deeper cut"]},
                    "pass2_opus_first": {"cand_score": 74, "opus_score": 88, "reasons": ["fewer helpers"]},
                }
            ]
            _write_run_json(runs_dir / "iter39/ab-haiku-med.json", ab_payload)

            shadow_path = runs_dir / "iter39/adjudicator-shadow.jsonl"
            onnx_row = {
                "key": "same-pair-hash",
                "rule": "dup-code:similar-struct",
                "file": "main.go",
                "line": 42,
                "originalSeverity": "advisory",
                "probabilities": {"sameDomainLogic": 0.011, "mergeNeedsModeFlag": 0.005, "crossesLayerBoundary": 0.999},
                "wouldAction": "suppress",
                "latencyMs": 31.5,
                "cached": False,
            }
            cached_row = {**onnx_row, "cached": True, "latencyMs": 28.0}
            shadow_path.write_text("\n".join(json.dumps(r) for r in (onnx_row, cached_row, cached_row)), encoding="utf-8")

            # Action
            dataset = ds.load_dataset([runs_dir])
            report = an.analyze(dataset, focus_candidate="iter39", baseline_candidates=["iter26"])
            out_dir = tmp_path / "out"
            figs = pl.render_all_figures(report.to_dict(), out_dir)

            # Assert
            by_rk = {r.meta.run_key: r for r in report.runs}
            self.assertIsNone(by_rk["iter39__haiku-med__a4__r1"].ab_margin)
            self.assertEqual(by_rk["iter39__haiku-med__a4__r2"].ab_margin, -14.0)
            self.assertEqual(len(dataset.onnx_unique_decisions), 1)
            self.assertEqual(dataset.onnx_unique_decisions[0].cache_hits, 2)
            self.assertEqual(len(figs), 10)
            expected_names = {
                "01_checkpoint_progress.png",
                "02_all_versions_history.png",
                "03_code_on_disk_vs_final_score.png",
                "04_complexity_and_branch_cuts.png",
                "05_test_coverage_and_lean_tests.png",
                "06_where_runs_spent_time.png",
                "07_how_runs_ended.png",
                "08_guard_fixes_and_rule_chains.png",
                "09_head_to_head_vs_opus.png",
                "10_thinking_effort_and_dup_filter.png",
            }
            self.assertEqual({fp.name for fp in figs}, expected_names)
            for fp in figs:
                self.assertTrue(fp.exists())
                self.assertGreater(fp.stat().st_size, 4000)

    def test_load_dataset_deduplicates_duplicate_run_keys_preferring_matching_dir(self) -> None:
        # Setup: same run_key copied into base-fixed and baseline-370bc8c directories
        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td)
            shared_run = {
                "run_key": "baseline-370bc8c__opus-high__a1__r1",
                "candidate": "baseline-370bc8c",
                "arm": "opus-high",
                "model": "opus",
                "thinking": "high",
                "task_id": "a1",
                "repeat": 1,
                "wall_s": 400.0,
                "det": {
                    "mode": "refactor",
                    "commits": 1,
                    "clean_tree": True,
                    "exit_code": 0,
                    "complete": True,
                    "passed": True,
                    "gates": _base_gates(True),
                    "combined_delta": {"production_lines": -10, "total_cognitive": -20, "total_cyclomatic": 2, "hotspot_count": -1},
                },
            }
            _write_run_json(tmp_path / "base-fixed/opus-high/a1/r1/result.json", shared_run)
            _write_run_json(tmp_path / "baseline-370bc8c/opus-high/a1/r1/result.json", shared_run)

            # Action
            dataset = ds.load_dataset([tmp_path])

            # Assert
            self.assertEqual(len(dataset.runs), 1)
            self.assertEqual(dataset.runs[0].identity.run_key, "baseline-370bc8c__opus-high__a1__r1")
            self.assertIn("baseline-370bc8c", dataset.runs[0].identity.source_path)

    def test_feature_mode_mass_negative_churn_penalizes_subtraction_efficiency(self) -> None:
        # Setup: clean additive feature vs unrequested mass refactor churn (-96 cog, -117 loc)
        gates = ds.GateFlags(True, True, True, True, True, True)
        cov = ds.CoverageCounts(60, 58, 40, 39, 30, 30, 8, 0, 0, 0, 120.0)
        clean_scope = ds.ScopeMetrics(
            "committed_head",
            gates,
            90.0,
            ds.ScopeDelta(50, 10, 12, 0),
            cov,
            0,
            0,
            0,
            [],
        )
        churn_scope = ds.ScopeMetrics(
            "committed_head",
            gates,
            90.0,
            ds.ScopeDelta(-117, -96, -87, -4),
            cov,
            0,
            0,
            0,
            [],
        )

        # Action
        clean_sig = an.compute_scope_signals(clean_scope, "feature")
        churn_sig = an.compute_scope_signals(churn_scope, "feature")

        # Assert
        self.assertIsNotNone(clean_sig)
        self.assertIsNotNone(churn_sig)
        assert clean_sig is not None and churn_sig is not None
        self.assertLess(churn_sig.subtraction_efficiency, clean_sig.subtraction_efficiency)
        self.assertLess(churn_sig.subtraction_efficiency, 25.0)
        self.assertGreaterEqual(clean_sig.subtraction_efficiency, 90.0)

    def test_plot_outcome_classifier_and_missing_metric_extraction(self) -> None:
        # Setup
        cases = (
            ("clean-commit", {"meta": {"stop_mode": "clean_commit", "complete": True}}, "clean"),
            ("premature-dirty-yield", {"meta": {"stop_mode": "premature_dirty_yield", "complete": False}}, "uncommitted"),
            ("timeout-passing-worktree", {"meta": {"stop_mode": "timeout_passing_worktree", "complete": False}}, "timeout"),
            ("committed-gate-fail", {"meta": {"stop_mode": "committed_gate_fail", "complete": False}}, "failed"),
            ("empty-no-edit", {"meta": {"stop_mode": "empty_no_edit", "complete": False}}, "failed"),
        )
        for case_id, run_dict, want_category in cases:
            with self.subTest(case=case_id):
                # Action & Assert
                self.assertEqual(pl.classify_run_outcome(run_dict), want_category)

        # Missing metrics must return None, never 0.0
        failed_missing: dict[str, Any] = {
            "meta": {"stop_mode": "empty_no_edit", "complete": False},
            "raw_delta": None,
            "advisory_count": None,
            "committed_signals": None,
            "worktree_signals": None,
        }
        for metric_key in ("neg_cognitive", "total_cyclomatic", "cog2_cov_pct", "tloc_per_covered_block", "advisory_count"):
            with self.subTest(case=f"missing-{metric_key}"):
                self.assertIsNone(pl._extract_panel_metric(failed_missing, metric_key))
        self.assertIsNone(pl._antislicing_coords(failed_missing))


if __name__ == "__main__":
    unittest.main()
