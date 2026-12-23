#!/usr/bin/env python3
"""Regression tests for experiments/metis-tier/bench/run_tier_suite.py."""

import tempfile
import unittest
from pathlib import Path

import run_tier_suite as rts


class AstcheckSummaryTests(unittest.TestCase):
    def test_rejects_missing_astcheck_keys(self):
        rep = {"prod_lines": 100, "max_cyclomatic": 5}
        out = rts.summarize_ast(rep)
        self.assertIn("error", out)
        self.assertIn("production_lines", out["error"])

    def test_real_astcheck_before_after_line_reduction(self):
        with tempfile.TemporaryDirectory() as tmp:
            wt = Path(tmp)
            pkg = wt / "pkg"
            pkg.mkdir()
            go_file = pkg / "sample.go"

            go_file.write_text(
                "package pkg\n\n"
                "func Work(x int) int {\n"
                "\tif x < 0 {\n"
                "\t\treturn -x\n"
                "\t}\n"
                "\tif x == 0 {\n"
                "\t\treturn 1\n"
                "\t}\n"
                "\treturn x + 1\n"
                "}\n"
            )
            before = rts.summarize_ast(rts.run_astcheck_on_paths(wt, ["pkg/sample.go"]))
            self.assertNotIn("error", before)
            self.assertGreater(before["production_lines"], 5)

            go_file.write_text(
                "package pkg\n\n"
                "func Work(x int) int {\n"
                "\tif x < 0 {\n"
                "\t\treturn -x\n"
                "\t}\n"
                "\treturn x + 1\n"
                "}\n"
            )
            after = rts.summarize_ast(rts.run_astcheck_on_paths(wt, ["pkg/sample.go"]))
            self.assertNotIn("error", after)
            self.assertLess(after["production_lines"], before["production_lines"])

    def test_load_m5_efficiency_reads_real_saved_metrics(self):
        m5_metrics = rts.REPO_ROOT / "experiments/metis/runs/m5/t1-refactor/metrics.json"
        wall_s, cost_usd, total_tokens = rts.load_m5_efficiency(m5_metrics)
        self.assertGreater(wall_s, 100.0)
        self.assertGreater(cost_usd, 0.1)
        self.assertGreater(total_tokens, 100000)

    def test_round1_composite_caps_dirty_tree_and_line_growth(self):
        base_det = {
            "clean_tree": True,
            "line_reduction_pass": True,
            "test_pass": True,
            "vet_pass": True,
            "build_pass": True,
            "commits": 1,
            "ast_pass": True,
        }
        judge = {"total": 8, "defect_flags": []}
        good = rts.compute_round1_composite(base_det, judge, 200.0, 0.2)
        self.assertGreater(good, 70.0)

        dirty = dict(base_det, clean_tree=False)
        self.assertLessEqual(rts.compute_round1_composite(dirty, judge, 200.0, 0.2), 25.0)

        grew = dict(base_det, line_reduction_pass=False)
        self.assertLessEqual(rts.compute_round1_composite(grew, judge, 200.0, 0.2), 25.0)

    def test_parse_session_telemetry_preserves_long_advisor_notes(self):
        import json
        long_note = "A" * 650 + " TAIL_TOKEN"
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            adv_file = sdir / "__advisor.final.jsonl"
            rec = {
                "message": {
                    "role": "assistant",
                    "model": "claude-haiku-5.5-1m",
                    "usage": {"input": 10, "output": 20, "cost": {"total": 0.001}},
                    "content": [
                        {
                            "type": "toolCall",
                            "name": "advise",
                            "arguments": {"severity": "concern", "note": long_note},
                        }
                    ],
                }
            }
            adv_file.write_text(json.dumps(rec) + "\n")
            tel = rts.parse_session_telemetry(sdir)
            self.assertEqual(len(tel["actionable_advisor_notes"]), 1)
            self.assertEqual(tel["actionable_advisor_notes"][0]["note"], long_note)

    def test_compare_diffs_handles_zero_one_two_commits(self):
        import subprocess
        import compare_diffs as cd

        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            env = {
                "GIT_AUTHOR_NAME": "Test",
                "GIT_AUTHOR_EMAIL": "t@t",
                "GIT_COMMITTER_NAME": "Test",
                "GIT_COMMITTER_EMAIL": "t@t",
                "PATH": "/usr/bin:/bin:/opt/homebrew/bin",
            }
            subprocess.run(["git", "init"], cwd=repo, env=env, check=True, stdout=subprocess.PIPE)
            (repo / "a.txt").write_text("v0\n")
            subprocess.run(["git", "add", "a.txt"], cwd=repo, env=env, check=True)
            subprocess.run(["git", "commit", "-m", "base"], cwd=repo, env=env, check=True, stdout=subprocess.PIPE)
            base_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

            # 0 commits must raise ValueError
            with self.assertRaises(ValueError):
                cd.get_worktree_diff(repo, base_sha)

            # 1 commit returns v1 diff
            (repo / "a.txt").write_text("v1\n")
            subprocess.run(["git", "commit", "-am", "c1"], cwd=repo, env=env, check=True, stdout=subprocess.PIPE)
            _, d1 = cd.get_worktree_diff(repo, base_sha)
            self.assertIn("+v1", d1)

            # 2 commits includes both c1 and c2 changes from base_sha
            (repo / "b.txt").write_text("v2\n")
            subprocess.run(["git", "add", "b.txt"], cwd=repo, env=env, check=True)
            subprocess.run(["git", "commit", "-m", "c2"], cwd=repo, env=env, check=True, stdout=subprocess.PIPE)
            _, d2 = cd.get_worktree_diff(repo, base_sha)
            self.assertIn("+v1", d2)
            self.assertIn("+v2", d2)

    def test_set_advisor_model_scopes_to_preset_and_fails_hard(self):
        sample = (
            "modelRoles:\n"
            "  advisor: global-advisor\n"
            "modelPresets:\n"
            "  first-preset:\n"
            "    modelRoles:\n"
            "      default: m1\n"
            "  copilot-mid:\n"
            "    modelRoles:\n"
            "      default: terra\n"
            "      advisor: haiku\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            adir = Path(tmp)
            cfg = adir / "config.yml"
            cfg.write_text(sample)

            rts.set_advisor_model(adir, "copilot-mid", "terra:high")
            text = cfg.read_text()
            self.assertIn("  advisor: global-advisor\n", text)
            self.assertIn("      advisor: terra:high\n", text)

            with self.assertRaisesRegex(ValueError, "missing-preset"):
                rts.set_advisor_model(adir, "missing-preset", "terra:high")

            with self.assertRaisesRegex(ValueError, "first-preset"):
                rts.set_advisor_model(adir, "first-preset", "terra:high")

    def test_round2_ast_and_time_budget_gating(self):
        legacy_ctor = {
            "file": "mainsearch.go",
            "name": "legacyCtor",
            "cyclomatic": 4,
            "cognitive": 3,
            "param_count": 17,
            "exported": False,
            "pass_through": False,
        }
        prev_file = {
            "single_use_struct_count": 0,
            "pass_through_count": 0,
            "spaced_subtests": [],
            "functions": [legacy_ctor],
        }
        # Unchanged legacy 17-param ctor passes, but adding a new 7-param helper MUST fail (not masked by 17!)
        self.assertTrue(rts.eval_round2_target_ast(prev_file, prev_file, has_file_target=True))
        new_seven_param = {
            "file": "mainsearch.go",
            "name": "newHelper",
            "cyclomatic": 3,
            "cognitive": 2,
            "param_count": 7,
            "exported": False,
            "pass_through": False,
        }
        self.assertFalse(
            rts.eval_round2_target_ast(
                dict(prev_file, functions=[legacy_ctor, new_seven_param]),
                prev_file,
                has_file_target=True,
            )
        )

        # Package target: untouched legacy cyc=12 passes, but adding a new cyc=11 func MUST fail (not masked by 12!)
        legacy_complex = {
            "file": "legacy.go",
            "name": "Legacy",
            "cyclomatic": 12,
            "cognitive": 17,
            "param_count": 2,
            "exported": True,
            "pass_through": False,
        }
        prev_pkg = {
            "single_use_struct_count": 0,
            "pass_through_count": 0,
            "spaced_subtests": [],
            "functions": [legacy_complex],
        }
        self.assertTrue(rts.eval_round2_target_ast(prev_pkg, prev_pkg, has_file_target=False))
        new_cyc_11 = {
            "file": "preview.go",
            "name": "Preview",
            "cyclomatic": 11,
            "cognitive": 10,
            "param_count": 2,
            "exported": True,
            "pass_through": False,
        }
        self.assertFalse(
            rts.eval_round2_target_ast(
                dict(prev_pkg, functions=[legacy_complex, new_cyc_11]),
                prev_pkg,
                has_file_target=False,
            )
        )

        det_over = {
            "clean_tree": True,
            "test_pass": True,
            "vet_pass": True,
            "build_pass": True,
            "within_time_budget": False,
            "commits": 1,
            "ast_pass": True,
        }
        judge = {"total": 11, "defect_flags": [], "adversarial_caller_test": {"passed": True}, "adversarial_next_case_test": {"passed": True}}
        self.assertLessEqual(rts.compute_round2_composite(det_over, judge, 950.0, 0.5, 900), 25.0)


if __name__ == "__main__":
    unittest.main()
