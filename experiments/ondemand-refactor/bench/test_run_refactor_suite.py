#!/usr/bin/env python3
"""Unit tests for experiments/ondemand-refactor/bench/run_refactor_suite.py."""

import json
import tempfile
import unittest
from pathlib import Path

import run_refactor_suite as rfs


def pkg(loc, cog, cyc=10, funcs=5):
    return {"prodCodeLOC": loc, "cognitiveTotal": cog, "cyclomaticTotal": cyc, "prodFuncs": funcs}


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


if __name__ == "__main__":
    unittest.main()
