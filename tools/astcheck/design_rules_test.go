package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func analyzeFixture(t *testing.T, files map[string]string) Report {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		full := filepath.Join(dir, name)
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	rep, err := analyzeDir(dir, "", "", true)
	if err != nil {
		t.Fatalf("analyzeDir: %v", err)
	}
	return rep
}

func hasRule(findings []RuleFinding, rule string) bool {
	for _, f := range findings {
		if f.Rule == rule {
			return true
		}
	}
	return false
}

func findRule(findings []RuleFinding, rule string) (RuleFinding, bool) {
	for _, f := range findings {
		if f.Rule == rule {
			return f, true
		}
	}
	return RuleFinding{}, false
}

func TestDesignRules_ModeParam(t *testing.T) {
	tests := []struct {
		name           string
		src            string
		wantSev        string
		wantMsgContain string
	}{
		{
			name: "advisory-caller-local-computed-bool-mode-param",
			src: `package p
func Run(kind string) error {
	onlyID := kind == "a"
	return checkProvider(kind, onlyID)
}
func checkProvider(k string, onlyID bool) error {
	if onlyID { return nil }
	return nil
}`,
			wantSev:        "advisory",
			wantMsgContain: "(caller-computed); double-check",
		},
		{
			name: "error-literal-bool-mode-param",
			src: `package p
func Run() error {
	_ = checkMode(true)
	return checkMode(false)
}
func checkMode(strict bool) error {
	if strict { return nil }
	return nil
}`,
			wantSev:        "error",
			wantMsgContain: "(literal call args)",
		},
		{
			name: "error-split-string-literal-mode-param",
			src: `package p
func Run() error {
	_ = checkRole("main")
	return checkRole("injected")
}
func checkRole(role string) error {
	if role == "main" { return nil }
	return nil
}`,
			wantSev:        "error",
			wantMsgContain: "(literal call args)",
		},
		{
			name: "exempts-selector-forwarded-receiver-and-param-field",
			src: `package p
type scope struct { ignoreLimits bool }
func (s scope) Run(other scope) error {
	_ = checkItems(s.ignoreLimits)
	return checkItems(other.ignoreLimits)
}
func checkItems(ignoreLimits bool) error {
	if ignoreLimits { return nil }
	return nil
}`,
		},
		{
			name: "exempts-forwarded-exported-bool-param",
			src: `package p
func Validate(ignoreLimits bool) error { return checkItems(ignoreLimits) }
func checkItems(ignoreLimits bool) error {
	if ignoreLimits { return nil }
	return nil
}`,
		},
		{
			name: "exempts-unbranched-label-string-param",
			src: `package p
func Run() string {
	_ = formatMsg("main")
	return formatMsg("injected")
}
func formatMsg(label string) string { return label + ": missing" }`,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeFixture(t, map[string]string{"a.go": tt.src})
			f, found := findRule(rep.RuleFindings, "mode-param")
			if tt.wantSev == "" {
				if found {
					t.Fatalf("unexpected mode-param finding: %+v", f)
				}
				return
			}
			if !found || f.Severity != tt.wantSev || f.Value != 1 || !strings.Contains(f.Message, tt.wantMsgContain) {
				t.Fatalf("mode-param got=(%v, %+v) want sev=%q msg~=%q", found, f, tt.wantSev, tt.wantMsgContain)
			}
		})
	}
}

