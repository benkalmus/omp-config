package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func analyzeLayerFixture(t *testing.T, files map[string]string) Report {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		full := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", name, err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	rep, err := analyzeDir(dir, "", "", false)
	if err != nil {
		t.Fatalf("analyzeDir: %v", err)
	}
	return rep
}

func assertRuleOutcome(t *testing.T, rep Report, rule, wantSev, wantMsg string) {
	t.Helper()
	f, hit := findRule(rep.RuleFindings, rule)
	if wantSev == "" {
		if hit {
			t.Fatalf("unexpected %s finding: %+v", rule, f)
		}
		return
	}
	if !hit {
		t.Fatalf("expected %s finding, got %+v", rule, rep.RuleFindings)
	}
	if f.Severity != wantSev {
		t.Fatalf("severity = %q, want %q", f.Severity, wantSev)
	}
	if f.Source != "astcheck:"+rule {
		t.Fatalf("source = %q, want %q", f.Source, "astcheck:"+rule)
	}
	if wantMsg != "" && !strings.Contains(f.Message, wantMsg) {
		t.Fatalf("message %q missing %q", f.Message, wantMsg)
	}
}

func TestTestLayerRules_DuplicateStandaloneTest(t *testing.T) {
	prod := "package p\ntype Item struct { Name string; Count int }\n" +
		"func Parse(s string) (Item, error) { return Item{Name: s, Count: 1}, nil }\n" +
		"func Format(s string) (Item, error) { return Item{Name: s, Count: 2}, nil }\n"

	dupTests := strings.Join([]string{
		`package p`,
		`import "testing"`,
		`func TestParseAlpha(t *testing.T) {`,
		`	got, err := Parse("alpha")`,
		`	if err != nil { t.Fatalf("err: %v", err) }`,
		`	if got.Name != "alpha" { t.Errorf("name=%q", got.Name) }`,
		`	if got.Count != 1 { t.Errorf("count=%d", got.Count) }`,
		`}`,
		`func TestParseBeta(t *testing.T) {`,
		`	got, err := Parse("beta")`,
		`	if err != nil { t.Fatalf("err: %v", err) }`,
		`	if got.Name != "beta" { t.Errorf("name=%q", got.Name) }`,
		`	if got.Count != 1 { t.Errorf("count=%d", got.Count) }`,
		`}`,
	}, "\n")

	diffCalleeTests := strings.Replace(dupTests, `Parse("beta")`, `Format("beta")`, 1)

	matrixTests := strings.Join([]string{
		`package p`,
		`import "testing"`,
		`func TestParseTable(t *testing.T) {`,
		`	for _, in := range []string{"alpha", "beta"} {`,
		`		got, err := Parse(in)`,
		`		if err != nil { t.Fatalf("err: %v", err) }`,
		`		if got.Name != in { t.Errorf("name=%q", got.Name) }`,
		`		if got.Count != 1 { t.Errorf("count=%d", got.Count) }`,
		`	}`,
		`}`,
	}, "\n")

	tests := []struct {
		name    string
		testSrc string
		wantSev string
		wantMsg string
	}{
		{
			name:    "flags-duplicate-standalone-tests",
			testSrc: dupTests,
			wantSev: "advisory",
			wantMsg: "replay the same setup and assertion skeleton",
		},
		{
			name:    "allows-distinct-production-callees",
			testSrc: diffCalleeTests,
		},
		{
			name:    "ignores-table-matrix-test",
			testSrc: matrixTests,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeLayerFixture(t, map[string]string{
				"p.go":      prod,
				"p_test.go": tt.testSrc,
			})
			assertRuleOutcome(t, rep, "duplicate-standalone-test", tt.wantSev, tt.wantMsg)
		})
	}
}

