package main

import (
	"os"
	"path/filepath"
	"testing"
)

func writeFallbackFixture(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		full := filepath.Join(dir, name)
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	return dir
}

func findSymbolRef(refs []SymbolRefItem, name string) (SymbolRefItem, bool) {
	for _, r := range refs {
		if r.Name == name {
			return r, true
		}
	}
	return SymbolRefItem{}, false
}

func findFuncMetric(funcs []FuncMetric, name string) (FuncMetric, bool) {
	for _, fn := range funcs {
		if fn.Name == name {
			return fn, true
		}
	}
	return FuncMetric{}, false
}

func filterFindingsByRule(findings []RuleFinding, rule string) []RuleFinding {
	var out []RuleFinding
	for _, f := range findings {
		if f.Rule == rule {
			out = append(out, f)
		}
	}
	return out
}

func TestFallbackRules_SymbolRefs(t *testing.T) {
	t.Run("partitions-prod-and-test-refs-with-exact-and-open-completeness", func(t *testing.T) {
		dir := writeFallbackFixture(t, map[string]string{
			"service.go": `package sample

type planSpec struct{ id int }

func BuildPlan() int {
	return activeHelper()
}

func activeHelper() int { return 1 }

func staleHelper() int { return 2 }
`,
			"service_test.go": `package sample

import "testing"

func TestStale(t *testing.T) {
	_ = staleHelper()
	_ = BuildPlan()
	_ = planSpec{id: 1}
}
`,
		})

		rep, err := analyzeDir(dir, "", "", true)
		if err != nil {
			t.Fatalf("analyzeDir: %v", err)
		}

		stale, ok := findSymbolRef(rep.SymbolRefs, "staleHelper")
		if !ok {
			t.Fatalf("missing staleHelper in symbol_refs: %+v", rep.SymbolRefs)
		}
		if stale.ProdRefs != 0 || stale.TestRefs != 1 || stale.Completeness != "exact" || stale.TestRefSite != "service_test.go:6" {
			t.Fatalf("unexpected staleHelper ref: %+v", stale)
		}

		active, ok := findSymbolRef(rep.SymbolRefs, "activeHelper")
		if !ok || active.ProdRefs != 1 || active.TestRefs != 0 || active.Completeness != "exact" {
			t.Fatalf("unexpected activeHelper ref: %+v", active)
		}

		exported, ok := findSymbolRef(rep.SymbolRefs, "BuildPlan")
		if !ok || !exported.Exported || exported.Completeness != "open" || exported.TestRefs != 1 {
			t.Fatalf("unexpected BuildPlan ref: %+v", exported)
		}

		spec, ok := findSymbolRef(rep.SymbolRefs, "planSpec")
		if !ok || spec.Kind != "type" || spec.ProdRefs != 0 || spec.TestRefs != 1 || spec.Completeness != "exact" {
			t.Fatalf("unexpected planSpec ref: %+v", spec)
		}
	})

	t.Run("marks-unexported-open-when-reflect-imported", func(t *testing.T) {
		dir := writeFallbackFixture(t, map[string]string{
			"dyn.go": `package sample

import "reflect"

func hiddenFn() reflect.Type { return reflect.TypeOf(0) }
`,
		})

		rep, err := analyzeDir(dir, "", "", true)
		if err != nil {
			t.Fatalf("analyzeDir: %v", err)
		}
		sym, ok := findSymbolRef(rep.SymbolRefs, "hiddenFn")
		if !ok || sym.Completeness != "open" {
			t.Fatalf("expected open completeness with reflect import, got %+v", sym)
		}
	})
}

