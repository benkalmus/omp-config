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

func TestAnalyzeDirReportsAllFunctions(t *testing.T) {
	got, err := analyzeDir(filepath.Join("testdata", "many-functions"), "", "", false)
	if err != nil {
		t.Fatalf("analyzeDir: %v", err)
	}

	if len(got.Functions) != 12 {
		t.Fatalf("len(Functions) = %d, want 12", len(got.Functions))
	}
	if got.Functions[0].Name != "F01" {
		t.Errorf("Functions[0].Name = %q, want F01", got.Functions[0].Name)
	}
	if got.Functions[11].Name != "F12" {
		t.Errorf("Functions[11].Name = %q, want F12", got.Functions[11].Name)
	}
}

func TestAnalyzeDirParamsAndSingleUseStructs(t *testing.T) {
	got, err := analyzeDir(filepath.Join("testdata", "params-and-single-use-structs"), "", "", false)
	if err != nil {
		t.Fatalf("analyzeDir: %v", err)
	}

	if got.MaxParams != 7 {
		t.Errorf("MaxParams = %d, want 7 (excluding context.Context)", got.MaxParams)
	}
	if got.SingleUseStructCount != 1 {
		t.Fatalf("SingleUseStructCount = %d, want 1 (oneShotBag only); got %+v", got.SingleUseStructCount, got.SingleUseStructs)
	}
	if got.SingleUseStructs[0].Name != "oneShotBag" {
		t.Errorf("SingleUseStructs[0].Name = %q, want oneShotBag", got.SingleUseStructs[0].Name)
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
