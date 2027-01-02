package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestAnalyzeDir(t *testing.T) {
	tests := []struct {
		name                 string
		fixtureDir           string
		wantMaxCyclomatic    int
		wantMaxCognitive     int
		wantMaxEntryDepth    int
		wantPassThroughCount int
		wantFuncParamCount   int
		wantSpacedSubtests   int
	}{
		{
			name:                 "branching-complexity",
			fixtureDir:           "branching-complexity",
			wantMaxCyclomatic:    5,
			wantMaxCognitive:     7,
			wantMaxEntryDepth:    0,
			wantPassThroughCount: 0,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
		{
			name:                 "entry-call-depth-and-passthrough",
			fixtureDir:           "entry-call-depth-and-passthrough",
			wantMaxCyclomatic:    1,
			wantMaxCognitive:     0,
			wantMaxEntryDepth:    2,
			wantPassThroughCount: 1,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
		{
			name:                 "func-param-and-spaced-subtests",
			fixtureDir:           "func-param-and-spaced-subtests",
			wantMaxCyclomatic:    1,
			wantMaxCognitive:     0,
			wantMaxEntryDepth:    0,
			wantPassThroughCount: 0,
			wantFuncParamCount:   1,
			wantSpacedSubtests:   1,
		},
		{
			name:                 "method-chain-and-selector-import",
			fixtureDir:           "method-chain-and-selector-import",
			wantMaxCyclomatic:    1,
			wantMaxCognitive:     0,
			wantMaxEntryDepth:    2,
			wantPassThroughCount: 3,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
		{
			name:                 "package-scoped-entry-depth",
			fixtureDir:           "package-scoped-entry-depth",
			wantMaxCyclomatic:    1,
			wantMaxCognitive:     0,
			wantMaxEntryDepth:    3,
			wantPassThroughCount: 2,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
		{
			name:                 "cognitive-labeled-and-closures",
			fixtureDir:           "cognitive-labeled-and-closures",
			wantMaxCyclomatic:    6,
			wantMaxCognitive:     8,
			wantMaxEntryDepth:    0,
			wantPassThroughCount: 0,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
		{
			name:                 "cognitive-paren-and-not",
			fixtureDir:           "cognitive-paren-and-not",
			wantMaxCyclomatic:    5,
			wantMaxCognitive:     4,
			wantMaxEntryDepth:    0,
			wantPassThroughCount: 0,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
		{
			name:                 "pass-through-callers",
			fixtureDir:           "pass-through-callers",
			wantMaxCyclomatic:    1,
			wantMaxCognitive:     0,
			wantMaxEntryDepth:    2,
			wantPassThroughCount: 1,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := analyzeDir(filepath.Join("testdata", tt.fixtureDir), "", "", false)
			if err != nil {
				t.Fatalf("analyzeDir: %v", err)
			}

			if got.MaxCyclomatic != tt.wantMaxCyclomatic {
				t.Errorf("MaxCyclomatic = %d, want %d", got.MaxCyclomatic, tt.wantMaxCyclomatic)
			}
			if got.MaxCognitive != tt.wantMaxCognitive {
				t.Errorf("MaxCognitive = %d, want %d", got.MaxCognitive, tt.wantMaxCognitive)
			}
			if got.MaxEntryCallDepth != tt.wantMaxEntryDepth {
				t.Errorf("MaxEntryCallDepth = %d, want %d", got.MaxEntryCallDepth, tt.wantMaxEntryDepth)
			}
			if got.PassThroughCount != tt.wantPassThroughCount {
				t.Errorf("PassThroughCount = %d, want %d", got.PassThroughCount, tt.wantPassThroughCount)
			}
			if got.FuncParamCount != tt.wantFuncParamCount {
				t.Errorf("FuncParamCount = %d, want %d", got.FuncParamCount, tt.wantFuncParamCount)
			}
			if len(got.SpacedSubtests) != tt.wantSpacedSubtests {
				t.Errorf("len(SpacedSubtests) = %d, want %d", len(got.SpacedSubtests), tt.wantSpacedSubtests)
			}
		})
	}
}

func TestAnalyzeDirFiltered(t *testing.T) {
	dir := filepath.Join("testdata", "filtered")
	tests := []struct {
		name               string
		fileFilter         string
		wantFunctionNames  []string
		wantMaxCyclomatic  int
		wantMaxCognitive   int
		wantMaxEntryDepth  int
		wantSpacedSubtests int
	}{
		{
			name:               "filter-production-file",
			fileFilter:         "entry.go",
			wantFunctionNames:  []string{"Entry"},
			wantMaxCyclomatic:  1,
			wantMaxCognitive:   0,
			wantMaxEntryDepth:  3,
			wantSpacedSubtests: 0,
		},
		{
			name:               "filter-test-file",
			fileFilter:         "entry_test.go",
			wantFunctionNames:  nil,
			wantMaxCyclomatic:  0,
			wantMaxCognitive:   0,
			wantMaxEntryDepth:  3,
			wantSpacedSubtests: 1,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := analyzeDir(dir, tt.fileFilter, "", false)
			if err != nil {
				t.Fatalf("analyzeDir: %v", err)
			}

			gotNames := make([]string, 0, len(got.Functions))
			for _, fn := range got.Functions {
				gotNames = append(gotNames, fn.Name)
			}
			if !slices.Equal(gotNames, tt.wantFunctionNames) {
				t.Errorf("function names = %v, want %v", gotNames, tt.wantFunctionNames)
			}
			if got.MaxCyclomatic != tt.wantMaxCyclomatic {
				t.Errorf("MaxCyclomatic = %d, want %d", got.MaxCyclomatic, tt.wantMaxCyclomatic)
			}
			if got.MaxCognitive != tt.wantMaxCognitive {
				t.Errorf("MaxCognitive = %d, want %d", got.MaxCognitive, tt.wantMaxCognitive)
			}
			if got.MaxEntryCallDepth != tt.wantMaxEntryDepth {
				t.Errorf("MaxEntryCallDepth = %d, want %d", got.MaxEntryCallDepth, tt.wantMaxEntryDepth)
			}
			if len(got.SpacedSubtests) != tt.wantSpacedSubtests {
				t.Errorf("len(SpacedSubtests) = %d, want %d", len(got.SpacedSubtests), tt.wantSpacedSubtests)
			}
		})
	}
}

func TestAnalyzeDirFixtures(t *testing.T) {
	shimDir := t.TempDir()
	shimSrc := "package p\n\nfunc Old(x int) int {\n\treturn New(x, 0)\n}\n\nfunc New(x, y int) int {\n\treturn x + y\n}\n"
	if err := os.WriteFile(filepath.Join(shimDir, "shim.go"), []byte(shimSrc), 0o644); err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name              string
		dir               string
		wantFuncs         int
		wantFirstFunc     string
		wantLastFunc      string
		wantMaxParams     int
		wantSingleUse     []string
		wantSymbolRefs    int
		wantFirstDelegate string
	}{
		{
			name:              "reports-all-functions",
			dir:               filepath.Join("testdata", "many-functions"),
			wantFuncs:         12,
			wantFirstFunc:     "F01",
			wantLastFunc:      "F12",
			wantMaxParams:     0,
			wantSingleUse:     nil,
			wantSymbolRefs:    12,
			wantFirstDelegate: "",
		},
		{
			name:              "counts-params-and-single-use-structs",
			dir:               filepath.Join("testdata", "params-and-single-use-structs"),
			wantFuncs:         30,
			wantFirstFunc:     "useSlice",
			wantLastFunc:      "makeHolder",
			wantMaxParams:     7,
			wantSingleUse:     []string{"oneShotBag"},
			wantSymbolRefs:    45,
			wantFirstDelegate: "",
		},
		{
			name:              "populates-symbol-refs-and-delegates-to",
			dir:               shimDir,
			wantFuncs:         2,
			wantFirstFunc:     "Old",
			wantLastFunc:      "New",
			wantMaxParams:     2,
			wantSingleUse:     nil,
			wantSymbolRefs:    2,
			wantFirstDelegate: "New",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := analyzeDir(tt.dir, "", "", false)
			if err != nil {
				t.Fatalf("analyzeDir: %v", err)
			}
			if len(got.Functions) != tt.wantFuncs {
				t.Fatalf("len(Functions) = %d, want %d", len(got.Functions), tt.wantFuncs)
			}
			if got.Functions[0].Name != tt.wantFirstFunc {
				t.Errorf("Functions[0].Name = %q, want %q", got.Functions[0].Name, tt.wantFirstFunc)
			}
			if got.Functions[len(got.Functions)-1].Name != tt.wantLastFunc {
				t.Errorf("Functions[last].Name = %q, want %q", got.Functions[len(got.Functions)-1].Name, tt.wantLastFunc)
			}
			if got.MaxParams != tt.wantMaxParams {
				t.Errorf("MaxParams = %d, want %d", got.MaxParams, tt.wantMaxParams)
			}
			var gotSingleUse []string
			for _, s := range got.SingleUseStructs {
				gotSingleUse = append(gotSingleUse, s.Name)
			}
			if !slices.Equal(gotSingleUse, tt.wantSingleUse) {
				t.Errorf("SingleUseStructs = %v, want %v", gotSingleUse, tt.wantSingleUse)
			}
			if len(got.SymbolRefs) != tt.wantSymbolRefs {
				t.Errorf("len(SymbolRefs) = %d, want %d", len(got.SymbolRefs), tt.wantSymbolRefs)
			}
			gotDelegate := ""
			if got.Functions[0].DelegatesTo != nil {
				gotDelegate = got.Functions[0].DelegatesTo.Target
			}
			if gotDelegate != tt.wantFirstDelegate {
				t.Errorf("Functions[0].DelegatesTo.Target = %q, want %q", gotDelegate, tt.wantFirstDelegate)
			}
		})
	}
}

func TestAnalyzeDirSingleUseStructsSorted(t *testing.T) {
	dir := filepath.Join("testdata", "multi-package-single-use")
	for range 20 {
		got, err := analyzeDir(dir, "", "", false)
		if err != nil {
			t.Fatalf("analyzeDir(%q): %v", dir, err)
		}
		names := make([]string, len(got.SingleUseStructs))
		for i, item := range got.SingleUseStructs {
			names[i] = item.Name
		}
		if !slices.Equal(names, []string{"bagA", "bagB"}) {
			t.Fatalf("SingleUseStructs names = %v, want [bagA bagB]", names)
		}
	}

	filtered, err := analyzeDir(dir, "a/a.go", "", false)
	if err != nil {
		t.Fatalf("analyzeDir filtered: %v", err)
	}
	if len(filtered.SingleUseStructs) != 1 || filtered.SingleUseStructs[0].Name != "bagA" {
		t.Fatalf("filtered SingleUseStructs = %+v, want only bagA", filtered.SingleUseStructs)
	}
}

func TestAnalyzeDir_NamedRoot(t *testing.T) {
	dir := filepath.Join("testdata", "entry-call-depth-and-passthrough")
	rep, err := analyzeDir(dir, "", "stepOne", false)
	if err != nil {
		t.Fatalf("analyzeDir(%q): %v", dir, err)
	}
	if rep.MaxEntryCallDepth != 1 {
		t.Fatalf("max_entry_call_depth from stepOne = %d, want 1", rep.MaxEntryCallDepth)
	}
	if _, err := analyzeDir(dir, "", "nonExistentRoot", false); err == nil {
		t.Fatal("expected error for missing -root function, got nil")
	}
}

func TestAnalyzeDir_ShallowAndFileFilter(t *testing.T) {
	root := t.TempDir()
	sub := filepath.Join(root, "sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "client.go"), []byte("package p\nfunc Top() {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "client.go"), []byte("package sub\nfunc Child(a, b, c, d, e, f, g int) {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	got, err := analyzeDir(root, "./client.go", "", true)
	if err != nil {
		t.Fatalf("analyzeDir shallow: %v", err)
	}
	if len(got.Functions) != 1 || got.Functions[0].Name != "Top" {
		t.Fatalf("shallow functions = %+v, want only Top", got.Functions)
	}

	if _, err := analyzeDir(root, "missing.go", "", true); err == nil {
		t.Fatal("expected error for unmatched -file filter, got nil")
	}
}

func TestAnalyzeDir_RootDoesNotCollideWithMethod(t *testing.T) {
	root := t.TempDir()
	src := `package p

type Worker struct{}

func (Worker) Run() { deep1() }
func deep1() { deep2() }
func deep2() {}
func Run() {}
`
	if err := os.WriteFile(filepath.Join(root, "main.go"), []byte(src), 0o644); err != nil {
		t.Fatal(err)
	}

	rep, err := analyzeDir(root, "", "Run", true)
	if err != nil {
		t.Fatalf("analyzeDir -root Run: %v", err)
	}
	if rep.MaxEntryCallDepth != 0 {
		t.Fatalf("max_entry_call_depth for top-level Run = %d, want 0 (must not match Worker.Run)", rep.MaxEntryCallDepth)
	}

	methodRep, err := analyzeDir(root, "", "Worker.Run", true)
	if err != nil {
		t.Fatalf("analyzeDir -root Worker.Run: %v", err)
	}
	if methodRep.MaxEntryCallDepth != 2 {
		t.Fatalf("max_entry_call_depth for Worker.Run = %d, want 2", methodRep.MaxEntryCallDepth)
	}
}

func TestAnalyzeDirSkipsExternalDepsAndNestedGitRepos(t *testing.T) {
	tests := []struct {
		name     string
		files    map[string]string
		wantFunc string
	}{
		{
			name: "skips-third-party-and-vendor",
			files: map[string]string{
				"main.go":                "package app\n\nfunc Main() int { return 1 }\n",
				"third_party/lib/lib.go": "package lib\n\nfunc External() int { return 2 }\n",
				"vendor/mod/mod.go":      "package mod\n\nfunc Vendored() int { return 4 }\n",
			},
			wantFunc: "Main",
		},
		{
			name: "skips-nested-git-repo",
			files: map[string]string{
				"main.go":                   "package app\n\nfunc Main() int { return 1 }\n",
				"deps/nested/.git/HEAD":     "ref: refs/heads/main\n",
				"deps/nested/pkg/nested.go": "package pkg\n\nfunc Nested() int { return 3 }\n",
			},
			wantFunc: "Main",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			for rel, content := range tt.files {
				full := filepath.Join(dir, rel)
				if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
					t.Fatalf("mkdir %s: %v", rel, err)
				}
				if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
					t.Fatalf("write %s: %v", rel, err)
				}
			}
			rep, err := analyzeDir(dir, "", "", false)
			if err != nil {
				t.Fatalf("analyzeDir: %v", err)
			}
			if len(rep.Functions) != 1 || rep.Functions[0].Name != tt.wantFunc {
				t.Fatalf("expected only %s from project root, got %+v", tt.wantFunc, rep.Functions)
			}
		})
	}
}