func TestFallbackRules_DelegatesTo(t *testing.T) {
	dir := writeFallbackFixture(t, map[string]string{
		"shim.go": `package sample

type Opts struct{ Strict bool }

func Execute(input string) string {
	return executeWithOpts(input, Opts{})
}

func ForwardOnly(input string) string {
	return executeWithOpts(input, Opts{Strict: true})
}

func PureForward(input string, opts Opts) string {
	return executeWithOpts(input, opts)
}

func executeWithOpts(input string, opts Opts) string {
	if opts.Strict {
		return input + "!"
	}
	return input
}
`,
	})

	rep, err := analyzeDir(dir, "", "", true)
	if err != nil {
		t.Fatalf("analyzeDir: %v", err)
	}

	execFn, ok := findFuncMetric(rep.Functions, "Execute")
	if !ok || execFn.DelegatesTo == nil || execFn.DelegatesTo.Target != "executeWithOpts" || !execFn.DelegatesTo.InjectsDefaults {
		t.Fatalf("expected delegates_to on Execute, got %+v", execFn)
	}

	pureFn, ok := findFuncMetric(rep.Functions, "PureForward")
	if !ok || pureFn.DelegatesTo != nil {
		t.Fatalf("expected nil delegates_to on PureForward without extra default arg, got %+v", pureFn.DelegatesTo)
	}
}

func TestFallbackRules_DeadParamFallback(t *testing.T) {
	dir := writeFallbackFixture(t, map[string]string{
		"entry.go":    "package sample\n\ntype cfg struct{ retries int }\n\nfunc Entry() int {\n\treturn runPrivate(&cfg{retries: 3}) + runNullable(nil)\n}\n",
		"private.go":  "package sample\n\nfunc runPrivate(c *cfg) int {\n\tif c == nil {\n\t\tc = &cfg{retries: 1}\n\t}\n\treturn c.retries\n}\n",
		"nullable.go": "package sample\n\nfunc runNullable(c *cfg) int {\n\tif c == nil {\n\t\tc = &cfg{retries: 1}\n\t}\n\treturn c.retries\n}\n",
		"exported.go": "package sample\n\nfunc ExportedFn(c *cfg) int {\n\tif c == nil {\n\t\tc = &cfg{retries: 1}\n\t}\n\treturn c.retries\n}\n",
	})

	rep, err := analyzeDir(dir, "", "", true)
	if err != nil {
		t.Fatalf("analyzeDir: %v", err)
	}

	hits := filterFindingsByRule(rep.RuleFindings, "dead-param-fallback")
	if len(hits) != 3 {
		t.Fatalf("expected 3 dead-param-fallback findings, got %+v", hits)
	}
	bySym := make(map[string]RuleFinding, len(hits))
	for _, h := range hits {
		bySym[h.Symbol] = h
	}
	if bySym["runPrivate:c"].Severity != "error" || bySym["runPrivate:c"].Source != "astcheck:dead-param-fallback" {
		t.Fatalf("expected error severity for runPrivate:c, got %+v", bySym["runPrivate:c"])
	}
	if bySym["runNullable:c"].Severity != "advisory" {
		t.Fatalf("expected advisory severity for runNullable:c, got %+v", bySym["runNullable:c"])
	}
	if bySym["ExportedFn:c"].Severity != "advisory" {
		t.Fatalf("expected advisory severity for ExportedFn:c, got %+v", bySym["ExportedFn:c"])
	}
}

