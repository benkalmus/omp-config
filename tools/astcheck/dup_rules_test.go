package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func analyzeMultiPkgFixture(t *testing.T, files map[string]string, opts dupOptions) Report {
	t.Helper()
	dir := t.TempDir()
	for rel, src := range files {
		full := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(src), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	prev := activeDupOptions
	activeDupOptions = opts
	defer func() { activeDupOptions = prev }()
	rep, err := analyzeDir(dir, "", "", false)
	if err != nil {
		t.Fatalf("analyzeDir failed: %v", err)
	}
	return rep
}

func TestDupRules_ParallelMethodsAndStdInterfaceExempt(t *testing.T) {
	rep := analyzeMultiPkgFixture(t, map[string]string{
		"a.go": `package sample
type mainScope struct { cfg string; tag string }
type itemScope struct { cfg string; tag string }
func (m mainScope) build() string {
	if m.cfg == "" { return m.tag }
	return m.cfg
}
func (i itemScope) build() string {
	if i.cfg == "" { return i.tag }
	return i.cfg
}
func (m mainScope) UnmarshalJSON(b []byte) error { return nil }
func (i itemScope) UnmarshalJSON(b []byte) error { return nil }
`,
	}, dupOptions{checkInterfaces: true})
	var matched bool
	for _, f := range rep.RuleFindings {
		if f.Rule != "dup-code" {
			continue
		}
		if strings.Contains(f.Symbol, "UnmarshalJSON") {
			t.Fatalf("standard interface method UnmarshalJSON must be exempt, got=%+v", f)
		}
		if f.Source == "astcheck:dup-code:parallel-method" && f.Symbol == "pair:itemScope.build|mainScope.build" {
			if f.Severity != "advisory" || f.Value != 1 || !strings.Contains(f.Message, "(overlap=") || !strings.Contains(f.Message, "double-check whether") {
				t.Fatalf("unexpected parallel-method payload: %+v", f)
			}
			matched = true
		}
	}
	if !matched {
		t.Fatalf("expected advisory parallel-method on build, got=%+v", rep.RuleFindings)
	}
}

func TestDupRules_CrossPackageInterfacesMocksEnumsErrorsAndConfigs(t *testing.T) {
	files := map[string]string{
		"pkg1/api.go": `package pkg1
type StoreA interface { Get(id string) error; Put(id string) error }
type StatusA string
const ( StatusAActive StatusA = "active"; StatusAIdle StatusA = "idle" )
type NotFoundError struct { ID string; Resource string }
func (e NotFoundError) Error() string { return e.ID }
type V1Config struct { Host string; Port int; Timeout int }
`,
		"pkg2/api.go": `package pkg2
type StoreB interface { Get(id string) error; Put(id string) error }
type StatusB string
const ( StatusBActive StatusB = "active"; StatusBIdle StatusB = "idle" )
type MissingError struct { ID string; Resource string }
func (e MissingError) Error() string { return e.ID }
type V2Config struct { Host string; Port int; Timeout int }
`,
		"testutils/mock.go": `package testutils
type SharedMockStore struct{}
func (m SharedMockStore) Get(id string) error { return nil }
func (m SharedMockStore) Put(id string) error { return nil }
`,
		"pkg2/api_test.go": `package pkg2
type LocalMockStore struct{}
func (m LocalMockStore) Get(id string) error { return nil }
func (m LocalMockStore) Put(id string) error { return nil }
`,
	}
	// Default: interfaces ON, configs OFF.
	rep := analyzeMultiPkgFixture(t, files, dupOptions{checkInterfaces: true, checkConfigs: false})
	sources := map[string]bool{}
	for _, f := range rep.RuleFindings {
		if f.Rule == "dup-code" {
			sources[f.Source] = true
		}
	}
	for _, want := range []string{"astcheck:dup-code:duplicate-interface", "astcheck:dup-code:duplicate-enum", "astcheck:dup-code:duplicate-error", "astcheck:dup-code:duplicate-mock"} {
		if !sources[want] {
			t.Fatalf("missing expected %s in findings=%+v", want, rep.RuleFindings)
		}
	}
	if sources["astcheck:dup-code:duplicate-struct"] {
		t.Fatalf("config structs must be skipped when checkConfigs=false, got=%+v", rep.RuleFindings)
	}

	// Interfaces OFF + Configs ON.
	rep2 := analyzeMultiPkgFixture(t, files, dupOptions{checkInterfaces: false, checkConfigs: true})
	sources2 := map[string]bool{}
	for _, f := range rep2.RuleFindings {
		if f.Rule == "dup-code" {
			sources2[f.Source] = true
		}
	}
	if sources2["astcheck:dup-code:duplicate-interface"] {
		t.Fatalf("interfaces must be skipped when checkInterfaces=false")
	}
	if !sources2["astcheck:dup-code:duplicate-struct"] {
		t.Fatalf("expected config struct match when checkConfigs=true, got=%+v", rep2.RuleFindings)
	}
}

func TestDupRules_GuardPredicateClusterAndEmbeddedStructExempt(t *testing.T) {
	rep := analyzeMultiPkgFixture(t, map[string]string{
		"a.go": `package sample
type BaseDeps struct { A string; B string; C string }
type Wrapper struct { BaseDeps; Extra string }
type Item struct { Index string }
func checkA(it Item) bool {
	if strings.TrimSpace(it.Index) == "" { return false }
	return true
}
func checkB(it Item) bool {
	if it.Index == "" { return false }
	return true
}
`,
	}, dupOptions{checkInterfaces: true})
	var gotGuard bool
	for _, f := range rep.RuleFindings {
		if f.Source == "astcheck:dup-code:repeated-guard" && f.Symbol == `guard:.Index==""` && f.Value == 2 {
			gotGuard = true
		}
		if f.Rule == "dup-code" && strings.Contains(f.Symbol, "BaseDeps") && strings.Contains(f.Symbol, "Wrapper") {
			t.Fatalf("embedded composition BaseDeps/Wrapper must not be flagged as duplicate struct: %+v", f)
		}
	}
	if !gotGuard {
		t.Fatalf("expected clustered repeated-guard for .Index==\"\" with value=2, got=%+v", rep.RuleFindings)
	}
}

func TestDupRules_SameNamedCrossPackageIdentity(t *testing.T) {
	// Setup
	files := map[string]string{
		"pkg1/status.go": `package pkg1
type Status string
const (
	StatusActive Status = "active"
	StatusIdle   Status = "idle"
)
`,
		"pkg2/status.go": `package pkg2
type Status string
const (
	StatusActive Status = "active"
	StatusIdle   Status = "idle"
)
`,
		"pkg1/store_test.go": `package pkg1
type MockStore struct{}
func (m MockStore) Get(id string) error { return nil }
func (m MockStore) Put(id string) error { return nil }
`,
		"pkg2/store_test.go": `package pkg2
type MockStore struct{}
func (m MockStore) Send(msg string) error { return nil }
func (m MockStore) Close() error          { return nil }
`,
	}

	// Action
	rep := analyzeMultiPkgFixture(t, files, dupOptions{checkInterfaces: true})

	// Assert
	var gotEnum bool
	for _, f := range rep.RuleFindings {
		if f.Source == "astcheck:dup-code:duplicate-enum" && f.Symbol == "pair:Status|Status" {
			gotEnum = true
		}
		if f.Source == "astcheck:dup-code:duplicate-mock" {
			t.Fatalf("unrelated same-named mocks must not be merged or flagged as duplicate-mock: %+v", f)
		}
	}
	if !gotEnum {
		t.Fatalf("expected duplicate-enum finding with move-stable symbol pair:Status|Status, got=%+v", rep.RuleFindings)
	}
}

func TestDupRules_IntraFuncSubsequenceLoop(t *testing.T) {
	pos := `package sample
func UpdateFacetCountForEvictedVariant(after *bool, evicted map[string]map[string]int, m, r func(string) bool, inc func(string, string, int)) {
	if after != nil {
		for k, vals := range evicted {
			if !m(k) { continue }
			for v, c := range vals { inc(k, v, c) }
		}
		return
	}
	for k, vals := range evicted {
		if !m(k) || r(k) { continue }
		for v, c := range vals { inc(k, v, c) }
	}
}`
	neg := `package sample
func DistinctLoops(xs, ys []string, f, g func(string)) {
	for _, x := range xs { if x != "" { f(x) } }
	for _, y := range ys { if len(y) > 3 { g(y) } }
}`
	rep := analyzeMultiPkgFixture(t, map[string]string{"pos.go": pos, "neg.go": neg}, dupOptions{checkInterfaces: true})
	var gotPos, gotNeg bool
	for _, f := range rep.RuleFindings {
		if f.Source == "astcheck:dup-code:repeated-block" && f.Symbol == "intra-block:UpdateFacetCountForEvictedVariant" {
			gotPos = true
		}
		if f.Source == "astcheck:dup-code:repeated-block" && f.Symbol == "intra-block:DistinctLoops" {
			gotNeg = true
		}
	}
	if !gotPos {
		t.Fatalf("expected repeated-block on UpdateFacetCountForEvictedVariant, got=%+v", rep.RuleFindings)
	}
	if gotNeg {
		t.Fatalf("unexpected repeated-block on DistinctLoops, got=%+v", rep.RuleFindings)
	}
}

func TestWriteGitFilesBatch_MissingSpecDoesNotDeadlock(t *testing.T) {
	repo := t.TempDir()
	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	runGit("init", "-q")
	runGit("config", "user.email", "test@example.com")
	runGit("config", "user.name", "Test")
	large := strings.Repeat("package p\n// padding line for pipe buffer\n", 10000)
	if err := os.WriteFile(filepath.Join(repo, "big.go"), []byte(large), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit("add", "big.go")
	runGit("commit", "-q", "-m", "init")

	dst := t.TempDir()
	entries := []gitBatchEntry{
		{spec: "HEAD:missing.go", dst: filepath.Join(dst, "missing.go")},
		{spec: "HEAD:big.go", dst: filepath.Join(dst, "big.go")},
	}
	errCh := make(chan error, 1)
	go func() {
		errCh <- writeGitFilesBatch(repo, entries)
	}()
	select {
	case err := <-errCh:
		if err == nil || !strings.Contains(err.Error(), "missing") {
			t.Fatalf("expected prompt missing error, got=%v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("writeGitFilesBatch deadlocked on missing spec")
	}
}

func TestDupRules_DelegatingWrappersExemptButExactBodyActive(t *testing.T) {
	rep := analyzeMultiPkgFixture(t, map[string]string{
		"core.go": `package sample
type Runner struct{}
func coreRun(dir, mode string) (string, error) { return dir + mode, nil }
func prepStaged(dir string) (string, error) { return dir, nil }
func runWorktree(dir string) (string, error) {
	out, err := coreRun(dir, "worktree")
	if err != nil { return "", err }
	return out, nil
}`,
		"staged.go": `package sample
type StagedRunner struct{}
func runStaged(dir string) (string, error) {
	staged, err := prepStaged(dir)
	if err != nil { return "", err }
	out, err := coreRun(staged, "staged")
	if err != nil { return "", err }
	return out, nil
}`,
		"exact.go": `package sample
type ExactRunner struct{}
func exactA(x string) (string, error) {
	out, err := coreRun(x, "same")
	if err != nil { return "", err }
	return out, nil
}
func exactB(x string) (string, error) {
	out, err := coreRun(x, "same")
	if err != nil { return "", err }
	return out, nil
}`,
	}, dupOptions{checkInterfaces: true})

	var gotExact bool
	for _, f := range rep.RuleFindings {
		if f.Rule != "dup-code" {
			continue
		}
		if strings.Contains(f.Symbol, "runStaged") && strings.Contains(f.Symbol, "runWorktree") {
			if strings.HasSuffix(f.Source, ":similar-function") || strings.HasSuffix(f.Source, ":shared-skeleton") {
				t.Fatalf("delegating wrapper pair must be exempt from similar-function/shared-skeleton, got=%+v", f)
			}
		}
		if f.Source == "astcheck:dup-code:exact-body" && f.Symbol == "pair:exactA|exactB" {
			gotExact = true
		}
	}
	if !gotExact {
		t.Fatalf("expected exact-body finding on exactA|exactB, got=%+v", rep.RuleFindings)
	}
}

func TestFileBudget_FragmentAndPrematureSplit(t *testing.T) {
	heavyHelpers := `package sample
func h1(a, b, c int) int {
	if a > 0 { if b > 0 { if c > 0 { return 1 } } }
	return 0
}
func h2(a, b, c int) int {
	if a > 0 { if b > 0 { if c > 0 { return 2 } } }
	return 0
}`
	tests := []struct {
		name           string
		files          map[string]string
		opts           dupOptions
		wantRule       string
		wantSymbol     string
		wantMsgContain string
	}{
		{
			name: "fragment-file-single-caller",
			files: map[string]string{
				"entry.go":  "package sample\nfunc Entry(x int) int { return helper(x) }\n",
				"helper.go": "package sample\nfunc helper(x int) int { if x > 0 { return x }; return 0 }\n",
			},
			opts:           dupOptions{minFileCog: 12, splitFileCog: 60},
			wantRule:       "fragment-file",
			wantSymbol:     "helper.go",
			wantMsgContain: "inline into caller file(s) entry.go",
		},
		{
			name: "fragment-file-two-callers",
			files: map[string]string{
				"a.go":      "package sample\nfunc A(x int) int { return helper(x) }\n",
				"b.go":      "package sample\nfunc B(x int) int { return helper(x) }\n",
				"helper.go": "package sample\nfunc helper(x int) int { if x > 0 { return x }; return 0 }\n",
			},
			opts:           dupOptions{minFileCog: 12, splitFileCog: 60},
			wantRule:       "fragment-file",
			wantSymbol:     "helper.go",
			wantMsgContain: "inline into caller file(s) a.go, b.go",
		},
		{
			name: "premature-file-split-single-calm-caller",
			files: map[string]string{
				"calm.go":   "package sample\nfunc Calm(a, b, c int) int { return h1(a, b, c) + h2(a, b, c) }\n",
				"helper.go": heavyHelpers,
			},
			opts:           dupOptions{minFileCog: 12, splitFileCog: 15},
			wantRule:       "premature-file-split",
			wantSymbol:     "helper.go",
			wantMsgContain: "keep helpers in calm.go",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeMultiPkgFixture(t, tt.files, tt.opts)
			var matched bool
			for _, f := range rep.RuleFindings {
				if f.Rule == tt.wantRule && f.Symbol == tt.wantSymbol && f.Severity == "error" && strings.Contains(f.Message, tt.wantMsgContain) {
					matched = true
				}
			}
			if !matched {
				t.Fatalf("expected %s on %s containing %q, got=%+v", tt.wantRule, tt.wantSymbol, tt.wantMsgContain, rep.RuleFindings)
			}
		})
	}
}

func TestFileBudget_MultiCallerSharedHelperExempt(t *testing.T) {
	sharedHelper := `package sample
func setupA(x int) int {
	if x > 0 { return x + 1 }
	if x < 0 { return -x }
	return 0
}
func setupB(x int) int {
	if x > 10 { return x * 2 }
	if x == 5 { return 5 }
	if x < -5 { return -1 }
	return x
}
`
	repShared := analyzeMultiPkgFixture(t, map[string]string{
		"a.go":            "package sample\nfunc A(x int) int { return setupA(x) }\n",
		"b.go":            "package sample\nfunc B(x int) int { return setupB(x) }\n",
		"source_setup.go": sharedHelper,
	}, dupOptions{minFileCog: 12, splitFileCog: 60})
	for _, f := range repShared.RuleFindings {
		if f.Rule == "fragment-file" || f.Rule == "premature-file-split" {
			t.Fatalf("2-caller 2-func cog=5 shared file must be exempt from fragment-file/premature-file-split, got=%+v", f)
		}
	}

	repSingle := analyzeMultiPkgFixture(t, map[string]string{
		"a.go":            "package sample\nfunc A(x int) int { return setupA(x) + setupB(x) }\n",
		"source_setup.go": sharedHelper,
	}, dupOptions{minFileCog: 12, splitFileCog: 60})
	var gotFragment bool
	for _, f := range repSingle.RuleFindings {
		if f.Rule == "fragment-file" && f.Symbol == "source_setup.go" {
			gotFragment = true
		}
	}
	if !gotFragment {
		t.Fatalf("1-caller cog=5 fragment file must still fire fragment-file, got=%+v", repSingle.RuleFindings)
	}
}

func TestRedundantLayerTest_FourHopChainAcrossBlackBoxAndWhiteBox(t *testing.T) {
	rep := analyzeMultiPkgFixture(t, map[string]string{
		"chain.go": `package sample
func New(x int) int { return stepA(x) }
func stepA(x int) int { return stepB(x + 1) }
func stepB(x int) int { return stepC(x + 2) }
func stepC(x int) int { return leaf(x + 3) }
func leaf(x int) int {
	if x < 0 { return 0 }
	return x * 2
}
`,
		"ext_test.go": `package sample_test
import (
	"testing"
	"example.com/repo/sample"
)
func TestNewPublic(t *testing.T) {
	if sample.New(1) == 0 { t.Fatal("zero") }
}
`,
		"int_test.go": `package sample
import "testing"
func TestLeafDirect(t *testing.T) {
	if leaf(1) == 0 { t.Fatal("zero") }
}
`,
	}, dupOptions{checkInterfaces: true})

	var got bool
	for _, f := range rep.RuleFindings {
		if f.Rule == "redundant-layer-test" && f.Severity == "advisory" && f.Value == 1 && f.Symbol == "layer-test:int_test.go:TestLeafDirect|ext_test.go:TestNewPublic" {
			if f.File != "int_test.go" || !strings.Contains(f.Message, "double-check whether leaf is already fully exercised through New (TestNewPublic)") {
				t.Fatalf("unexpected redundant-layer-test payload: %+v", f)
			}
			got = true
		}
	}
	if !got {
		t.Fatalf("expected redundant-layer-test layer-test:int_test.go:TestLeafDirect|ext_test.go:TestNewPublic, got=%+v", rep.RuleFindings)
	}
}

func TestDuplicateTestMatrix_WrapperCallerCallee(t *testing.T) {
	rep := analyzeMultiPkgFixture(t, map[string]string{
		"calc.go": `package sample
func Outer(x int) (int, error) { return Inner(x) }
func Inner(x int) (int, error) {
	if x < 0 { return 0, nil }
	return x + 1, nil
}
`,
		"outer_test.go": `package sample
import "testing"
func TestOuterMatrix(t *testing.T) {
	cases := []struct{ name string; in, want int }{{"a", 1, 2}}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Outer(tc.in)
			if err != nil { t.Fatal(err) }
			if got != tc.want { t.Fatalf("got %d want %d", got, tc.want) }
		})
	}
}`,
		"inner_test.go": `package sample
import "testing"
func TestInnerMatrix(t *testing.T) {
	cases := []struct{ name string; in, want int }{{"a", 1, 2}}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Inner(tc.in)
			if err != nil { t.Fatal(err) }
			if got != tc.want { t.Fatalf("got %d want %d", got, tc.want) }
			if got <= 0 { t.Error("non-positive") }
			if tc.name == "" { t.Skip("unnamed") }
		})
	}
}`,
		"distinct_test.go": `package sample
import "testing"
func TestOuterDistinctLifecycle(t *testing.T) {
	for i := 0; i < 3; i++ {
		_, err := Outer(-i)
		if err != nil {
			t.Log(err)
			return
		}
	}
}`,
	}, dupOptions{checkInterfaces: true})

	var got, gotFalsePos bool
	for _, f := range rep.RuleFindings {
		if f.Rule == "duplicate-test-matrix" && f.Severity == "advisory" && f.Value == 1 && f.Symbol == "test-matrix:inner_test.go:TestInnerMatrix|outer_test.go:TestOuterMatrix" {
			if !strings.Contains(f.Message, "(jaccard=") || !strings.Contains(f.Message, "double-check whether") || !strings.Contains(f.Message, "Outer -> Inner") {
				t.Fatalf("unexpected duplicate-test-matrix message: %+v", f)
			}
			got = true
		}
		if f.Rule == "duplicate-test-matrix" && strings.Contains(f.Symbol, "TestOuterDistinctLifecycle") {
			gotFalsePos = true
		}
	}
	if !got {
		t.Fatalf("expected duplicate-test-matrix on inner_test.go:TestInnerMatrix|outer_test.go:TestOuterMatrix, got=%+v", rep.RuleFindings)
	}
	if gotFalsePos {
		t.Fatalf("unexpected duplicate-test-matrix on distinct lifecycle test: %+v", rep.RuleFindings)
	}
}

func TestDupRules_OptionBConfidenceTiers(t *testing.T) {
	tests := []struct {
		name           string
		files          map[string]string
		wantSource     string
		wantSev        string
		wantMsgContain string
	}{
		{
			name: "exempts-sibling-delegating-parallel-methods",
			files: map[string]string{
				"a.go": `package sample
type aScope struct { tag string }
type bScope struct { tag string }
func sharedCore(tag string) string { return tag }
func (a aScope) run() string { return sharedCore(a.tag) }
func (b bScope) run() string { return sharedCore(b.tag) }`,
			},
			wantSource: "astcheck:dup-code:parallel-method",
		},
		{
			name: "advisory-duplicate-struct-with-jaccard",
			files: map[string]string{
				"a.go": `package sample
type Alpha struct { Host string; Port int; Region string }
type Beta struct { Host string; Port int; Region string }`,
			},
			wantSource:     "astcheck:dup-code:duplicate-struct",
			wantSev:        "advisory",
			wantMsgContain: "share one domain lifecycle before unifying",
		},
		{
			name: "error-exact-duplicate-interface",
			files: map[string]string{
				"p1/a.go": `package p1
type StoreA interface { Get(id string) error; Put(id string) error }`,
				"p2/b.go": `package p2
type StoreB interface { Get(key string) error; Put(key string) error }`,
			},
			wantSource:     "astcheck:dup-code:duplicate-interface",
			wantSev:        "error",
			wantMsgContain: "(jaccard=1.00)",
		},
		{
			name: "advisory-partial-duplicate-interface",
			files: map[string]string{
				"p1/a.go": `package p1
type StoreA interface { Get(id string) error; Put(id string) error }`,
				"p2/b.go": `package p2
type StoreB interface { Get(id string) error; Put(id string) error; Delete(id string) error }`,
			},
			wantSource:     "astcheck:dup-code:duplicate-interface",
			wantSev:        "advisory",
			wantMsgContain: "belong in a shared definition",
		},
		{
			name: "advisory-partial-duplicate-enum",
			files: map[string]string{
				"p1/a.go": `package p1
type RoleA string
const ( RoleAA RoleA = "a"; RoleAB RoleA = "b" )`,
				"p2/b.go": `package p2
type RoleB string
const ( RoleBA RoleB = "a"; RoleBB RoleB = "b"; RoleBC RoleB = "c" )`,
			},
			wantSource:     "astcheck:dup-code:duplicate-enum",
			wantSev:        "advisory",
			wantMsgContain: "belong in a shared definition",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeMultiPkgFixture(t, tt.files, dupOptions{checkInterfaces: true})
			var hit *RuleFinding
			for i := range rep.RuleFindings {
				if rep.RuleFindings[i].Source == tt.wantSource {
					hit = &rep.RuleFindings[i]
					break
				}
			}
			if tt.wantSev == "" {
				if hit != nil {
					t.Fatalf("unexpected %s finding: %+v", tt.wantSource, *hit)
				}
				return
			}
			if hit == nil || hit.Severity != tt.wantSev || hit.Value != 1 || !strings.Contains(hit.Message, tt.wantMsgContain) {
				t.Fatalf("source=%s got=%+v want sev=%q msg~=%q", tt.wantSource, hit, tt.wantSev, tt.wantMsgContain)
			}
		})
	}
}

func TestFileBudget_BaseFileStatsExemptsPrematureSplit(t *testing.T) {
	files := map[string]string{
		"caller.go": `package sample
func Entry(a, b, c int) int { return h1(a, b, c) + h2(a, b, c) }`,
		"helper.go": `package sample
func h1(a, b, c int) int {
	if a > 0 { if b > 0 { if c > 0 { return 1 } } }
	return 0
}
func h2(a, b, c int) int {
	if a > 0 { if b > 0 { if c > 0 { return 2 } } }
	return 0
}`,
	}
	rep := analyzeMultiPkgFixture(t, files, dupOptions{
		minFileCog:   12,
		splitFileCog: 60,
		baseFileStats: map[string]FileStat{
			"caller.go": {Lines: 500, Cognitive: 20},
		},
	})
	for _, f := range rep.RuleFindings {
		if f.Rule == "premature-file-split" {
			t.Fatalf("premature-file-split must be exempt when base caller exceeded split budget, got=%+v", f)
		}
	}
}

func countRuleFindings(findings []RuleFinding, rule string) []RuleFinding {
	var out []RuleFinding
	for _, f := range findings {
		if f.Rule == rule {
			out = append(out, f)
		}
	}
	return out
}

func TestRedundantLayerTest_DedupAndExemptions(t *testing.T) {
	prodHelper := `package sample
type Detector struct{ n int }
func (d *Detector) Observe() int { return d.n }
func Exported(x int) int { return helper(x) + newHelper(x).Observe() }
func newHelper(x int) *Detector { return &Detector{n: x} }
func helper(x int) int {
	if x > 0 { return x * 2 }
	return 0
}`
	tests := []struct {
		name       string
		testSrc    string
		wantCount  int
		wantSymbol string
	}{
		{
			name: "emits-single-finding-across-three-ancestor-tests",
			testSrc: `package sample
import "testing"
func TestExportedC(t *testing.T) { _ = Exported(3) }
func TestExportedA(t *testing.T) { _ = Exported(1) }
func TestExportedB(t *testing.T) { _ = Exported(2) }
func TestHelper(t *testing.T) {
	if helper(2) != 4 { t.Fatal("bad") }
}`,
			wantCount:  1,
			wantSymbol: "layer-test:a_test.go:TestHelper|a_test.go:TestExportedA,a_test.go:TestExportedB,a_test.go:TestExportedC",
		},
		{
			name: "skips-constructor-helper-newHelper",
			testSrc: `package sample
import "testing"
func TestExported(t *testing.T) { _ = Exported(1) }
func TestNewHelper(t *testing.T) {
	if newHelper(2) == nil { t.Fatal("nil") }
}`,
			wantCount: 0,
		},
		{
			name: "skips-test-that-also-calls-exported-prod",
			testSrc: `package sample
import "testing"
func TestExported(t *testing.T) { _ = Exported(1) }
func TestHelperWithExportedSetup(t *testing.T) {
	_ = helper(2)
	_ = Exported(2)
}`,
			wantCount: 0,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeMultiPkgFixture(t, map[string]string{
				"a.go":      prodHelper,
				"a_test.go": tt.testSrc,
			}, dupOptions{checkInterfaces: true})
			hits := countRuleFindings(rep.RuleFindings, "redundant-layer-test")
			if len(hits) != tt.wantCount {
				t.Fatalf("got %d findings (%+v), want %d", len(hits), hits, tt.wantCount)
			}
			if tt.wantSymbol != "" && hits[0].Symbol != tt.wantSymbol {
				t.Fatalf("symbol=%q, want %q", hits[0].Symbol, tt.wantSymbol)
			}
		})
	}
}

func TestDupRules_DuplicateStructTypedFieldsAndMinNonMeta(t *testing.T) {
	tests := []struct {
		name     string
		src      string
		wantFlag bool
	}{
		{
			name: "skips-two-field-structs",
			src: `package sample
type Rows struct { Inserted int; Deleted int }
type Counts struct { Inserted int; Deleted int }`,
			wantFlag: false,
		},
		{
			name: "skips-same-field-names-with-different-types",
			src: `package sample
import "sync"
type MutexBox struct { mu sync.Mutex; a int; b int }
type RWMutexBox struct { mu sync.RWMutex; a int; b int }`,
			wantFlag: false,
		},
		{
			name: "flags-three-identical-typed-non-meta-fields",
			src: `package sample
type Alpha struct { Host string; Port int; Region string }
type Beta struct { Host string; Port int; Region string }`,
			wantFlag: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeMultiPkgFixture(t, map[string]string{"a.go": tt.src}, dupOptions{checkInterfaces: true})
			var found bool
			for _, f := range rep.RuleFindings {
				if f.Source == "astcheck:dup-code:duplicate-struct" || f.Source == "astcheck:dup-code:similar-struct" {
					found = true
				}
			}
			if found != tt.wantFlag {
				t.Fatalf("duplicate-struct found=%v, want %v (findings=%+v)", found, tt.wantFlag, rep.RuleFindings)
			}
		})
	}
}

