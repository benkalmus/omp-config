import argparse
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tools.gobench.suite import (
    aggregate_swapped_verdict,
    cmd_compare,
    compare_pair,
    objective_facts_for_judge,
    read_run_diff,
    run_timed_out,
)


class TestGoBenchSuite(unittest.TestCase):
    def test_aggregate_swapped_verdict_eliminates_position_bias(self):
        # Mid wins both orders (A in pass1, B in pass2) -> MID_WIN
        self.assertEqual(aggregate_swapped_verdict("A", "B"), "MID_WIN")
        # Frontier wins both orders (B in pass1, A in pass2) -> FRONTIER_WIN
        self.assertEqual(aggregate_swapped_verdict("B", "A"), "FRONTIER_WIN")
        # Position bias (always picks A regardless of content) -> TIE
        self.assertEqual(aggregate_swapped_verdict("A", "A"), "TIE")
        # Position bias (always picks B regardless of content) -> TIE
        self.assertEqual(aggregate_swapped_verdict("B", "B"), "TIE")
        # Consistent win + tie -> clear winner
        self.assertEqual(aggregate_swapped_verdict("A", "TIE"), "MID_WIN")
        self.assertEqual(aggregate_swapped_verdict("TIE", "A"), "FRONTIER_WIN")
        self.assertEqual(aggregate_swapped_verdict("TIE", "TIE"), "TIE")
        # Judge failures must surface as ERROR, never masquerade as parity TIE.
        self.assertEqual(aggregate_swapped_verdict("ERROR", "TIE"), "ERROR")
        self.assertEqual(aggregate_swapped_verdict("ERROR", "ERROR"), "ERROR")
        self.assertEqual(aggregate_swapped_verdict(None, "A"), "ERROR")

    def test_objective_facts_omits_soft_simplification_flag(self):
        det = {
            "gates": {"build_pass": True, "vet_pass": True, "test_pass": True, "coverage_pass": True, "simplification_pass": False},
            "coverage_total": 91.2,
            "base_coverage_total": 90.0,
            "commits": 1,
            "clean_tree": True,
            "hygiene_findings": [],
            "combined_delta": {"production_lines": -3, "total_cognitive": -20},
        }
        facts = objective_facts_for_judge(det)
        self.assertNotIn("simplification_pass", facts)
        self.assertTrue(facts["build_pass"])
        self.assertTrue(facts["test_pass"])
        self.assertEqual(facts["combined_delta"]["total_cognitive"], -20)

    def test_read_run_diff_prefers_dirty_snapshot_over_committed_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            (d / "candidate.diff").write_text("diff --git a/x.go b/x.go\n+committed\n")
            (d / "uncommitted.diff").write_text("Binary files /dev/null and b/tools/astcheck/astcheck differ\n")
            self.assertIn("+committed", read_run_diff(d))
            (d / "working_tree.diff").write_text("diff --git a/x.go b/x.go\n+committed\n+uncommitted\n")
            self.assertIn("+uncommitted", read_run_diff(d))

    def test_cmd_compare_excludes_timed_out_pairs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            spec = root / "spec.md"
            spec.write_text("# Spec\n", encoding="utf-8")
            cfg_path = root / "cfg.json"
            cfg_path.write_text(json.dumps({"tasks": {"t1": {"spec": str(spec)}, "t2": {"spec": str(spec)}}}), encoding="utf-8")
            for tid, fr_exit in (("t1", 0), ("t2", 124)):
                for arm, exit_code in (("haiku", 0), ("opus", fr_exit)):
                    rdir = root / "runs" / "cand" / arm / tid / "r1"
                    rdir.mkdir(parents=True)
                    (rdir / "candidate.diff").write_text("diff --git a/a.go b/a.go\n+ok\n", encoding="utf-8")
                    wall_s = 601.2 if (tid == "t2" and arm == "opus") else 320.0
                    (rdir / "result.json").write_text(
                        json.dumps({
                            "run_key": f"cand__{arm}__{tid}__r1",
                            "wall_s": wall_s,
                            "det": {"complete": exit_code == 0, "exit_code": 0, "gates": {}},
                        }),
                        encoding="utf-8",
                    )
            out_path = root / "ab.json"
            args = argparse.Namespace(
                config=str(cfg_path),
                mid_root=str(root),
                mid="cand",
                mid_arm="haiku",
                frontier_root=str(root),
                frontier="cand",
                frontier_arm="opus",
                tasks="t1,t2",
                judge_model="m",
                judge_thinking="high",
                judge_samples=2,
                max_time=600,
                out=str(out_path),
            )
            with mock.patch("tools.gobench.suite._invoke_blinded_ab", return_value={"winner": "TIE", "a_gaps": [], "b_gaps": []}) as mocked:
                cmd_compare(args)
            report = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertEqual([c["task_id"] for c in report["comparisons"]], ["t1"])
            self.assertEqual(len(report["excluded_pairs"]), 1)
            self.assertEqual(report["excluded_pairs"][0]["task_id"], "t2")
            self.assertEqual(report["excluded_pairs"][0]["reason"], "timeout_excluded")
            self.assertTrue(report["excluded_pairs"][0]["frontier_timed_out"])
            self.assertEqual(mocked.call_count, 4)

    def test_compare_pair_multi_sample_consensus_and_timeout_helper(self):
        self.assertTrue(run_timed_out({"det": {"exit_code": 124}}))
        self.assertTrue(run_timed_out({"det": {"complete": False}, "wall_s": 605, "max_time": 600}))
        self.assertFalse(run_timed_out({"det": {"complete": True, "exit_code": 0}, "wall_s": 400, "max_time": 600}))
        def fake_judge(_tid: str, _spec: str, pair_a: tuple[str, dict], _pair_b: tuple[str, dict], _cfg: tuple[str, str]):
            return {"winner": "A" if pair_a[0] == "d1" else "B", "a_gaps": [], "b_gaps": ["g1"]}

        with mock.patch("tools.gobench.suite._invoke_blinded_ab", side_effect=fake_judge):
            res = compare_pair("t1", "spec", ("d1", {}), ("d2", {}), judge_samples=2)
        self.assertEqual(res["verdict"], "MID_WIN")
        self.assertEqual(res["sample_verdicts"], ["MID_WIN", "MID_WIN"])


if __name__ == "__main__":
    unittest.main()
