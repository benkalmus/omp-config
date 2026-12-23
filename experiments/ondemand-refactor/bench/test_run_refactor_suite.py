#!/usr/bin/env python3
"""Unit tests for experiments/ondemand-refactor/bench/run_refactor_suite.py."""

import json
import tempfile
import unittest
from pathlib import Path

import run_refactor_suite as rfs


def pkg(loc, cog, cyc=10, funcs=5):
    return {"prodCodeLOC": loc, "cognitiveTotal": cog, "cyclomaticTotal": cyc, "prodFuncs": funcs}


def full_pkg(loc, cog, cyc, funcs, cog_max=4, cyc_max=3, test_loc=10, test_funcs=2):
    return {
        "prodCodeLOC": loc,
        "testCodeLOC": test_loc,
        "prodFuncs": funcs,
        "testFuncs": test_funcs,
        "cognitiveTotal": cog,
        "cognitiveMax": cog_max,
        "cyclomaticTotal": cyc,
        "cyclomaticMax": cyc_max,
        "prodImporters": [],
        "testImporters": [],
    }


def astcheck_pkg(func_count=2, max_cognitive=5, total_cognitive=7, max_cyclomatic=4, total_cyclomatic=8, max_entry_call_depth=3):
    return {
        "production_files": 1,
        "test_files": 1,
        "production_lines": 20,
        "test_lines": 5,
        "func_count": func_count,
        "max_cyclomatic": max_cyclomatic,
        "total_cyclomatic": total_cyclomatic,
        "max_cognitive": max_cognitive,
        "total_cognitive": total_cognitive,
        "max_entry_call_depth": max_entry_call_depth,
        "max_params": 3,
        "func_param_count": 0,
        "func_field_count": 0,
        "closure_count": 0,
        "pass_through_count": 0,
        "single_use_struct_count": 0,
    }


def repo_fn(key, package, cyclomatic=2, cognitive=1, max_depth=1, body_lines=5, callees=0, call_depth=1):
    return {
        "key": key,
        "package": package,
        "file": "x.go",
        "line": 1,
        "cyclomatic": cyclomatic,
        "cognitive": cognitive,
        "maxDepth": max_depth,
        "bodyLines": body_lines,
        "callees": callees,
        "callDepth": call_depth,
    }


class CoverageTests(unittest.TestCase):
    def test_coverage_loss_limit_boundary(self):
        self.assertTrue(rfs.coverage_passes(75.3, 77.3))
        self.assertFalse(rfs.coverage_passes(75.29, 77.3))
        self.assertTrue(rfs.coverage_passes(78.0, 77.3))
        self.assertFalse(rfs.coverage_passes(None, 77.3))
        self.assertFalse(rfs.coverage_passes(77.3, None))


class SimplificationTests(unittest.TestCase):
    def setUp(self):
        self.before = {
            "packages": {
                "internal/types": pkg(100, 20),
                "internal/matcher/compare": pkg(50, 10),
                "internal/store": pkg(80, 15),
            }
        }

    def after(self, **changes):
        packages = dict(self.before["packages"])
        for name, values in changes.items():
            packages[name] = values
        return {"packages": packages}

    def test_core_reduction_passes(self):
        after = self.after(**{"internal/types": pkg(90, 18)})
        self.assertTrue(rfs.simplification_passes(
            self.before, after,
            ["internal/types", "internal/matcher/compare", "internal/store"],
            ["internal/types", "internal/matcher/compare"],
            True,
        ))

    def test_growth_in_target_fails(self):
        after = self.after(**{"internal/store": pkg(81, 15)})
        self.assertFalse(rfs.simplification_passes(
            self.before, after,
            ["internal/types", "internal/matcher/compare", "internal/store"],
            ["internal/types", "internal/matcher/compare"],
            True,
        ))

    def test_store_only_reduction_is_not_core_reduction(self):
        after = self.after(**{"internal/store": pkg(70, 12)})
        self.assertFalse(rfs.simplification_passes(
            self.before, after,
            ["internal/types", "internal/matcher/compare", "internal/store"],
            ["internal/types", "internal/matcher/compare"],
            True,
        ))

    def test_metrics_check_failure_blocks_simplification(self):
        after = self.after(**{"internal/types": pkg(90, 18)})
        self.assertFalse(rfs.simplification_passes(
            self.before, after,
            ["internal/types", "internal/matcher/compare", "internal/store"],
            ["internal/types", "internal/matcher/compare"],
            False,
        ))