func TestDesignRules_TypeLifetime(t *testing.T) {
	tests := []struct {
		name     string
		files    map[string]string
		wantFlag bool
	}{
		{
			name: "flags-bloated-unexported-struct-over-10-fields",
			files: map[string]string{
				"a.go": `package p
type bigScope struct {
	f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, f11 int
}
func (s bigScope) run() int { return s.f1 }
func Entry() int { return (bigScope{}).run() }
`,
			},
			wantFlag: true,
		},
		{
			name: "exempts-tagged-dto-over-10-fields",
			files: map[string]string{
				"a.go": `package p
type wirePayload struct {
	F1 int ` + "`json:\"f1\"`" + `
	F2, F3, F4, F5, F6, F7, F8, F9, F10, F11 int
}
func Entry() wirePayload { return wirePayload{} }
`,
			},
			wantFlag: false,
		},
		{
			name: "flags-breadth-one-zero-method-struct-chain",
			files: map[string]string{
				"a.go": `package p
type bag struct { x int }
func Entry() int { return step1(bag{x: 1}) }
func step1(b bag) int { return step2(b) }
func step2(b bag) int { return b.x }
`,
			},
			wantFlag: true,
		},
		{
			name: "flags-one-shot-named-map-type",
			files: map[string]string{
				"a.go": `package p
type seenSet map[string]struct{}
func Entry() int {
	s := seenSet{}
	return len(s)
}
`,
			},
			wantFlag: true,
		},
		{
			name: "exempts-typed-enum-const-type",
			files: map[string]string{
				"a.go": `package p
type sourceRole string
const roleMain sourceRole = "main"
func Entry() sourceRole { return roleMain }
`,
			},
			wantFlag: false,
		},
		{
			name: "single-impl-unexported-interface-is-advisory-not-red",
			files: map[string]string{
				"a.go": `package p
type fetcher interface { Fetch() int }
type realFetcher struct{}
func (realFetcher) Fetch() int { return 1 }
func Entry(f fetcher) int { return f.Fetch() }
`,
			},
			wantFlag: false,
		},
		{
			name: "exempts-unexported-interface-with-test-double-second-impl",
			files: map[string]string{
				"a.go": `package p
type fetcher interface { Fetch() int }
type realFetcher struct{}
func (realFetcher) Fetch() int { return 1 }
func Entry(f fetcher) int { return f.Fetch() }
`,
				"a_test.go": `package p
type fakeFetcher struct{}
func (fakeFetcher) Fetch() int { return 2 }
`,
			},
			wantFlag: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeFixture(t, tt.files)
			got := false
			for _, f := range rep.RuleFindings {
				if f.Rule == "type-lifetime" && f.Severity != "advisory" {
					got = true
				}
			}
			if got != tt.wantFlag {
				t.Fatalf("type-lifetime (red) got=%v want=%v findings=%+v", got, tt.wantFlag, rep.RuleFindings)
			}
		})
	}
}

func TestDesignRules_OneMethodParamBag(t *testing.T) {
	tests := []struct {
		name     string
		src      string
		wantFlag bool
	}{
		{
			name: "flags-5-field-param-bag-with-build-and-internal-helper",
			src: `package p
type recommendSourceFactory struct {
	f1, f2, f3, f4, f5 int
}
func (s recommendSourceFactory) objectIDs() int { return s.f1 + s.f2 }
func (s recommendSourceFactory) build() int { return s.objectIDs() + s.f3 + s.f4 + s.f5 }
func Entry() int { return (recommendSourceFactory{f1: 1}).build() }`,
			wantFlag: true,
		},
		{
			name: "flags-pointer-composite-lit-state-and-options-one-method-bags",
			src: `package p
type externalRetrievalState struct {
	f1, f2, f3, f4, f5 int
}
func (r *externalRetrievalState) processResult() int { return r.f1 + r.f2 + r.f3 + r.f4 + r.f5 }
func Entry() int {
	r := &externalRetrievalState{f1: 1}
	return r.processResult()
}`,
			wantFlag: true,
		},
		{
			name: "flags-options-suffix-one-method-bag-with-zero-type-refs",
			src: `package p
type retrievalOptions struct {
	f1, f2, f3, f4, f5 int
}
func (o *retrievalOptions) apply() int { return o.f1 + o.f2 + o.f3 + o.f4 + o.f5 }
func Entry() int {
	o := &retrievalOptions{f1: 1}
	return o.apply()
}`,
			wantFlag: true,
		},
		{
			name: "allows-5-field-stateful-struct-with-mutex",
			src: `package p
import "sync"
type guardedCache struct {
	mu sync.Mutex
	f1, f2, f3, f4 int
}
func (c *guardedCache) load() int { c.mu.Lock(); defer c.mu.Unlock(); return c.f1 + c.f2 + c.f3 + c.f4 }
func Entry() int { c := &guardedCache{f1: 1}; return c.load() }`,
			wantFlag: false,
		},
		{
			name: "allows-10-field-cohesive-scope-struct-with-3-external-methods",
			src: `package p
type sourceBuilder struct {
	f1, f2, f3, f4, f5, f6, f7, f8, f9, f10 int
}
func (b sourceBuilder) buildPrimary() int { return b.f1 + b.f2 + b.f3 }
func (b sourceBuilder) buildFallback() int { return b.f4 + b.f5 + b.f6 }
func (b sourceBuilder) buildExtra() int { return b.f7 + b.f8 + b.f9 + b.f10 }
func Entry() int {
	b := sourceBuilder{f1: 1}
	return b.buildPrimary() + b.buildFallback() + b.buildExtra()
}`,
			wantFlag: false,
		},
		{
			name: "allows-unexported-struct-with-exported-external-interface-method",
			src: `package p
type resolverTask struct {
	f1, f2, f3, f4, f5, f6, f7, f8 int
}
func (r *resolverTask) resolve() int { return r.f1 + r.f2 }
func (r *resolverTask) Close() error { return nil }
func NewTask() interface{ Close() error } { return &resolverTask{f1: 1} }`,
			wantFlag: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeFixture(t, map[string]string{"a.go": tt.src})
			got := false
			for _, f := range rep.RuleFindings {
				if f.Rule == "type-lifetime" && f.Severity == "error" && f.Value == 1 {
					got = true
				}
			}
			if got != tt.wantFlag {
				t.Fatalf("one-method param-bag got=%v want=%v findings=%+v", got, tt.wantFlag, rep.RuleFindings)
			}
		})
	}
}