func TestFallbackRules_ErrorCatchAndDualField(t *testing.T) {
	dir := writeFallbackFixture(t, map[string]string{
		"errcatch.go":   "package sample\n\nimport (\n\t\"fmt\"\n\t\"log\"\n)\n\nfunc fallbackLoad() string { return \"stale\" }\nfunc primaryLoad() (string, error) { return \"\", nil }\n",
		"silent.go":     "package sample\n\nfunc SilentFallback() string {\n\tval, err := primaryLoad()\n\tif err != nil {\n\t\treturn fallbackLoad()\n\t}\n\treturn val\n}\n",
		"statusstub.go": "package sample\n\nimport \"fmt\"\n\ntype statusPkg struct{}\nfunc (statusPkg) Errorf(code int, msg string, args ...any) error { return fmt.Errorf(msg, args...) }\nfunc (statusPkg) Error(code int, msg string) error { return fmt.Errorf(\"%s\", msg) }\nvar status statusPkg\nfunc wrapDomainErr(err error) error { return err }\n",
		"standard.go":   "package sample\n\nimport (\n\t\"fmt\"\n\t\"log\"\n)\n\nfunc StandardErrorReturn() (string, error) {\n\tval, err := primaryLoad()\n\tif err != nil {\n\t\tlog.Println(err)\n\t\treturn \"\", fmt.Errorf(\"load: %w\", err)\n\t}\n\treturn val, nil\n}\n",
		"grpcstatus.go": "package sample\n\nfunc GrpcStatusErrorReturn() (string, error) {\n\tval, err := primaryLoad()\n\tif err != nil {\n\t\treturn \"\", status.Errorf(13, \"rpc failed: %v\", err)\n\t}\n\treturn val, nil\n}\n",
		"wrappederr.go": "package sample\n\nfunc WrappedTrailingErrorReturn() (string, error) {\n\tval, err := primaryLoad()\n\tif err != nil {\n\t\treturn \"\", wrapDomainErr(err)\n\t}\n\treturn val, nil\n}\n\nfunc NonZeroLeadWithErrArg() (string, error) {\n\treport := \"partial\"\n\t_, err := primaryLoad()\n\tif err != nil {\n\t\treturn report, translateGitFailure(err, \"pull\")\n\t}\n\treturn report, nil\n}\n",
		"customerr.go":  "package sample\n\nfunc BadRequestError(msg string) error { return wrapDomainErr(nil) }\nfunc translateGitFailure(err error, op string) error { return err }\n\nfunc SingleCustomError() error {\n\t_, err := primaryLoad()\n\tif err != nil {\n\t\treturn BadRequestError(\"invalid\")\n\t}\n\treturn nil\n}\n",
		"dualfield.go":  "package sample\n\nimport (\n\t\"cmp\"\n\t\"os\"\n)\n\ntype Config struct{ NewAddr, OldAddr, Port string }\n\nfunc DualFieldBranch(c Config) string {\n\taddr := c.NewAddr\n\tif addr == \"\" {\n\t\taddr = c.OldAddr\n\t}\n\treturn addr\n}\n\nfunc OverlayStructFields(p, orig *Config) {\n\tif p.Port == \"\" {\n\t\tp.Port = orig.Port\n\t}\n}\n",
		"dualenval.go":  "package sample\n\nimport (\n\t\"cmp\"\n\t\"os\"\n)\n\nfunc DualCmpOr() string { return cmp.Or(os.Getenv(\"NEW_ADDR\"), os.Getenv(\"OLD_ADDR\")) }\nfunc SingleLiteralDefault(c Config) string {\n\tport := c.Port\n\tif port == \"\" {\n\t\tport = \"8080\"\n\t}\n\treturn port\n}\n",
	})

	rep, err := analyzeDir(dir, "", "", true)
	if err != nil {
		t.Fatalf("analyzeDir: %v", err)
	}

	errCatches := filterFindingsByRule(rep.RuleFindings, "fallback-error-catch")
	if len(errCatches) != 1 {
		t.Fatalf("expected 1 fallback-error-catch finding, got %+v", errCatches)
	}
	ec := errCatches[0]
	if ec.Source != "astcheck:fallback:error-catch" || ec.Severity != "advisory" || ec.Symbol != "SilentFallback->fallbackLoad" {
		t.Fatalf("unexpected fallback-error-catch finding: %+v", ec)
	}
	if ec.SpanA == nil || ec.SpanB == nil || ec.SpanB.StartLine == ec.SpanA.StartLine {
		t.Fatalf("expected distinct spanA and target spanB, got spanA=%+v spanB=%+v", ec.SpanA, ec.SpanB)
	}

	dualFields := filterFindingsByRule(rep.RuleFindings, "fallback-dual-field")
	if len(dualFields) != 2 {
		t.Fatalf("expected 2 fallback-dual-field findings (and 0 for SingleLiteralDefault), got %+v", dualFields)
	}
	for _, df := range dualFields {
		if df.Source != "astcheck:fallback:dual-field" || df.Severity != "advisory" || df.SpanA == nil || df.SpanB == nil {
			t.Fatalf("unexpected fallback-dual-field finding: %+v", df)
		}
	}
}