func TestTestLayerRules_IntraTableDuplicateRow(t *testing.T) {
	prod := "package p\nfunc Add(a, b int) int { return a + b }\n"

	keyedDup := strings.Join([]string{
		`package p`,
		`import "testing"`,
		`func TestAddKeyed(t *testing.T) {`,
		`	cases := []struct{ name string; a, b, want int }{`,
		`		{name: "first", a: 1, b: 2, want: 3},`,
		`		{name: "second", a: 1, b: 2, want: 3},`,
		`	}`,
		`	for _, tc := range cases {`,
		`		if Add(tc.a, tc.b) != tc.want { t.Fail() }`,
		`	}`,
		`}`,
	}, "\n")

	positionalDup := strings.Join([]string{
		`package p`,
		`import "testing"`,
		`func TestAddPositional(t *testing.T) {`,
		`	cases := []struct{ name string; a, b int }{`,
		`		{"first", 1, 2},`,
		`		{"second", 1, 2},`,
		`	}`,
		`	for _, tc := range cases { _ = Add(tc.a, tc.b) }`,
		`}`,
	}, "\n")

	distinctRows := strings.Join([]string{
		`package p`,
		`import "testing"`,
		`func TestAddDistinct(t *testing.T) {`,
		`	cases := []struct{ name string; a, b, want int }{`,
		`		{name: "first", a: 1, b: 2, want: 3},`,
		`		{name: "second", a: 2, b: 3, want: 5},`,
		`	}`,
		`	for _, tc := range cases {`,
		`		if Add(tc.a, tc.b) != tc.want { t.Fail() }`,
		`	}`,
		`}`,
	}, "\n")

	dynamicCallRows := strings.Join([]string{
		`package p`,
		`import "testing"`,
		`func mk(v int) int { return v }`,
		`func TestAddDynamic(t *testing.T) {`,
		`	cases := []struct{ name string; a, b int }{`,
		`		{name: "first", a: mk(1), b: 2},`,
		`		{name: "second", a: mk(1), b: 2},`,
		`	}`,
		`	for _, tc := range cases { _ = Add(tc.a, tc.b) }`,
		`}`,
	}, "\n")

	tests := []struct {
		name    string
		testSrc string
		wantSev string
		wantMsg string
	}{
		{
			name:    "flags-keyed-duplicate-row",
			testSrc: keyedDup,
			wantSev: "advisory",
			wantMsg: "has duplicate row payload at line",
		},
		{
			name:    "flags-positional-duplicate-row",
			testSrc: positionalDup,
			wantSev: "advisory",
			wantMsg: "has duplicate row payload at line",
		},
		{
			name:    "allows-distinct-rows",
			testSrc: distinctRows,
		},
		{
			name:    "skips-dynamic-call-rows",
			testSrc: dynamicCallRows,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeLayerFixture(t, map[string]string{
				"p.go":      prod,
				"p_test.go": tt.testSrc,
			})
			assertRuleOutcome(t, rep, "intra-table-duplicate-row", tt.wantSev, tt.wantMsg)
		})
	}
}

func TestTestLayerRules_WeakTestAssertion(t *testing.T) {
	prod := strings.Join([]string{
		`package p`,
		`func EvalQuad(s string) (string, int, bool, error) { return s, 1, true, nil }`,
		`func EvalTriple(s string) (string, int, error) { return s, 1, nil }`,
		`func EvalPair(s string) (string, error) { return s, nil }`,
	}, "\n")

	tests := []struct {
		name    string
		body    string
		wantSev string
		wantMsg string
	}{
		{
			name:    "flags-two-blanks-in-quad-return",
			body:    `a, _, _, err := EvalQuad("x"); if err != nil || a == "" { t.Fail() }`,
			wantSev: "error",
			wantMsg: "discards 2 return values of EvalQuad",
		},
		{
			name:    "flags-two-blanks-in-triple-return",
			body:    `_, _, err := EvalTriple("x"); if err != nil { t.Fail() }`,
			wantSev: "error",
			wantMsg: "discards 2 return values of EvalTriple",
		},
		{
			name: "allows-single-blank-in-triple-return",
			body: `a, _, err := EvalTriple("x"); if err != nil || a == "" { t.Fail() }`,
		},
		{
			name: "allows-two-blanks-in-pair-cleanup",
			body: `_, _ = EvalPair("x")`,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			testSrc := fmt.Sprintf("package p\nimport \"testing\"\nfunc TestCheck(t *testing.T) { %s }\n", tt.body)
			rep := analyzeLayerFixture(t, map[string]string{
				"p.go":      prod,
				"p_test.go": testSrc,
			})
			assertRuleOutcome(t, rep, "weak-test-assertion", tt.wantSev, tt.wantMsg)
		})
	}
}