func TestDuplicateTestMatrix_ExportedBranchingCallerExempt(t *testing.T) {
	matrixTest := func(fnA, fnB string) string {
		return "package sample\nimport \"testing\"\n" +
			"func TestA(t *testing.T) {\n" +
			"\tfor _, tc := range []struct{ name string; in, want int }{{`a`, 1, 2}} {\n" +
			"\t\tt.Run(tc.name, func(t *testing.T) {\n" +
			"\t\t\tgot, err := " + fnA + "(tc.in)\n" +
			"\t\t\tif err != nil { t.Fatal(err) }\n" +
			"\t\t\tif got != tc.want { t.Fatalf(`got %d`, got) }\n" +
			"\t\t})\n\t}\n}\n" +
			"func TestB(t *testing.T) {\n" +
			"\tfor _, tc := range []struct{ name string; in, want int }{{`a`, 1, 2}} {\n" +
			"\t\tt.Run(tc.name, func(t *testing.T) {\n" +
			"\t\t\tgot, err := " + fnB + "(tc.in)\n" +
			"\t\t\tif err != nil { t.Fatal(err) }\n" +
			"\t\t\tif got != tc.want { t.Fatalf(`got %d`, got) }\n" +
			"\t\t})\n\t}\n}\n"
	}
	tests := []struct {
		name     string
		prodSrc  string
		fnA, fnB string
		wantFlag bool
	}{
		{
			name: "skips-branching-exported-caller-to-exported-callee",
			prodSrc: `package sample
func ParseEnumOrBool(x int) (int, error) {
	if x == 0 { return 1, nil }
	if x < 0 { return -1, nil }
	return ParseEnum(x)
}
func ParseEnum(x int) (int, error) { return x + 1, nil }`,
			fnA:      "ParseEnumOrBool",
			fnB:      "ParseEnum",
			wantFlag: false,
		},
		{
			name: "flags-exported-caller-to-unexported-callee",
			prodSrc: `package sample
func ParsePublic(x int) (int, error) {
	if x == 0 { return 1, nil }
	if x < 0 { return -1, nil }
	return parsePrivate(x)
}
func parsePrivate(x int) (int, error) { return x + 1, nil }`,
			fnA:      "ParsePublic",
			fnB:      "parsePrivate",
			wantFlag: true,
		},
		{
			name: "flags-thin-outer-to-exported-inner",
			prodSrc: `package sample
func Outer(x int) (int, error) { return Inner(x) }
func Inner(x int) (int, error) { return x + 1, nil }`,
			fnA:      "Outer",
			fnB:      "Inner",
			wantFlag: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeMultiPkgFixture(t, map[string]string{
				"a.go":      tt.prodSrc,
				"a_test.go": matrixTest(tt.fnA, tt.fnB),
			}, dupOptions{checkInterfaces: true})
			hits := countRuleFindings(rep.RuleFindings, "duplicate-test-matrix")
			if (len(hits) > 0) != tt.wantFlag {
				t.Fatalf("duplicate-test-matrix hits=%+v, wantFlag=%v", hits, tt.wantFlag)
			}
		})
	}
}

