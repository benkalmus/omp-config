import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tools.gobench.suite import (
    aggregate_swapped_verdict,
    objective_facts_for_judge,
    read_run_diff,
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
            self.assertIn("+committed", read_run_diff(d))
            (d / "working_tree.diff").write_text("diff --git a/x.go b/x.go\n+committed\n+uncommitted\n")
            self.assertIn("+uncommitted", read_run_diff(d))


if __name__ == "__main__":
    unittest.main()
