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
	var sources []string
	for _, f := range rep.RuleFindings {
		if f.Rule == "dup-code" {
			sources = append(sources, f.Source+":"+f.Symbol)
		}
	}
	joined := strings.Join(sources, ",")
	if !strings.Contains(joined, "parallel-method:pair:itemScope.build|mainScope.build") {
		t.Fatalf("expected parallel-method on build, got=%v", sources)
	}
	if strings.Contains(joined, "UnmarshalJSON") {
		t.Fatalf("standard interface method UnmarshalJSON must be exempt, got=%v", sources)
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