func TestDesignRules_TypeLifetimeValueJSON(t *testing.T) {
	tests := []struct {
		name            string
		files           map[string]string
		wantValue       int
		wantJSONContain string
	}{
		{
			name: "single-file-zero-method-bag-emits-value-1",
			files: map[string]string{
				"a.go": `package p
type bag struct { x int }
func Entry() int { return step1(bag{x: 1}) }
func step1(b bag) int { return step2(b) }
func step2(b bag) int { return b.x }
`,
			},
			wantValue:       1,
			wantJSONContain: `"value":1`,
		},
		{
			name: "single-file-one-method-param-bag-emits-value-1",
			files: map[string]string{
				"a.go": `package p
type paramBag struct { f1, f2, f3, f4, f5 int }
func (b paramBag) run() int { return b.f1 + b.f2 + b.f3 + b.f4 + b.f5 }
func Entry() int { return (paramBag{f1: 1}).run() }
`,
			},
			wantValue:       1,
			wantJSONContain: `"value":1`,
		},
		{
			name: "single-file-one-shot-named-type-emits-value-1",
			files: map[string]string{
				"a.go": `package p
type seenSet map[string]struct{}
func Entry() int {
	s := seenSet{}
	return len(s)
}
`,
			},
			wantValue:       1,
			wantJSONContain: `"value":1`,
		},
		{
			name: "multi-file-zero-method-bag-emits-file-breadth",
			files: map[string]string{
				"a.go": `package p
type bag struct { x int }
func Entry() int { return step1(bag{x: 1}) }
`,
				"b.go": `package p
func step1(b bag) int { return step2(b) }
func step2(b bag) int { return b.x }
`,
			},
			wantValue:       2,
			wantJSONContain: `"value":2`,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeFixture(t, tt.files)
			f, found := findRule(rep.RuleFindings, "type-lifetime")
			if !found || f.Severity != "error" || f.Value != tt.wantValue {
				t.Fatalf("type-lifetime got=(%v, %+v) want severity=error value=%d", found, f, tt.wantValue)
			}
			raw, err := json.Marshal(f)
			if err != nil {
				t.Fatalf("json.Marshal: %v", err)
			}
			if !strings.Contains(string(raw), tt.wantJSONContain) {
				t.Fatalf("json %s does not contain %s", raw, tt.wantJSONContain)
			}
		})
	}
}

func TestDesignRules_ThreeZoneAndWeakHelpers(t *testing.T) {
	rep := analyzeFixture(t, map[string]string{
		"a.go": `package p
var onlyHere = 1
type amberPriv struct { f1, f2, f3, f4, f5, f6, f7, f8, f9 int }
type PublicAmber struct { F1, F2, F3, F4, F5, F6, F7, F8, F9, F10, F11, F12, F13, F14 int }
type scope struct { cfg int }
func (s scope) check(cfg int) int { return s.cfg + cfg }
func (s *scope) set(cfg int) { s.cfg = cfg }
func tinyLeaf(x int) int {
	return x + 1
}
func Entry(s scope) int {
	_ = amberPriv{}
	_ = PublicAmber{}
	return s.check(s.cfg) + onlyHere + tinyLeaf(1)
}
`,
	})
	seen := map[string]string{}
	for _, f := range rep.RuleFindings {
		seen[f.Rule+":"+f.Severity] = f.Message
	}
	for _, want := range []string{
		"type-lifetime:advisory",
		"redundant-receiver-param:error",
		"single-caller-leaf:commit-hint",
		"single-use-global:advisory",
	} {
		if _, ok := seen[want]; !ok {
			t.Fatalf("missing expected %q in findings=%+v", want, rep.RuleFindings)
		}
	}
}