func TestTestLayerRules_TautologicalMockMatrix(t *testing.T) {
	prod := "package p\nfunc Compute(x int) int { return x + 1 }\n"
	mockHelper := strings.Join([]string{
		`type mockClient struct{}`,
		`func (m *mockClient) On(name string) *mockClient { return m }`,
		`func (m *mockClient) Return(v int) *mockClient { return m }`,
		`func (m *mockClient) Get() int { return 1 }`,
	}, "\n")

	tests := []struct {
		name    string
		body    string
		wantSev string
		wantMsg string
	}{
		{
			name:    "flags-mock-only-expectations",
			body:    `m := &mockClient{}; m.On("A").Return(1); m.On("B").Return(2); if m.Get() != 1 { t.Fail() }`,
			wantSev: "advisory",
			wantMsg: "without calling real in-unit production logic",
		},
		{
			name: "allows-mocks-with-real-prod-call",
			body: `m := &mockClient{}; m.On("A").Return(1); m.On("B").Return(2); if Compute(m.Get()) != 2 { t.Fail() }`,
		},
		{
			name: "allows-small-mock-setup",
			body: `m := &mockClient{}; m.On("A").Return(1); if m.Get() != 1 { t.Fail() }`,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			testSrc := fmt.Sprintf("package p\nimport \"testing\"\n%s\nfunc TestMock(t *testing.T) { %s }\n", mockHelper, tt.body)
			rep := analyzeLayerFixture(t, map[string]string{
				"p.go":      prod,
				"p_test.go": testSrc,
			})
			assertRuleOutcome(t, rep, "tautological-mock-matrix", tt.wantSev, tt.wantMsg)
		})
	}
}

func TestTestLayerRules_E2EErrorMatrix(t *testing.T) {
	fourStatusRows := strings.Join([]string{
		`package p`,
		`import "testing"`,
		`func TestAPIErrors(t *testing.T) {`,
		`	cases := []struct{ name string; code int }{`,
		`		{name: "bad", code: 400},`,
		`		{name: "unauth", code: 401},`,
		`		{name: "forbid", code: 403},`,
		`		{name: "unproc", code: 422},`,
		`	}`,
		`	for _, tc := range cases { _ = tc.code }`,
		`}`,
	}, "\n")

	threeStatusRows := strings.Join([]string{
		`package p`,
		`import "testing"`,
		`func TestAPIErrors(t *testing.T) {`,
		`	cases := []struct{ name string; code int }{`,
		`		{name: "bad", code: 400},`,
		`		{name: "unauth", code: 401},`,
		`		{name: "forbid", code: 403},`,
		`	}`,
		`	for _, tc := range cases { _ = tc.code }`,
		`}`,
	}, "\n")

	taggedFourWantErr := "//go:build e2e\n\n" + strings.Join([]string{
		`package p`,
		`import "testing"`,
		`func TestBuildTagE2E(t *testing.T) {`,
		`	cases := []struct{ name string; wantErr bool }{`,
		`		{name: "a", wantErr: true},`,
		`		{name: "b", wantErr: true},`,
		`		{name: "c", wantErr: true},`,
		`		{name: "d", wantErr: true},`,
		`	}`,
		`	for _, tc := range cases { _ = tc.wantErr }`,
		`}`,
	}, "\n")

	tests := []struct {
		name     string
		fileName string
		testSrc  string
		wantSev  string
		wantMsg  string
	}{
		{
			name:     "flags-e2e-suffix-with-four-4xx-rows",
			fileName: "api_e2e_test.go",
			testSrc:  fourStatusRows,
			wantSev:  "advisory",
			wantMsg:  "sweeps 4 error/4xx cases",
		},
		{
			name:     "flags-e2e-build-tag-with-four-want-err-rows",
			fileName: "api_test.go",
			testSrc:  taggedFourWantErr,
			wantSev:  "advisory",
			wantMsg:  "sweeps 4 error/4xx cases",
		},
		{
			name:     "flags-e2e-dir-with-four-4xx-rows",
			fileName: "e2e/api_test.go",
			testSrc:  fourStatusRows,
			wantSev:  "advisory",
			wantMsg:  "sweeps 4 error/4xx cases",
		},
		{
			name:     "allows-three-4xx-rows-in-e2e",
			fileName: "api_e2e_test.go",
			testSrc:  threeStatusRows,
		},
		{
			name:     "allows-four-4xx-rows-in-unit-test",
			fileName: "api_test.go",
			testSrc:  fourStatusRows,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeLayerFixture(t, map[string]string{
				"p.go":      "package p\nfunc Ping() {}\n",
				tt.fileName: tt.testSrc,
			})
			assertRuleOutcome(t, rep, "e2e-error-matrix", tt.wantSev, tt.wantMsg)
		})
	}
}

