package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestAnalyzeDirHygieneAndDepth(t *testing.T) {
	dir := t.TempDir()
	prodSrc := `package sample

import (
	"fmt"
	"strings"
)

//nolint:gocyclo
func Deep(xs []string, ok bool) string {
	for _, x := range xs {
		if ok {
			if strings.HasPrefix(x, "a") {
				return helperUsed(x)
			}
		}
	}
	return fmt.Sprint(callbackRef)
}

func init() {}

func helperUsed(s string) string { return s }

func callbackRef() {}

func testOnlyHelper() int { return 42 }

func deadHelper() int { return 1 }

func deadRecursive(n int) int {
	if n <= 0 {
		return 0
	}
	return deadRecursive(n - 1)
}
`
	testSrc := `package sample

import "testing"

func TestSample(t *testing.T) {
	if testOnlyHelper() != 42 {
		t.Fatal("unexpected")
	}
	t.Run("skipped-case", func(t *testing.T) {
		t.Skip("needs integration env")
	})
}
`
	if err := os.WriteFile(filepath.Join(dir, "sample.go"), []byte(prodSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "sample_test.go"), []byte(testSrc), 0o644); err != nil {
		t.Fatal(err)
	}

	got, err := analyzeDir(dir, "", "", true)
	if err != nil {
		t.Fatalf("analyzeDir: %v", err)
	}

	if got.MaxNestingDepth != 3 {
		t.Errorf("MaxNestingDepth = %d, want 3", got.MaxNestingDepth)
	}
	if got.NolintCount != 1 || len(got.Nolints) != 1 || got.Nolints[0].File != "sample.go" {
		t.Errorf("Nolints = %+v, want 1 hit in sample.go", got.Nolints)
	}
	if got.TestSkipCount != 1 || len(got.TestSkips) != 1 || got.TestSkips[0].Text != "Skip" {
		t.Errorf("TestSkips = %+v, want 1 Skip hit", got.TestSkips)
	}
	wantImports := []string{"fmt", "strings"}
	if !slices.Equal(got.PackageImports["."], wantImports) {
		t.Errorf("PackageImports[\".\"] = %v, want %v", got.PackageImports["."], wantImports)
	}
	gotDead := make([]string, len(got.DeadUnexported))
	for i, d := range got.DeadUnexported {
		gotDead[i] = d.Name
	}
	wantDead := []string{"deadHelper", "deadRecursive"}
	if !slices.Equal(gotDead, wantDead) {
		t.Errorf("DeadUnexported = %v, want %v", gotDead, wantDead)
	}

	byName := make(map[string]FuncMetric, len(got.Functions))
	for _, fn := range got.Functions {
		byName[fn.Name] = fn
	}
	deep := byName["Deep"]
	if deep.MaxDepth != 3 || deep.Callees != 1 || deep.CallDepth != 1 {
		t.Errorf("Deep metric = (depth=%d callees=%d callDepth=%d), want (3, 1, 1)", deep.MaxDepth, deep.Callees, deep.CallDepth)
	}
}