func TestDesignRules_RedundantReceiverParam(t *testing.T) {
	tests := []struct {
		name     string
		src      string
		wantFlag bool
	}{
		{
			name: "flags-when-all-calls-pass-same-recv-field",
			src: `package p
type builder struct { headers map[string]string }
func (m *builder) build(x int, headers map[string]string) int { return x + len(headers) }
func Run(m *builder) int {
	return m.build(1, m.headers) + m.build(2, m.headers)
}`,
			wantFlag: true,
		},
		{
			name: "exempts-when-one-call-passes-cloned-field",
			src: `package p
type builder struct { headers map[string]string }
func clone(h map[string]string) map[string]string { return h }
func (m *builder) build(x int, headers map[string]string) int { return x + len(headers) }
func Run(m *builder) int {
	return m.build(1, m.headers) + m.build(2, clone(m.headers))
}`,
			wantFlag: false,
		},
		{
			name: "exempts-when-no-resolved-calls",
			src: `package p
type builder struct { headers map[string]string }
func (m *builder) build(headers map[string]string) int { return len(headers) }`,
			wantFlag: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeFixture(t, map[string]string{"a.go": tt.src})
			f, got := findRule(rep.RuleFindings, "redundant-receiver-param")
			if got != tt.wantFlag {
				t.Fatalf("redundant-receiver-param got=%v want=%v findings=%+v", got, tt.wantFlag, rep.RuleFindings)
			}
			if got && (f.Severity != "error" || f.Value != 1) {
				t.Fatalf("unexpected redundant-receiver-param payload: %+v", f)
			}
		})
	}
}

func TestDesignRules_GeneratedFileSkipped(t *testing.T) {
	rep := analyzeFixture(t, map[string]string{
		"msg.pb.go": `// Code generated by protoc-gen-go. DO NOT EDIT.
package p
type GenMsg struct { f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, f11 int }
func genLeaf(x int) int { return x + 1 }
func Entry() int { _ = GenMsg{}; return genLeaf(1) }`,
	})
	if hasRule(rep.RuleFindings, "type-lifetime") || hasRule(rep.RuleFindings, "single-caller-leaf") {
		t.Fatalf("generated .pb.go file must be skipped, got=%+v", rep.RuleFindings)
	}
}

func TestDesignRules_SingleCallerLeafSharedCoreExempt(t *testing.T) {
	rep := analyzeFixture(t, map[string]string{
		"a.go": `package p
func buildCore(tag string, x int) int { return len(tag) + x }
func buildMain(x int) int { return buildCore("main", x) }
func buildInjected(x int) int { return buildCore("injected", x) }
func tinyLeaf(x int) int { return x + 1 }
func EntryA(x int) int { return buildMain(x) + tinyLeaf(x) }
func EntryB(x int) int { return buildInjected(x) }`,
	})
	var symbols []string
	for _, f := range rep.RuleFindings {
		if f.Rule == "single-caller-leaf" {
			symbols = append(symbols, f.Symbol)
		}
	}
	if len(symbols) != 1 || symbols[0] != "tinyLeaf" {
		t.Fatalf("expected only tinyLeaf as single-caller-leaf (shared-core wrappers exempt), got=%v", symbols)
	}
}

func TestDesignRules_SmartEagerErrorArg(t *testing.T) {
	rep := analyzeFixture(t, map[string]string{
		"a.go": `package p
import (
	"errors"
	"fmt"
)
func checkPresent(x *int, msg string) error {
	if x != nil {
		return nil
	}
	return errors.New(msg)
}
func wrapErr(err error) error { return err }
func Run(xs []*int, err error) error {
	for i, x := range xs {
		_ = checkPresent(x, fmt.Sprintf("missing %d", i))
	}
	if err != nil {
		return wrapErr(fmt.Errorf("failed: %w", err))
	}
	return nil
}
`,
	})
	var hits []RuleFinding
	for _, f := range rep.RuleFindings {
		if f.Rule == "eager-error-arg" {
			hits = append(hits, f)
		}
	}
	if len(hits) != 1 || hits[0].Severity != "commit-hint" {
		t.Fatalf("expected 1 commit-hint eager-error-arg (in loop, not in err!=nil branch), got=%+v", hits)
	}
}