class ModelAllowlistTests(unittest.TestCase):
    def test_accepts_only_candidate_model_name(self):
        self.assertTrue(rfs.model_allowlist(
            {"qwen4-35b-a3b-balanced": 10}, "llama-cpp/qwen4-35b-a3b-balanced",
        ))
        self.assertTrue(rfs.model_allowlist(
            {"llama-cpp/qwen4-35b-a3b-balanced": 10}, "llama-cpp/qwen4-35b-a3b-balanced",
        ))

    def test_rejects_paid_or_extra_models_and_empty(self):
        self.assertFalse(rfs.model_allowlist(
            {"qwen4-35b-a3b-balanced": 10, "gpt-6.1-terra-1m": 1}, "llama-cpp/qwen4-35b-a3b-balanced",
        ))
        self.assertFalse(rfs.model_allowlist({}, "llama-cpp/qwen4-35b-a3b-balanced"))


class TelemetryTests(unittest.TestCase):
    def test_parses_local_usage_and_cost(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "sessions" / "s.jsonl"
            p.parent.mkdir(parents=True)
            p.write_text("\n".join([
                json.dumps({"message": {"role": "assistant", "model": "qwen4-35b-a3b-balanced", "usage": {"input": 10, "output": 5, "cacheRead": 1, "cacheWrite": 0}}}),
                json.dumps({"message": {"role": "user", "content": "hi"}}),
                json.dumps({"message": {"role": "assistant", "model": "qwen4-35b-a3b-balanced", "usage": {"input": 20, "output": 10, "cost": {"total": 0.0}}}}),
            ]) + "\n")
            tel = rfs.parse_session_telemetry(p.parent)
            self.assertEqual(tel["primary_turns"], 2)
            self.assertEqual(tel["total_tokens"], 46)
            self.assertEqual(tel["total_cost_usd"], 0.0)
            self.assertFalse(tel["paid_usage"])
            self.assertEqual(tel["models_used"], {"qwen4-35b-a3b-balanced": 2})


class JudgeModelTests(unittest.TestCase):
    def test_only_deepseek_v41_1214_is_allowed(self):
        self.assertTrue(rfs.judge_model_allowed("openrouter/deepseek/deepseek-v4.1-flash-1214"))
        self.assertFalse(rfs.judge_model_allowed("openrouter/deepseek/deepseek-v4.1-flash-1217"))
        self.assertFalse(rfs.judge_model_allowed("github-copilot/claude-opus-5.5-1m"))


class CompositeTests(unittest.TestCase):
    def test_incomplete_run_is_capped_below_complete_floor(self):
        self.assertLessEqual(rfs.compute_composite({"total": 12}, False, 10.0, 1800), 25.0)
        self.assertGreater(rfs.compute_composite({"total": 9}, True, 600.0, 1800), 25.0)
        self.assertGreater(
            rfs.compute_composite({"total": 9}, True, 300.0, 1800),
            rfs.compute_composite({"total": 9}, True, 1500.0, 1800),
        )


class MetricSnapshotTests(unittest.TestCase):
    def test_build_snapshot_preserves_maxima_and_functions(self):
        snapshot = rfs.build_repo_metric_snapshot(
            [{"dir": "internal/types", "prodCodeLOC": 100, "testCodeLOC": 20, "prodFuncs": 2, "testFuncs": 1,
              "cognitiveTotal": 30, "cognitiveMax": 16, "cyclomaticTotal": 25, "cyclomaticMax": 11}],
            [repo_fn("internal/types.Foo", "internal/types", cyclomatic=11, cognitive=16)],
        )
        self.assertEqual(snapshot["packages"]["internal/types"]["cognitiveMax"], 16)
        self.assertEqual(snapshot["totals"]["cognitiveMax"], 16)
        self.assertEqual(snapshot["functions"]["internal/types.Foo"]["cognitive"], 16)

    def test_metric_deltas_include_maxima_and_test_metrics(self):
        before = {"packages": {"internal/types": full_pkg(100, 30, 25, 2, cog_max=16, cyc_max=11, test_loc=20, test_funcs=1)}}
        after = {"packages": {"internal/types": full_pkg(90, 28, 24, 2, cog_max=15, cyc_max=10, test_loc=30, test_funcs=3)}}
        delta = rfs.metric_deltas(before, after, ["internal/types"])["internal/types"]
        self.assertEqual(delta["prodCodeLOC"], -10)
        self.assertEqual(delta["cognitiveMax"], -1)
        self.assertEqual(delta["cyclomaticMax"], -1)
        self.assertEqual(delta["testCodeLOC"], 10)
        self.assertEqual(delta["testFuncs"], 2)

    def test_function_metric_diff_detects_add_remove_change_and_hotspots(self):
        before = {"functions": {
            "internal/types.Keep": repo_fn("internal/types.Keep", "internal/types", cognitive=16),
            "internal/types.Remove": repo_fn("internal/types.Remove", "internal/types"),
            "internal/types.Change": repo_fn("internal/types.Change", "internal/types", cognitive=1),
        }}
        after = {"functions": {
            "internal/types.Keep": repo_fn("internal/types.Keep", "internal/types", cognitive=16),
            "internal/types.Add": repo_fn("internal/types.Add", "internal/types"),
            "internal/types.Change": repo_fn("internal/types.Change", "internal/types", cognitive=4),
        }}
        diff = rfs.function_metric_diff(before, after, ["internal/types"])["internal/types"]
        self.assertEqual(diff["added_count"], 1)
        self.assertEqual(diff["removed_count"], 1)
        self.assertEqual(diff["changed_count"], 1)
        self.assertEqual(diff["changed"][0]["deltas"], {"cognitive": 3})
        self.assertEqual(diff["hotspot_before"], 1)
        self.assertEqual(diff["hotspot_after"], 1)


class AstcheckDeltaTests(unittest.TestCase):
    def test_astcheck_delta_reports_package_and_root_changes(self):
        before = {
            "available": True,
            "packages": {"internal/matcher/compare": astcheck_pkg(max_cognitive=24, total_cognitive=160)},
            "roots": {"internal/matcher/compare": [{"root": "MatchesGroup", "max_entry_call_depth": 5}]},
        }
        after = {
            "available": True,
            "packages": {"internal/matcher/compare": astcheck_pkg(max_cognitive=22, total_cognitive=158)},
            "roots": {"internal/matcher/compare": [{"root": "MatchesGroup", "max_entry_call_depth": 3}]},
        }
        delta = rfs.astcheck_delta(before, after, ["internal/matcher/compare"])["internal/matcher/compare"]
        self.assertEqual(delta["max_cognitive"], -2)
        self.assertEqual(delta["total_cognitive"], -2)
        self.assertEqual(delta["roots"][0]["max_entry_call_depth_delta"], -2)

    def test_normalize_astcheck_package_keeps_hygiene_fields(self):
        normalized = rfs.normalize_astcheck_package({
            "production_lines": 20,
            "max_cognitive": 27,
            "single_use_struct_count": 1,
            "functions": [{"file": "album.go", "name": "MatchesGroup", "line": 15, "lines": 16, "cyclomatic": 6, "cognitive": 5}],
        }, "internal/matcher/compare")
        self.assertEqual(normalized["package"], "internal/matcher/compare")
        self.assertEqual(normalized["max_cognitive"], 27)
        self.assertEqual(normalized["single_use_struct_count"], 1)
        self.assertEqual(normalized["functions"][0]["name"], "MatchesGroup")


class AcceptanceTests(unittest.TestCase):
    def test_normalize_judge_output_requires_all_acceptance_criteria(self):
        judge = rfs.normalize_judge_output({
            "behavioral_fidelity": 2,
            "boundary_ownership": 1,
            "abstraction_restraint": 2,
            "api_ergonomics": 2,
            "test_quality": 1,
            "minimalism_hygiene": 2,
            "acceptance": {
                "facet_codec_single_owner": True,
                "comparer_duplication_removed": False,
                "additional_weakness_named": True,
                "tests_verify_contract": True,
            },
        }, "types-matcher-simplification")
        self.assertEqual(judge["total"], 10)
        self.assertFalse(judge["acceptance_pass"])

    def test_acceptance_missing_criteria_fail(self):
        self.assertFalse(rfs.acceptance_pass({"acceptance": {"facet_codec_single_owner": True}}, "types-matcher-simplification"))

    def test_judge_prompt_includes_metric_report_and_acceptance(self):
        prompt = rfs.judge_prompt(
            "types-matcher-simplification", "spec", {"complete": True},
            {"repo_metrics_delta": {}}, "stat", "diff", "commits",
        )
        self.assertIn("## Metric Report", prompt)
        self.assertIn("comparer_duplication_removed", prompt)
        self.assertIn('"acceptance"', prompt)


if __name__ == "__main__":
    unittest.main()
