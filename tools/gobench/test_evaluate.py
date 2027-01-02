import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tools.gobench.evaluate import (
    evaluate_astcheck_gates,
    evaluate_revision,
    load_manifest,
    parse_go_test_config,
)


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


    def test_cross_package_combined_delta_and_optional_loc_growth(self):
        # Moving shared logic from pkgA (-18 LOC, -11 cog) into pkgB (+15 LOC, -9 cog) is a net win.
        ast_diff = {
            "available": True,
            "errors": {},
            "packages": {
                "pkgA": {"delta": {"production_lines": -18, "total_cognitive": -11, "total_cyclomatic": -6, "hotspot_count": -1}},
                "pkgB": {"delta": {"production_lines": 15, "total_cognitive": -9, "total_cyclomatic": 4, "hotspot_count": 0}},
            },
        }
        res = evaluate_astcheck_gates("refactor", ast_diff, ["pkgA", "pkgB"], ["pkgA", "pkgB"], require_loc_non_growth=True)
        self.assertTrue(res["simplification_pass"])
        self.assertEqual(res["combined_delta"]["production_lines"], -3)
        self.assertEqual(res["combined_delta"]["total_cognitive"], -20)

        # Hotspot-flattening refactor (+41 LOC, -38 cog, -3 hotspots) passes when require_loc_non_growth=False.
        flatten_diff = {
            "available": True,
            "errors": {},
            "packages": {
                "validator": {"delta": {"production_lines": 41, "total_cognitive": -38, "total_cyclomatic": 14, "hotspot_count": -3}},
            },
        }
        strict_loc = evaluate_astcheck_gates("refactor", flatten_diff, ["validator"], ["validator"], require_loc_non_growth=True)
        self.assertFalse(strict_loc["simplification_pass"])
        cog_only = evaluate_astcheck_gates("refactor", flatten_diff, ["validator"], ["validator"], require_loc_non_growth=False)
        self.assertTrue(cog_only["simplification_pass"])

    def test_parse_go_test_config_and_manifest_skip_propagation(self):
        cfg = parse_go_test_config([
            "go", "test", "-race", "-count=1", "-tags", "integration",
            "-skip=^TestBackupJob$", "-short", "-timeout=30s",
            "-coverprofile=coverage.out", "./pkg/...",
        ])
        self.assertEqual(cfg.compile_flags, ("-tags", "integration"))
        self.assertEqual(cfg.run_flags, ("-skip=^TestBackupJob$", "-short", "-timeout=30s"))
        self.assertEqual(cfg.pkgs, ("./pkg/...",))
        self.assertEqual(
            cfg.binary_run_flags(),
            ["-test.skip=^TestBackupJob$", "-test.short", "-test.timeout=30s"],
        )

        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            self._init_go_repo(repo)
            pkg = repo / "pkg"
            pkg.mkdir(exist_ok=True)
            (pkg / "calc.go").write_text("package pkg\n\nfunc Calc(x int) int {\n\tif x > 0 {\n\t\treturn x\n\t}\n\treturn 0\n}\n")
            (pkg / "calc_test.go").write_text(
                'package pkg\n\nimport "testing"\n\n'
                'func TestCalc(t *testing.T) { if Calc(2) != 2 { t.Fatal("bad") } }\n'
                'func TestNeedsDB(t *testing.T) { panic("POSTGRES_URL missing") }\n'
            )
            run_git(repo, "add", ".")
            run_git(repo, "commit", "-m", "base")
            base_sha = subprocess.check_output(["git", "-C", str(repo), "rev-parse", "HEAD"], text=True).strip()

            (pkg / "calc.go").write_text(
                "package pkg\n\nfunc Calc(x int) int {\n\tif x > 10 {\n\t\treturn 10\n\t}\n\tif x > 0 {\n\t\treturn x\n\t}\n\treturn 0\n}\n"
            )
            (pkg / "calc_test.go").write_text(
                'package pkg\n\nimport "testing"\n\n'
                'func TestCalc(t *testing.T) { if Calc(20) != 10 || Calc(2) != 2 { t.Fatal("bad") } }\n'
                'func TestNeedsDB(t *testing.T) { panic("POSTGRES_URL missing") }\n'
            )
            run_git(repo, "add", ".")
            run_git(repo, "commit", "-m", "clamp")

            manifest = {
                "name": "skip-flag-check",
                "mode": "feature",
                "base_sha": base_sha,
                "target_packages": ["pkg"],
                "core_packages": ["pkg"],
                "astcheck_roots": {},
                "protected_files": [],
                "max_coverage_drop_pts": 1.0,
                "commands": {
                    "build": ["go", "build", "./..."],
                    "vet": ["go", "vet", "./..."],
                    "lint": [],
                    "test": ["go", "test", "-race", "-count=1", "-skip=^TestNeedsDB$", "-coverprofile=coverage.out", "./pkg/..."],
                },
            }
            res = evaluate_revision(repo, manifest, head_rev="HEAD")
            self.assertTrue(res["gates"]["test_pass"])
            self.assertGreater(res["coverage_efficiency"].get("covered_diff_blocks", 0), 0)


if __name__ == "__main__":
    unittest.main()