func TestDesignRules_LargeStringLiteral(t *testing.T) {
	row := strings.Repeat("x", 55) + "\n"
	prodBad := strings.Repeat(row, 10) + "end"
	shortMultiline := strings.Repeat("k: v\n", 12) + "end"
	testWarn := strings.Repeat(row, 10) + "end"
	testBad := strings.Repeat(row, 12) + "end"
	rep := analyzeFixture(t, map[string]string{
		"a.go":      "package sample\nvar Bad = `" + prodBad + "`\nvar OkShort = `" + shortMultiline + "`\n",
		"a_test.go": "package sample\nvar WarnTest = `" + testWarn + "`\nvar BadTest = `" + testBad + "`\n",
		"gen.go":    "// Code generated by tool. DO NOT EDIT.\npackage sample\nvar Gen = `" + prodBad + "`\n",
	})
	var errs, advs int
	for _, f := range rep.RuleFindings {
		if f.Rule != "large-string-literal" {
			continue
		}
		if f.File == "gen.go" {
			t.Fatalf("generated file must be exempt: %+v", f)
		}
		if f.Severity == "error" {
			errs++
		} else if f.Severity == "advisory" {
			advs++
		}
	}
	if errs != 2 || advs != 1 {
		t.Fatalf("expected 2 error (1 prod + 1 test>12L&625c) and 1 advisory (test 11L&553c), got errs=%d advs=%d findings=%+v", errs, advs, rep.RuleFindings)
	}
	before := analyzeFixture(t, map[string]string{
		"a.go": "package sample\nfunc Render() string { return `" + prodBad + "` }\n",
	})
	after := analyzeFixture(t, map[string]string{
		"a.go": "package sample\nfunc Render() string { tag := \"short\"; return tag + `" + prodBad + "` }\n",
	})
	if len(before.RuleFindings) != 1 || len(after.RuleFindings) != 1 {
		t.Fatalf("expected 1 finding before/after, got %d/%d", len(before.RuleFindings), len(after.RuleFindings))
	}
	if before.RuleFindings[0].Symbol != "Render" || after.RuleFindings[0].Symbol != "Render" || before.RuleFindings[0].Value != len(prodBad) {
		t.Fatalf("expected edit-stable symbol=Render value=%d, got before=%+v after=%+v", len(prodBad), before.RuleFindings[0], after.RuleFindings[0])
	}
}

func TestDesignRules_UnpackOnlyReturnBag(t *testing.T) {
	tests := []struct {
		name         string
		files        map[string]string
		wantCount    int
		wantSymbol   string
		wantValue    int
		wantSeverity string
	}{
		{
			name: "flags-multi-caller-unpack-only-zero-method-return-bag",
			files: map[string]string{
				"scope.go": `package p
type searchScope struct {
	setting   string
	indexName string
	tag       string
	limit     int
}
func newSearchScope(cfg string) searchScope {
	return searchScope{setting: cfg, indexName: "idx", tag: "t", limit: 10}
}
`,
				"mainsearch.go": `package p
func NewMainSearch(cfg string) string {
	scope := newSearchScope(cfg)
	return scope.setting + scope.indexName
}
`,
				"injecteditemsearch.go": `package p
func NewInjectedItemSearch(cfg string) string {
	scope := newSearchScope(cfg)
	return scope.setting + scope.tag
}
`,
			},
			wantCount:    1,
			wantSymbol:   "searchScope",
			wantValue:    3,
			wantSeverity: "error",
		},
		{
			name: "allows-slice-element-return-and-multi-method-receiver",
			files: map[string]string{
				"items.go": `package p
type parsedItem struct { id, name, kind string; score int }
func parseItems(raw string) ([]parsedItem, error) {
	return []parsedItem{{id: raw, name: "a", kind: "k", score: 1}}, nil
}`,
				"builder.go": `package p
type sourceBuilder struct { id, name, kind string; score int }
func (b *sourceBuilder) Build() string { return b.id + b.name + b.kind }
func (b *sourceBuilder) Score() int    { return b.score }
func newBuilder(id string) *sourceBuilder {
	return &sourceBuilder{id: id, name: "b", kind: "k", score: 2}
}
func Run(raw string) string {
	items, _ := parseItems(raw)
	return items[0].id + newBuilder(raw).Build()
}`,
			},
			wantCount: 0,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeFixture(t, tt.files)
			var hits []RuleFinding
			for _, f := range rep.RuleFindings {
				if f.Rule == "type-lifetime" {
					hits = append(hits, f)
				}
			}
			if len(hits) != tt.wantCount {
				t.Fatalf("type-lifetime count=%d, want=%d; hits=%+v", len(hits), tt.wantCount, hits)
			}
			if tt.wantCount > 0 {
				got := hits[0]
				if got.Severity != tt.wantSeverity || got.Symbol != tt.wantSymbol || got.Value != tt.wantValue {
					t.Fatalf("type-lifetime got=%+v, want severity=%q symbol=%q value=%d", got, tt.wantSeverity, tt.wantSymbol, tt.wantValue)
				}
			}
		})
	}
}

