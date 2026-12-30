package main

import (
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

func TestDesignRules_ModeParam(t *testing.T) {
	tests := []struct {
		name     string
		src      string
		wantFlag bool
	}{
		{
			name: "flags-caller-local-computed-bool-mode-param",
			src: `package p
func Run(kind string) error {
	onlyID := kind == "a"
	return checkProvider(kind, onlyID)
}
func checkProvider(k string, onlyID bool) error {
	if onlyID {
		return nil
	}
	return nil
}
`,
			wantFlag: true,
		},
		{
			name: "flags-split-string-literal-mode-param",
			src: `package p
func Run() error {
	_ = checkRole("main")
	return checkRole("injected")
}
func checkRole(role string) error {
	if role == "main" {
		return nil
	}
	return nil
}
`,
			wantFlag: true,
		},
		{
			name: "exempts-forwarded-exported-bool-param",
			src: `package p
func Validate(ignoreLimits bool) error {
	return checkItems(ignoreLimits)
}
func checkItems(ignoreLimits bool) error {
	if ignoreLimits {
		return nil
	}
	return nil
}
`,
			wantFlag: false,
		},
		{
			name: "exempts-unbranched-label-string-param",
			src: `package p
func Run() string {
	_ = formatMsg("main")
	return formatMsg("injected")
}
func formatMsg(label string) string {
	return label + ": missing"
}
`,
			wantFlag: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeFixture(t, map[string]string{"a.go": tt.src})
			got := hasRule(rep.RuleFindings, "mode-param")
			if got != tt.wantFlag {
				t.Fatalf("mode-param got=%v want=%v findings=%+v", got, tt.wantFlag, rep.RuleFindings)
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
	return s.check(onlyHere) + tinyLeaf(1)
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
