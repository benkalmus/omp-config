package main

import (
	"testing"
)

func TestSlopRules_UnusedReceiver(t *testing.T) {
	tests := []struct {
		name           string
		files          map[string]string
		wantHit        bool
		wantMsgContain string
	}{
		{
			name: "flags-unexported-struct-method-ignoring-receiver",
			files: map[string]string{
				"p.go": `package p
type svc struct{ prefix string }
func (s *svc) format(a string) string {
	b := a + "!"
	return b
}
func Run(s *svc) string { return s.format("hi") }`,
			},
			wantHit:        true,
			wantMsgContain: "method svc.format never uses receiver s; make it a plain function",
		},
		{
			name: "ignores-method-using-receiver",
			files: map[string]string{
				"p.go": `package p
type svc struct{ prefix string }
func (s *svc) format(a string) string {
	b := s.prefix + a
	return b
}`,
			},
			wantHit: false,
		},
		{
			name: "ignores-single-statement-stub-method",
			files: map[string]string{
				"p.go": `package p
type svc struct{}
func (s *svc) marker() string {
	return "ok"
}`,
			},
			wantHit: false,
		},
		{
			name: "ignores-interface-implementing-method",
			files: map[string]string{
				"p.go": `package p
type runner interface{ run(a string) string }
type svc struct{}
func (s *svc) run(a string) string {
	b := a + "!"
	return b
}`,
			},
			wantHit: false,
		},
		{
			name: "ignores-method-used-as-method-value",
			files: map[string]string{
				"p.go": `package p
type svc struct{}
func (s *svc) transform(a string) string {
	b := a + "!"
	return b
}
func Use(s *svc) func(string) string { return s.transform }`,
			},
			wantHit: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeFixture(t, tt.files)
			hit, ok := findRule(rep.RuleFindings, "unused-receiver")
			if ok != tt.wantHit {
				t.Fatalf("unused-receiver hit=%v, want %v; findings=%+v", ok, tt.wantHit, rep.RuleFindings)
			}
			if !tt.wantHit {
				return
			}
			if hit.Severity != "error" || hit.Source != "astcheck:unused-receiver" {
				t.Fatalf("unexpected metadata: %+v", hit)
			}
			if hit.Message != tt.wantMsgContain {
				t.Fatalf("message=%q, want %q", hit.Message, tt.wantMsgContain)
			}
		})
	}
}

func TestSlopRules_ErrorAsPredicate(t *testing.T) {
	tests := []struct {
		name    string
		files   map[string]string
		wantHit bool
	}{
		{
			name: "flags-direct-eq-nil-on-error-constructing-helper",
			files: map[string]string{
				"p.go": `package p
import "errors"
func validateName(s string) error {
	if s == "" {
		return errors.New("empty")
	}
	return nil
}
func IsValid(s string) bool {
	return validateName(s) == nil
}`,
			},
			wantHit: true,
		},
		{
			name: "flags-direct-neq-nil-on-method-with-fmt-errorf",
			files: map[string]string{
				"p.go": `package p
import "fmt"
type checker struct{}
func (c *checker) check(x int) error {
	if x < 0 {
		return fmt.Errorf("bad: %d", x)
	}
	return nil
}
func HasError(c *checker, x int) bool {
	return c.check(x) != nil
}`,
			},
			wantHit: true,
		},
		{
			name: "ignores-bound-and-propagated-error",
			files: map[string]string{
				"p.go": `package p
import "errors"
func validateName(s string) error {
	if s == "" {
		return errors.New("empty")
	}
	return nil
}
func Run(s string) error {
	if err := validateName(s); err != nil {
		return err
	}
	return nil
}`,
			},
			wantHit: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeFixture(t, tt.files)
			hit, ok := findRule(rep.RuleFindings, "error-as-predicate")
			if ok != tt.wantHit {
				t.Fatalf("error-as-predicate hit=%v, want %v; findings=%+v", ok, tt.wantHit, rep.RuleFindings)
			}
			if tt.wantHit && (hit.Severity != "error" || hit.Source != "astcheck:error-as-predicate") {
				t.Fatalf("unexpected metadata: %+v", hit)
			}
		})
	}
}

func TestSlopRules_IgnoredReturn(t *testing.T) {
	tests := []struct {
		name           string
		files          map[string]string
		wantHit        bool
		wantMsgContain string
	}{
		{
			name: "flags-first-result-discarded-at-all-call-sites",
			files: map[string]string{
				"p.go": `package p
func syncItem(x int) (int, error) {
	return x + 1, nil
}
func Run() error {
	_, err := syncItem(1)
	if err != nil {
		return err
	}
	_, err = syncItem(2)
	return err
}`,
			},
			wantHit:        true,
			wantMsgContain: "return value of syncItem is discarded at all 2 call site(s); remove the unused return value",
		},
		{
			name: "ignores-when-test-uses-return-value",
			files: map[string]string{
				"p.go": `package p
func syncItem(x int) int {
	return x + 1
}
func Run() {
	syncItem(1)
}`,
				"p_test.go": `package p
import "testing"
func TestSync(t *testing.T) {
	if got := syncItem(1); got != 2 {
		t.Fatal(got)
	}
}`,
			},
			wantHit: false,
		},
		{
			name: "ignores-function-passed-as-value",
			files: map[string]string{
				"p.go": `package p
func compute(x int) int { return x + 1 }
func Use() func(int) int {
	compute(1)
	return compute
}`,
			},
			wantHit: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rep := analyzeFixture(t, tt.files)
			hit, ok := findRule(rep.RuleFindings, "ignored-return")
			if ok != tt.wantHit {
				t.Fatalf("ignored-return hit=%v, want %v; findings=%+v", ok, tt.wantHit, rep.RuleFindings)
			}
			if !tt.wantHit {
				return
			}
			if hit.Severity != "error" || hit.Source != "astcheck:ignored-return" {
				t.Fatalf("unexpected metadata: %+v", hit)
			}
			if hit.Message != tt.wantMsgContain {
				t.Fatalf("message=%q, want %q", hit.Message, tt.wantMsgContain)
			}
		})
	}
}
