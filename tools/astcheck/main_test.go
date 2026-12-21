package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAnalyzeDir(t *testing.T) {
	tests := []struct {
		name                 string
		files                map[string]string
		wantMaxCyclomatic    int
		wantMaxCognitive     int
		wantMaxEntryDepth    int
		wantPassThroughCount int
		wantFuncParamCount   int
		wantSpacedSubtests   int
	}{
		{
			name: "branching-complexity",
			files: map[string]string{
				"sample.go": `package sample

func Check(a, b bool) int {
	if a && b {
		for i := 0; i < 3; i++ {
			if i == 1 {
				return i
			}
		}
	}
	return 0
}
`,
			},
			wantMaxCyclomatic:    5,
			wantMaxCognitive:     7,
			wantMaxEntryDepth:    0,
			wantPassThroughCount: 0,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
		{
			name: "entry-call-depth-and-passthrough",
			files: map[string]string{
				"chain.go": `package chain

func Entry() int {
	return stepOne()
}

func stepOne() int {
	return stepTwo()
}

func stepTwo() int {
	return 42
}
`,
			},
			wantMaxCyclomatic:    1,
			wantMaxCognitive:     0,
			wantMaxEntryDepth:    2,
			wantPassThroughCount: 2,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
		{
			name: "func-param-and-spaced-subtests",
			files: map[string]string{
				"hof.go": `package hof

func Apply(fn func(int) int) int {
	return fn(1)
}
`,
				"hof_test.go": `package hof

import "testing"

func TestApply(t *testing.T) {
	t.Run("good-case", func(t *testing.T) {})
	t.Run("bad spaced case", func(t *testing.T) {})
}
`,
			},
			wantMaxCyclomatic:    1,
			wantMaxCognitive:     0,
			wantMaxEntryDepth:    0,
			wantPassThroughCount: 1,
			wantFuncParamCount:   1,
			wantSpacedSubtests:   1,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			for name, content := range tt.files {
				fullPath := filepath.Join(dir, name)
				if err := os.WriteFile(fullPath, []byte(content), 0o644); err != nil {
					t.Fatalf("write %s: %v", name, err)
				}
			}

			got, err := analyzeDir(dir)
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