func TestDesignRules_NoHardcodedPath(t *testing.T) {
	macPath := "/" + "Users/alice/app.yaml"
	linuxPath := "/" + "home/alice/.config/app.yaml"
	winPath := "C:" + "\\Users\\alice\\app.yaml"
	envPath := "CONFIG=/" + "Users/alice/app.yaml"
	tildePath := "~" + "/config/app.yaml"
	urlPath := "https://example.com/" + "Users/alice/profile"
	tildeProse := "~" + "/repos/omp-config in docs"

	tests := []struct {
		name     string
		fileName string
		lit      string
		wantSev  string
		wantMsg  string
	}{
		{
			name:     "flags-macos-home-path-in-prod",
			fileName: "p.go",
			lit:      macPath,
			wantSev:  "error",
			wantMsg:  "hardcoded path",
		},
		{
			name:     "flags-linux-home-path-in-test",
			fileName: "p_test.go",
			lit:      linuxPath,
			wantSev:  "error",
			wantMsg:  "hardcoded path",
		},
		{
			name:     "flags-windows-home-path",
			fileName: "p.go",
			lit:      winPath,
			wantSev:  "error",
			wantMsg:  "hardcoded path",
		},
		{
			name:     "flags-env-assigned-home-path",
			fileName: "p.go",
			lit:      envPath,
			wantSev:  "error",
			wantMsg:  "hardcoded path",
		},
		{
			name:     "flags-tilde-path-in-prod",
			fileName: "p.go",
			lit:      tildePath,
			wantSev:  "error",
			wantMsg:  "hardcoded path",
		},
		{
			name:     "allows-rest-route-users-list",
			fileName: "p.go",
			lit:      "/users/list",
		},
		{
			name:     "allows-rest-route-users-param",
			fileName: "p.go",
			lit:      "/users/:id",
		},
		{
			name:     "allows-rest-route-home",
			fileName: "p.go",
			lit:      "/home",
		},
		{
			name:     "allows-system-tmp-path",
			fileName: "p.go",
			lit:      "/tmp/work/out.json",
		},
		{
			name:     "allows-url-containing-users",
			fileName: "p.go",
			lit:      urlPath,
		},
		{
			name:     "flags-tilde-path-in-test",
			fileName: "p_test.go",
			lit:      tildePath,
			wantSev:  "error",
			wantMsg:  "hardcoded path",
		},
		{
			name:     "flags-tilde-prose-with-path",
			fileName: "p.go",
			lit:      tildeProse,
			wantSev:  "error",
			wantMsg:  "hardcoded path",
		},
		{
			name:     "flags-private-var-folders",
			fileName: "p.go",
			lit:      "/" + "private/var/folders/ab/cd/T/out.json",
			wantSev:  "error",
			wantMsg:  "hardcoded path",
		},
		{
			name:     "allows-linuxbrew-prefix",
			fileName: "p.go",
			lit:      "/" + "home/linuxbrew/.linuxbrew/bin",
		},
		{
			name:     "allows-bare-tilde-prefix",
			fileName: "p.go",
			lit:      "~" + "/",
		},
		{
			name:     "allows-tilde-doc-placeholder",
			fileName: "p.go",
			lit:      "~" + "/...",
		},
		{
			name:     "allows-tilde-env-placeholder",
			fileName: "p.go",
			lit:      "~" + "/${APP_DIR}",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			src := fmt.Sprintf("package p\nfunc Path() string { return %q }\n", tt.lit)
			rep := analyzeLayerFixture(t, map[string]string{
				tt.fileName: src,
			})
			assertRuleOutcome(t, rep, "no-hardcoded-path", tt.wantSev, tt.wantMsg)
		})
	}
}