func TestDuplicateTestMatrix_SharedPrivateHelperSiblings(t *testing.T) {
	prodSrc := strings.Join([]string{
		`package store`,
		`import ("errors"; "strings")`,
		`func buildSharedKey(tenant, raw string) (string, error) {`,
		`	if strings.TrimSpace(tenant) == "" { return "", errors.New("empty tenant") }`,
		`	if strings.TrimSpace(raw) == "" { return "", errors.New("empty key") }`,
		`	if strings.Contains(raw, "/") { return "", errors.New("invalid slash") }`,
		`	return strings.ToLower(tenant) + ":" + strings.TrimSpace(raw), nil`,
		`}`,
		`func GetItem(items map[string]string, tenant, raw string) (string, error) {`,
		`	key, err := buildSharedKey(tenant, raw)`,
		`	if err != nil { return "", err }`,
		`	return items[key], nil`,
		`}`,
		`func DeleteItem(items map[string]string, tenant, raw string) error {`,
		`	key, err := buildSharedKey(tenant, raw)`,
		`	if err != nil { return err }`,
		`	delete(items, key)`,
		`	return nil`,
		`}`,
	}, "\n")

	matrixFunc := func(name, setup, call string) string {
		return strings.Join([]string{
			"func " + name + "(t *testing.T) {",
			setup,
			"	cases := []struct{ name, tenant, raw string; wantErr bool }{",
			`		{name: "empty-tenant", tenant: "", raw: "alpha", wantErr: true},`,
			`		{name: "empty-raw", tenant: "acme", raw: "", wantErr: true},`,
			`		{name: "slash-raw", tenant: "acme", raw: "a/b", wantErr: true},`,
			`		{name: "valid-key", tenant: "acme", raw: "alpha", wantErr: false},`,
			"	}",
			"	for _, tc := range cases {",
			"		t.Run(tc.name, func(t *testing.T) {",
			"			" + call,
			`			if (err != nil) != tc.wantErr { t.Fatalf("err=%v, wantErr=%v", err, tc.wantErr) }`,
			"		})",
			"	}",
			"}",
		}, "\n")
	}

	keyMatrix := matrixFunc("TestBuildSharedKey", "", "_, err := buildSharedKey(tc.tenant, tc.raw)")
	itemsSetup := `	items := map[string]string{"acme:alpha": "v1"}`
	replayedTestsSrc := strings.Join([]string{
		`package store`,
		`import "testing"`,
		keyMatrix,
		matrixFunc("TestGetItem", itemsSetup, "_, err := GetItem(items, tc.tenant, tc.raw)"),
		matrixFunc("TestDeleteItem", itemsSetup, "err := DeleteItem(items, tc.tenant, tc.raw)"),
	}, "\n")

	leanTestsSrc := strings.Join([]string{
		`package store`,
		`import "testing"`,
		keyMatrix,
		`func TestGetItem(t *testing.T) {`,
		itemsSetup,
		`	got, err := GetItem(items, "acme", "alpha")`,
		`	if err != nil || got != "v1" { t.Fatalf("GetItem() = %q, %v", got, err) }`,
		`}`,
		`func TestDeleteItem(t *testing.T) {`,
		itemsSetup,
		`	if err := DeleteItem(items, "acme", "alpha"); err != nil { t.Fatalf("err=%v", err) }`,
		`	if _, ok := items["acme:alpha"]; ok { t.Fatalf("expected deleted") }`,
		`}`,
	}, "\n")

	tests := []struct {
		name        string
		testSrc     string
		wantSymbols []string
	}{
		{
			name:    "flags-all-three-pairs-when-siblings-replay-shared-helper-matrix",
			testSrc: replayedTestsSrc,
			wantSymbols: []string{
				"test-matrix:store_test.go:TestBuildSharedKey|store_test.go:TestDeleteItem",
				"test-matrix:store_test.go:TestBuildSharedKey|store_test.go:TestGetItem",
				"test-matrix:store_test.go:TestDeleteItem|store_test.go:TestGetItem",
			},
		},
		{
			name:        "passes-when-callers-keep-lean-wiring-tests",
			testSrc:     leanTestsSrc,
			wantSymbols: nil,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeMultiPkgFixture(t, map[string]string{
				"store.go":      prodSrc,
				"store_test.go": tt.testSrc,
			}, dupOptions{checkInterfaces: true})
			hits := countRuleFindings(rep.RuleFindings, "duplicate-test-matrix")
			if len(hits) != len(tt.wantSymbols) {
				t.Fatalf("duplicate-test-matrix count=%d, want=%d; hits=%+v", len(hits), len(tt.wantSymbols), hits)
			}
			gotSymbols := make(map[string]RuleFinding, len(hits))
			for _, h := range hits {
				if h.Severity != "advisory" {
					t.Fatalf("expected advisory severity, got %+v", h)
				}
				gotSymbols[h.Symbol] = h
			}
			for _, sym := range tt.wantSymbols {
				if _, ok := gotSymbols[sym]; !ok {
					t.Fatalf("missing expected symbol %q in hits=%+v", sym, hits)
				}
			}
		})
	}
}