func TestDesignRules_UnmergedTargetTests(t *testing.T) {
	prod := "package p\nfunc Parse(s string) int { return len(s) }\n"
	threeStandalone := strings.Join([]string{
		"package p",
		`import "testing"`,
		"func TestParseEmpty(t *testing.T) { if Parse(\"\") != 0 { t.Fail() } }",
		"func TestParseShort(t *testing.T) { if Parse(\"ab\") != 2 { t.Fail() } }",
		"func TestParseLong(t *testing.T) { if Parse(\"abcd\") != 4 { t.Fail() } }",
	}, "\n")
	twoStandalone := strings.Join([]string{
		"package p",
		`import "testing"`,
		"func TestParseEmpty(t *testing.T) { if Parse(\"\") != 0 { t.Fail() } }",
		"func TestParseShort(t *testing.T) { if Parse(\"ab\") != 2 { t.Fail() } }",
	}, "\n")
	threeSubtests := strings.Join([]string{
		"package p",
		`import "testing"`,
		"func TestParseA(t *testing.T) { t.Run(\"a\", func(t *testing.T) { Parse(\"a\") }) }",
		"func TestParseB(t *testing.T) { t.Run(\"b\", func(t *testing.T) { Parse(\"b\") }) }",
		"func TestParseC(t *testing.T) { t.Run(\"c\", func(t *testing.T) { Parse(\"c\") }) }",
	}, "\n")

	tests := []struct {
		name      string
		testFile  string
		testSrc   string
		wantCount int
		wantValue int
	}{
		{
			name:      "flags-three-standalone-tests-for-same-target",
			testFile:  "calc_test.go",
			testSrc:   threeStandalone,
			wantCount: 1,
			wantValue: 3,
		},
		{
			name:      "allows-two-standalone-tests-for-same-target",
			testFile:  "calc_test.go",
			testSrc:   twoStandalone,
			wantCount: 0,
		},
		{
			name:      "skips-integration-test-file",
			testFile:  "calc_integration_test.go",
			testSrc:   threeStandalone,
			wantCount: 0,
		},
		{
			name:      "skips-subtest-functions",
			testFile:  "calc_test.go",
			testSrc:   threeSubtests,
			wantCount: 0,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeFixture(t, map[string]string{
				"calc.go":   prod,
				tt.testFile: tt.testSrc,
			})
			var hits []RuleFinding
			for _, f := range rep.RuleFindings {
				if f.Rule == "unmerged-target-tests" {
					hits = append(hits, f)
				}
			}
			if len(hits) != tt.wantCount {
				t.Fatalf("unmerged-target-tests count=%d, want=%d; hits=%+v", len(hits), tt.wantCount, hits)
			}
			if tt.wantCount > 0 {
				got := hits[0]
				if got.Severity != "advisory" || got.Value != tt.wantValue || got.Symbol != tt.testFile+":Parse" {
					t.Fatalf("unmerged-target-tests got=%+v, want advisory value=%d symbol=%s:Parse", got, tt.wantValue, tt.testFile)
				}
			}
		})
	}
}

