package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
)

func runGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, out)
	}
}

func TestAnalyzeDiffAgainstGitHead(t *testing.T) {
	repo := t.TempDir()
	runGit(t, repo, "init")
	runGit(t, repo, "config", "user.email", "test@example.com")
	runGit(t, repo, "config", "user.name", "Test User")

	pkgDir := filepath.Join(repo, "pkg")
	if err := os.MkdirAll(pkgDir, 0o755); err != nil {
		t.Fatal(err)
	}

	baseProd := `package pkg

func Calc(x int) int {
	if x > 0 {
		return x
	}
	return 0
}
`
	baseTest := `package pkg

import "testing"

func TestCalc(t *testing.T) {
	if Calc(1) != 1 {
		t.Fatal("bad")
	}
}
`
	if err := os.WriteFile(filepath.Join(pkgDir, "calc.go"), []byte(baseProd), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "calc_test.go"), []byte(baseTest), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "base")

	// Modify working tree: add import, nolint, dead helper, deeper nesting, and t.Skip.
	afterProd := `package pkg

import "fmt"

//nolint:revive
func Calc(x int) int {
	if x > 0 {
		if x > 10 {
			return len(fmt.Sprint(x))
		}
		return x
	}
	return 0
}

func leftoverDead() int { return 9 }
`
	afterTest := `package pkg

import "testing"

func TestCalc(t *testing.T) {
	t.Skip("temporarily disabled")
}
`
	if err := os.WriteFile(filepath.Join(pkgDir, "calc.go"), []byte(afterProd), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "calc_test.go"), []byte(afterTest), 0o644); err != nil {
		t.Fatal(err)
	}

	diff, err := analyzeWorktreeDiff(pkgDir, "HEAD", "", "", true)
	if err != nil {
		t.Fatalf("analyzeWorktreeDiff: %v", err)
	}

	if diff.Delta.FuncCount != 1 {
		t.Errorf("Delta.FuncCount = %d, want 1", diff.Delta.FuncCount)
	}
	if diff.Delta.MaxNestingDepth != 1 {
		t.Errorf("Delta.MaxNestingDepth = %d, want 1", diff.Delta.MaxNestingDepth)
	}
	if diff.Delta.NolintCount != 1 || len(diff.AddedNolints) != 1 {
		t.Errorf("AddedNolints = %+v (delta=%d), want 1", diff.AddedNolints, diff.Delta.NolintCount)
	}
	if diff.Delta.TestSkipCount != 1 || len(diff.AddedTestSkips) != 1 {
		t.Errorf("AddedTestSkips = %+v (delta=%d), want 1", diff.AddedTestSkips, diff.Delta.TestSkipCount)
	}
	if diff.Delta.DeadUnexportedCount != 1 || len(diff.AddedDeadUnexported) != 1 || diff.AddedDeadUnexported[0].Name != "leftoverDead" {
		t.Errorf("AddedDeadUnexported = %+v, want [leftoverDead]", diff.AddedDeadUnexported)
	}
	if !slices.Equal(diff.AddedImports["."], []string{"fmt"}) {
		t.Errorf("AddedImports = %+v, want {\".\": [\"fmt\"]}", diff.AddedImports)
	}
	if len(diff.Functions.Added) != 1 || diff.Functions.Added[0].Name != "leftoverDead" {
		t.Errorf("Functions.Added = %+v, want [leftoverDead]", diff.Functions.Added)
	}
	if len(diff.Functions.Changed) != 1 || diff.Functions.Changed[0].Key != "calc.go:Calc" {
		t.Errorf("Functions.Changed = %+v, want [calc.go:Calc]", diff.Functions.Changed)
	}
	if diff.Functions.Changed[0].Deltas["max_depth"] != 1 {
		t.Errorf("Calc max_depth delta = %d, want 1", diff.Functions.Changed[0].Deltas["max_depth"])
	}

	// Repo-root diff must resolve HEAD:file.go (with colon, not slash).
	rootDiff, err := analyzeWorktreeDiff(repo, "HEAD", "", "", false)
	if err != nil {
		t.Fatalf("analyzeWorktreeDiff at repo root: %v", err)
	}
	if rootDiff.Delta.FuncCount != 1 {
		t.Errorf("repo-root Delta.FuncCount = %d, want 1", rootDiff.Delta.FuncCount)
	}

	// Invalid revision must fail hard instead of silently returning an empty base.
	if _, err := analyzeWorktreeDiff(pkgDir, "no-such-revision-xyz", "", "", true); err == nil {
		t.Fatal("analyzeWorktreeDiff with invalid revision succeeded, want error")
	}

	// Brand-new package directory absent in HEAD succeeds with empty base.
	newPkgDir := filepath.Join(repo, "newpkg")
	if err := os.MkdirAll(newPkgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(newPkgDir, "new.go"), []byte("package newpkg\n\nfunc Hello() {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	newPkgDiff, err := analyzeWorktreeDiff(newPkgDir, "HEAD", "", "", true)
	if err != nil {
		t.Fatalf("analyzeWorktreeDiff on new package: %v", err)
	}
	if newPkgDiff.Before.FuncCount != 0 || newPkgDiff.After.FuncCount != 1 || newPkgDiff.Delta.FuncCount != 1 {
		t.Errorf("new package counts = before:%d after:%d delta:%d, want 0/1/1", newPkgDiff.Before.FuncCount, newPkgDiff.After.FuncCount, newPkgDiff.Delta.FuncCount)
	}
}

func TestAnalyzeDiffStagedDivergence(t *testing.T) {
	repo := t.TempDir()
	runGit(t, repo, "init")
	runGit(t, repo, "config", "user.email", "test@example.com")
	runGit(t, repo, "config", "user.name", "Test User")

	pkgDir := filepath.Join(repo, "pkg")
	if err := os.MkdirAll(pkgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	cleanSrc := "package pkg\n\nfunc Ok(x int) int { return x }\n"
	badSrc := "package pkg\n\n//nolint:revive\nfunc Ok(x int) int { return x }\n\nfunc deadStaged() int { return 1 }\n"
	filePath := filepath.Join(pkgDir, "ok.go")
	if err := os.WriteFile(filePath, []byte(cleanSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "base")

	// Direction 1: bad version staged, clean version in working tree -> -staged MUST catch bad version.
	if err := os.WriteFile(filePath, []byte(badSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "pkg/ok.go")
	if err := os.WriteFile(filePath, []byte(cleanSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	stagedBad, err := analyzeStagedDiff(pkgDir, "HEAD", "", "", true)
	if err != nil {
		t.Fatalf("analyzeStagedDiff bad: %v", err)
	}
	if len(stagedBad.AddedNolints) != 1 || len(stagedBad.AddedDeadUnexported) != 1 {
		t.Errorf("staged bad missed: nolints=%+v dead=%+v", stagedBad.AddedNolints, stagedBad.AddedDeadUnexported)
	}

	// Direction 2: clean version staged, bad version only in working tree -> -staged MUST see clean index.
	runGit(t, repo, "add", "pkg/ok.go")
	if err := os.WriteFile(filePath, []byte(badSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	stagedClean, err := analyzeStagedDiff(pkgDir, "HEAD", "", "", true)
	if err != nil {
		t.Fatalf("analyzeStagedDiff clean: %v", err)
	}
	if len(stagedClean.AddedNolints) != 0 || len(stagedClean.AddedDeadUnexported) != 0 {
		t.Errorf("staged clean falsely flagged unstaged worktree: nolints=%+v dead=%+v", stagedClean.AddedNolints, stagedClean.AddedDeadUnexported)
	}
}

func TestShouldAnalyzeRelPathSkipsExternalDeps(t *testing.T) {
	tests := []struct {
		name     string
		relPath  string
		wantKeep bool
	}{
		{
			name:     "keeps-project-go-file",
			relPath:  "pkg/service/run.go",
			wantKeep: true,
		},
		{
			name:     "skips-third-party-go-file",
			relPath:  "third_party/lib/a.go",
			wantKeep: false,
		},
		{
			name:     "skips-site-packages-go-file",
			relPath:  "site-packages/mod/a.go",
			wantKeep: false,
		},
		{
			name:     "skips-vendor-go-file",
			relPath:  "vendor/github.com/x/a.go",
			wantKeep: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := isIncludedGoPath(tt.relPath); got != tt.wantKeep {
				t.Fatalf("isIncludedGoPath(%q) = %v, want %v", tt.relPath, got, tt.wantKeep)
			}
		})
	}
}