func TestRedundantLayerTest_ZeroMethodBagConstructorNotExempt(t *testing.T) {
	tests := []struct {
		name       string
		files      map[string]string
		wantCount  int
		wantSymbol string
	}{
		{
			name: "flags-direct-test-of-unexported-zero-method-bag-constructor",
			files: map[string]string{
				"scope.go": `package sample
type searchScope struct {
	setting   string
	indexName string
	tag       string
	limit     int
}
func newSearchScope(cfg string) searchScope {
	return searchScope{setting: cfg, indexName: "idx", tag: "t", limit: 10}
}
func NewMainSearch(cfg string) string {
	scope := newSearchScope(cfg)
	return scope.setting + scope.indexName
}
`,
				"scope_test.go": `package sample
import "testing"
func TestNewMainSearch(t *testing.T) {
	if NewMainSearch("a") == "" { t.Fatal("empty") }
}
func TestNewSearchScope(t *testing.T) {
	s := newSearchScope("a")
	if s.setting != "a" { t.Fatal("bad") }
}
`,
			},
			wantCount:  1,
			wantSymbol: "layer-test:scope_test.go:TestNewSearchScope|scope_test.go:TestNewMainSearch",
		},
		{
			name: "exempts-constructor-returning-struct-with-methods",
			files: map[string]string{
				"builder.go": `package sample
type sourceBuilder struct {
	setting   string
	indexName string
	tag       string
	limit     int
}
func (b *sourceBuilder) Build() string { return b.setting + b.indexName }
func newSourceBuilder(cfg string) *sourceBuilder {
	return &sourceBuilder{setting: cfg, indexName: "idx", tag: "t", limit: 10}
}
func NewMainSearch(cfg string) string {
	return newSourceBuilder(cfg).Build()
}
`,
				"builder_test.go": `package sample
import "testing"
func TestNewMainSearch(t *testing.T) {
	if NewMainSearch("a") == "" { t.Fatal("empty") }
}
func TestNewSourceBuilder(t *testing.T) {
	b := newSourceBuilder("a")
	if b.Build() == "" { t.Fatal("bad") }
}
`,
			},
			wantCount: 0,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeMultiPkgFixture(t, tt.files, dupOptions{checkInterfaces: true})
			hits := countRuleFindings(rep.RuleFindings, "redundant-layer-test")
			if len(hits) != tt.wantCount {
				t.Fatalf("redundant-layer-test count=%d, want=%d; hits=%+v", len(hits), tt.wantCount, hits)
			}
			if tt.wantSymbol != "" && hits[0].Symbol != tt.wantSymbol {
				t.Fatalf("symbol=%q, want %q", hits[0].Symbol, tt.wantSymbol)
			}
		})
	}
}
