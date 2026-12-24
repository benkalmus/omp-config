import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from evaluate import evaluate_revision, load_manifest


def run_git(repo, *args):
    subprocess.run(["git", "-C", str(repo), *args], check=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)


class TestGoBenchEvaluate(unittest.TestCase):
    def _init_go_repo(self, root):
        run_git(root, "init")
        run_git(root, "config", "user.email", "test@example.com")
        run_git(root, "config", "user.name", "Test")
        (root / "go.mod").write_text("module example.com/sample\n\ngo 1.22\n")
        pkg = root / "pkg"
        pkg.mkdir()
        (pkg / "calc.go").write_text(
            "package pkg\n\n"
            "func Calc(x int) int {\n"
            "\tif x > 0 {\n"
            "\t\tif x > 10 {\n"
            "\t\t\treturn x * 2\n"
            "\t\t}\n"
            "\t\treturn x\n"
            "\t}\n"
            "\treturn 0\n"
            "}\n"
        )
        (pkg / "calc_test.go").write_text(
            "package pkg\n\n"
            "import \"testing\"\n\n"
            "func TestCalc(t *testing.T) {\n"
            "\tif Calc(12) != 24 || Calc(3) != 3 || Calc(-1) != 0 {\n"
            "\t\tt.Fatal(\"unexpected\")\n"
            "\t}\n"
            "}\n"
        )
        (root / "protected.json").write_text("{}\n")
        run_git(root, "add", ".")
        run_git(root, "commit", "-m", "base")
        return subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()

    def test_refactor_mode_passes_on_real_reduction_and_fails_on_growth_or_protected_edit(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            base_sha = self._init_go_repo(repo)

            # Commit 1: genuine simplification (fewer lines + lower cognitive complexity)
            (repo / "pkg" / "calc.go").write_text(
                "package pkg\n\n"
                "func Calc(x int) int {\n"
                "\tif x <= 0 {\n"
                "\t\treturn 0\n"
                "\t}\n"
                "\tif x > 10 {\n"
                "\t\treturn x * 2\n"
                "\t}\n"
                "\treturn x\n"
                "}\n"
            )
            run_git(repo, "add", ".")
            run_git(repo, "commit", "-m", "simplify")

            manifest_path = Path(tmp) / "manifest.json"
            manifest_path.write_text(json.dumps({
                "name": "sample-refactor",
                "base_sha": base_sha,
                "mode": "refactor",
                "target_packages": ["pkg"],
                "core_packages": ["pkg"],
                "protected_files": ["protected.json"],
            }))
            manifest = load_manifest(manifest_path)

            good = evaluate_revision(repo, manifest, head_rev="HEAD")
            self.assertTrue(good["passed"], good)
            self.assertTrue(good["gates"]["simplification_pass"])
            self.assertEqual(good["hygiene_findings"], [])

            # Commit 2: add dead helper + nolint + touch protected file -> fails refactor + protected gate
            (repo / "pkg" / "calc.go").write_text(
                "package pkg\n\n"
                "//nolint:gocyclo\n"
                "func Calc(x int) int {\n"
                "\tif x > 0 {\n"
                "\t\tif x > 10 {\n"
                "\t\t\tif x > 100 {\n"
                "\t\t\t\treturn x * 2\n"
                "\t\t\t}\n"
                "\t\t\treturn x * 2\n"
                "\t\t}\n"
                "\t\treturn x\n"
                "\t}\n"
                "\treturn 0\n"
                "}\n\n"
                "func deadHelper() int { return 1 }\n"
            )
            (repo / "protected.json").write_text("{\"edited\":true}\n")
            run_git(repo, "add", ".")
            run_git(repo, "commit", "-m", "regress")

            bad = evaluate_revision(repo, manifest, head_rev="HEAD")
            self.assertFalse(bad["passed"])
            self.assertFalse(bad["gates"]["simplification_pass"])
            self.assertFalse(bad["gates"]["protected_files_untouched"])
            self.assertEqual(bad["protected_touched"], ["protected.json"])
            self.assertTrue(any("nolint" in f for f in bad["hygiene_findings"]))
            self.assertTrue(any("deadHelper" in f for f in bad["hygiene_findings"]))

            # Same commit in feature mode does NOT fail simplification_pass (still reports hygiene + protected file)
            feature_manifest = dict(manifest, mode="feature")
            feat = evaluate_revision(repo, feature_manifest, head_rev="HEAD")
            self.assertTrue(feat["gates"]["simplification_pass"])
            self.assertTrue(feat["gates"]["astcheck_pass"])
            self.assertFalse(feat["gates"]["protected_files_untouched"])
            self.assertIsNotNone(feat["base_coverage_total"])
            self.assertFalse(feat["gates"]["coverage_pass"])

            # Missing requested astcheck root must fail astcheck_pass even in feature mode
            bad_root_manifest = dict(feature_manifest, astcheck_roots={"pkg": ["NonExistentRoot"]})
            bad_root = evaluate_revision(repo, bad_root_manifest, head_rev="HEAD")
            self.assertFalse(bad_root["gates"]["astcheck_pass"])
            self.assertFalse(bad_root["passed"])


if __name__ == "__main__":
    unittest.main()