func TestTableSpacedSubtestsAndBranchingTableTest(t *testing.T) {
	prod := "package p\nfunc Run(x int) (int, error) { return x, nil }\n"
	spacedSliceAndBranch := strings.Join([]string{
		`package p`,
		`import "testing"`,
		`func TestRun(t *testing.T) {`,
		`	tests := []struct{ name string; wantFallback bool }{`,
		`		{name: "clean-dash", wantFallback: false},`,
		`		{name: "has spaces here", wantFallback: true},`,
		`	}`,
		`	for _, tt := range tests {`,
		`		t.Run(tt.name, func(t *testing.T) {`,
		`			got, _ := Run(1)`,
		`			if tt.wantFallback {`,
		`				if got != 1 { t.Fatalf("fallback=%d", got) }`,
		`			} else {`,
		`				if got != 1 { t.Errorf("normal=%d", got) }`,
		`			}`,
		`		})`,
		`	}`,
		`}`,
	}, "\n")

	spacedMapNoBranch := strings.Join([]string{
		`package p`,
		`import "testing"`,
		`func TestRunMap(t *testing.T) {`,
		`	tests := map[string]struct{ in int }{`,
		`		"map key with spaces": {in: 1},`,
		`	}`,
		`	for name, tc := range tests {`,
		`		t.Run(name, func(t *testing.T) {`,
		`			got, err := Run(tc.in)`,
		`			if err != nil { t.Fatalf("err=%v", err) }`,
		`			if got != 1 { t.Errorf("got=%d", got) }`,
		`		})`,
		`	}`,
		`}`,
	}, "\n")

	rep1 := analyzeLayerFixture(t, map[string]string{"p.go": prod, "p_test.go": spacedSliceAndBranch})
	if len(rep1.SpacedSubtests) != 1 || rep1.SpacedSubtests[0].Name != "has spaces here" {
		t.Fatalf("SpacedSubtests = %+v, want [has spaces here]", rep1.SpacedSubtests)
	}
	assertRuleOutcome(t, rep1, "branching-table-test", "advisory", "branches with if/else on case variable")

	rep2 := analyzeLayerFixture(t, map[string]string{"p.go": prod, "p_test.go": spacedMapNoBranch})
	if len(rep2.SpacedSubtests) != 1 || rep2.SpacedSubtests[0].Name != "map key with spaces" {
		t.Fatalf("map SpacedSubtests = %+v, want [map key with spaces]", rep2.SpacedSubtests)
	}
	assertRuleOutcome(t, rep2, "branching-table-test", "", "")
}

func TestBodylessStubAndNonDefaultConstPath(t *testing.T) {
	src := strings.Join([]string{
		`package p`,
		`const DefaultLogDir = "/var/log/default"`,
		`const logDir = "/var/log/app"`,
		`func stub(x int) int`,
		`func Dir() string { return logDir + DefaultLogDir }`,
	}, "\n")
	rep := analyzeLayerFixture(t, map[string]string{"p.go": src})
	var pathHits []RuleFinding
	for _, rf := range rep.RuleFindings {
		if rf.Rule == "no-hardcoded-path" && rf.Severity == "error" {
			pathHits = append(pathHits, rf)
		}
	}
	if len(pathHits) != 1 || !strings.Contains(pathHits[0].Message, "/var/log/app") {
		t.Fatalf("pathHits = %+v, want exactly 1 hit for /var/log/app (DefaultLogDir exempt)", pathHits)
	}
}
