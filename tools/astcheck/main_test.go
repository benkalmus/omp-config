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
			wantPassThroughCount: 1,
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

type runner struct{}

func (runner) Run(name string, fn func()) {}

func TestApply(t *testing.T) {
	t.Run("good-case", func(t *testing.T) {})
	t.Run("bad spaced case", func(t *testing.T) {})
	other := runner{}
	other.Run("not a subtest", func() {})
}
`,
			},
			wantMaxCyclomatic:    1,
			wantMaxCognitive:     0,
			wantMaxEntryDepth:    0,
			wantPassThroughCount: 0,
			wantFuncParamCount:   1,
			wantSpacedSubtests:   1,
		},
		{
			name: "method-chain-and-selector-import",
			files: map[string]string{
				"chain.go": `package chain

import "example.com/pkg"

type T struct{}

func (t *T) Entry() {
	var x T
	x.a()
	pkg.lonely()
}

func (t *T) a() {
	t.b()
}

func (t *T) b() {}

func (t *T) lonely() {
	deep()
}

func deep() {
	bottom()
}

func bottom() {}
`,
			},
			wantMaxCyclomatic:    1,
			wantMaxCognitive:     0,
			wantMaxEntryDepth:    2,
			wantPassThroughCount: 3,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
		{
			name: "package-scoped-entry-depth",
			files: map[string]string{
				"a/a.go": `package a

func Entry() {
	other()
}

func other() {
	deep()
}

func deep() {
	deeper()
}

func deeper() {}
`,
				"b/b.go": `package b

func Entry() {
	other()
}

func other() {}
`,
			},
			wantMaxCyclomatic:    1,
			wantMaxCognitive:     0,
			wantMaxEntryDepth:    3,
			wantPassThroughCount: 2,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
		{
			name: "cognitive-labeled-and-closures",
			files: map[string]string{
				"cognitive.go": `package cognitive

func F(a, b, c bool) {
outer:
	for {
		if a && b && c {
			defer func() {
				if a {
					return
				}
			}()
			break outer
		}
		return
	}
}
`,
			},
			wantMaxCyclomatic:    6,
			wantMaxCognitive:     8,
			wantMaxEntryDepth:    0,
			wantPassThroughCount: 0,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
		{
			name: "cognitive-paren-and-not",
			files: map[string]string{
				"cognitive.go": `package cognitive

func F(a, b bool) {
	if (a && b) {
		return
	}
	if !(a && b) {
		return
	}
}
`,
			},
			wantMaxCyclomatic:    5,
			wantMaxCognitive:     4,
			wantMaxEntryDepth:    0,
			wantPassThroughCount: 0,
			wantFuncParamCount:   0,
			wantSpacedSubtests:   0,
		},
		{
			name: "pass-through-callers",
			files: map[string]string{
				"callers.go": `package callers

func Exported() {
	oneCaller()
}

func oneCaller() {
	multiCaller()
}

func multiCaller() {}

func twoCallers() {
	target()
}

func CallerA() {
	twoCallers()
}

func CallerB() {
	twoCallers()
}

func target() {}
`,
			},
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
			dir := t.TempDir()
			for name, content := range tt.files {
				fullPath := filepath.Join(dir, name)
				if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
					t.Fatalf("mkdir %s: %v", filepath.Dir(fullPath), err)
				}
				if err := os.WriteFile(fullPath, []byte(content), 0o644); err != nil {
					t.Fatalf("write %s: %v", name, err)
				}
			}

			got, err := analyzeDir(dir, "")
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
	dir := t.TempDir()
	files := map[string]string{
		"entry.go": `package sample

func Entry() int {
	return helperA()
}
`,
		"helpers.go": `package sample

func helperA() int {
	return helperB()
}

func helperB() int {
	return helperC()
}

func helperC() int {
	return 1
}

func wide(a, b, c bool) int {
	if a && b {
		return 1
	}
	if b || c {
		return 2
	}
	return 0
}
`,
		"entry_test.go": `package sample

import "testing"

func TestEntry(t *testing.T) {
	t.Run("bad spaced case", func(t *testing.T) {})
}
`,
	}
	for name, content := range files {
		fullPath := filepath.Join(dir, name)
		if err := os.WriteFile(fullPath, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}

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
			got, err := analyzeDir(dir, tt.fileFilter)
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
	dir := t.TempDir()
	source := `package many

func F01() {}
func F02() {}
func F03() {}
func F04() {}
func F05() {}
func F06() {}
func F07() {}
func F08() {}
func F09() {}
func F10() {}
func F11() {}
func F12() {}
`
	if err := os.WriteFile(filepath.Join(dir, "many.go"), []byte(source), 0o644); err != nil {
		t.Fatalf("write many.go: %v", err)
	}

	got, err := analyzeDir(dir, "")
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
	dir := t.TempDir()
	source := `package sample

import "context"

type oneShotBag struct {
	a int
	b string
}

type dtoRecord struct {
	ID string ` + "`json:\"id\"`" + `
}

type scopeCheck struct {
	limit int
}

func (s scopeCheck) validateA() bool { return s.limit > 0 }
func (s scopeCheck) validateB() bool { return s.limit < 10 }

type bodyOnlyData struct {
	key string
	val int
}

type multiCallerOpts struct {
	flag bool
}

type sharedItem struct {
	key string
}

type holder struct {
	items []sharedItem
}

type ExportedOptions struct {
	Name string
}

func wideHelper(ctx context.Context, a, b, c, d, e, f, g int) int {
	return a + b + c + d + e + f + g
}

func callerForBag() int {
	return useBag(oneShotBag{a: 1, b: "x"})
}

func useBag(b oneShotBag) int {
	return b.a
}

func useBodyDataA() int {
	d := bodyOnlyData{key: "a", val: 1}
	return d.val
}

func useBodyDataB() int {
	items := []bodyOnlyData{{key: "b", val: 2}}
	return len(items)
}

func runWithOpts(o multiCallerOpts) bool {
	return o.flag
}

func callerOptsA() bool {
	return runWithOpts(multiCallerOpts{flag: true})
}

func callerOptsB() bool {
	return runWithOpts(multiCallerOpts{flag: false})
}

func useDTO(r dtoRecord) string {
	return r.ID
}

func UseOptions(o ExportedOptions) string {
	return o.Name
}

func UseHolder(h holder) int {
	return len(h.items)
}

func makeHolder() holder {
	return holder{items: []sharedItem{{key: "k"}}}
}
`
	if err := os.WriteFile(filepath.Join(dir, "sample.go"), []byte(source), 0o644); err != nil {
		t.Fatalf("write sample.go: %v", err)
	}

	got, err := analyzeDir(dir, "")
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