func TestDupRules_StructuredSpans(t *testing.T) {
	rep := analyzeFixture(t, map[string]string{
		"a.go": "package p\nfunc CalcA(x int) int {\n\tif x < 0 {\n\t\treturn -x\n\t}\n\treturn x * 2\n}\n",
		"b.go": "package p\nfunc CalcB(x int) int {\n\tif x < 0 {\n\t\treturn -x\n\t}\n\treturn x * 2\n}\n",
	})
	var hit *RuleFinding
	for i := range rep.RuleFindings {
		if rep.RuleFindings[i].Rule == "dup-code" {
			hit = &rep.RuleFindings[i]
			break
		}
	}
	if hit == nil {
		t.Fatalf("expected dup-code finding, got %+v", rep.RuleFindings)
	}
	if hit.SpanA == nil || hit.SpanB == nil {
		t.Fatalf("expected non-nil SpanA and SpanB, got %+v", hit)
	}
	if hit.SpanA.File != "a.go" || hit.SpanA.StartLine != 2 || hit.SpanA.EndLine != 7 {
		t.Fatalf("unexpected SpanA=%+v, want a.go:2-7", hit.SpanA)
	}
	if hit.SpanB.File != "b.go" || hit.SpanB.StartLine != 2 || hit.SpanB.EndLine != 7 {
		t.Fatalf("unexpected SpanB=%+v, want b.go:2-7", hit.SpanB)
	}
}

func TestDesignRules_WideReturnTuple(t *testing.T) {
	rep := analyzeFixture(t, map[string]string{
		"tuple.go": `package p

func narrowOk(x int) (int, string, error) {
	return x, "ok", nil
}

func ExportedWide(x int) (int, int, string, error) {
	return x, x + 1, "ok", nil
}

func wideHelper(x int) (string, int, int, error) {
	return "k", x, x + 1, nil
}
`,
	})
	var hits []RuleFinding
	for _, f := range rep.RuleFindings {
		if f.Rule == "wide-return-tuple" {
			hits = append(hits, f)
		}
	}
	if len(hits) != 1 {
		t.Fatalf("expected 1 wide-return-tuple finding, got %+v", hits)
	}
	if hits[0].Symbol != "wideHelper" || hits[0].Severity != "advisory" || hits[0].Value != 4 {
		t.Fatalf("unexpected wide-return-tuple finding: %+v", hits[0])
	}
}

func TestDesignRules_CollectDesignRuleFindings(t *testing.T) {
	dir := t.TempDir()
	files := map[string]string{
		"mode.go": `package p

func helper(x int, fast bool) int {
	if fast {
		return x + 1
	}
	return x + 2
}

func UseMode(x int) int {
	return helper(x, true) + helper(x, false)
}
`,
		"fallback.go": `package p

func WithDefault(name string) string {
	if name == "" {
		name = "default"
	}
	return name
}
`,
		"alpha.go": `package p

func sumAlpha(xs []int) int {
	total := 0
	for _, x := range xs {
		if x > 0 {
			total += x
		}
	}
	return total
}
`,
		"zeta.go": `package p

func sumZeta(xs []int) int {
	total := 0
	for _, x := range xs {
		if x > 0 {
			total += x
		}
	}
	return total
}
`,
	}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}

	tests := []struct {
		name            string
		fileFilter      string
		wantRules       []string
		wantAbsentRules []string
	}{
		{
			name:            "unfiltered-includes-design-and-fallback-rules",
			fileFilter:      "",
			wantRules:       []string{"mode-param", "dead-param-fallback", "dup-code"},
			wantAbsentRules: nil,
		},
		{
			name:            "filtered-keeps-only-matching-file-findings",
			fileFilter:      "fallback.go",
			wantRules:       []string{"dead-param-fallback"},
			wantAbsentRules: []string{"mode-param", "dup-code"},
		},
		{
			name:            "filtered-keeps-cross-file-dup-code-mentioned-in-message",
			fileFilter:      "zeta.go",
			wantRules:       []string{"dup-code"},
			wantAbsentRules: []string{"mode-param", "dead-param-fallback"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep, err := analyzeDir(dir, tt.fileFilter, "", true)
			if err != nil {
				t.Fatalf("analyzeDir(%q): %v", tt.fileFilter, err)
			}
			for _, rule := range tt.wantRules {
				if !hasRule(rep.RuleFindings, rule) {
					t.Errorf("missing expected rule %q in findings=%+v", rule, rep.RuleFindings)
				}
			}
			for _, rule := range tt.wantAbsentRules {
				if hasRule(rep.RuleFindings, rule) {
					t.Errorf("unexpected rule %q in findings=%+v", rule, rep.RuleFindings)
				}
			}
		})
	}
}
