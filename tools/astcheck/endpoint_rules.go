package main

import (
	"go/ast"
	"go/token"
	"strings"

	"github.com/benkalmus/omp-config/tools/endpointcheck"
)

var defaultLookupCallNames = map[string]bool{
	"String":     true,
	"StringVar":  true,
	"StringP":    true,
	"StringVarP": true,
	"SetDefault": true,
	"Getenv":     true,
	"LookupEnv":  true,
}

func isDefaultLookupCall(call *ast.CallExpr) bool {
	var name string
	switch fn := call.Fun.(type) {
	case *ast.SelectorExpr:
		name = fn.Sel.Name
	case *ast.Ident:
		name = fn.Name
	default:
		return false
	}
	if defaultLookupCallNames[name] {
		return true
	}
	low := strings.ToLower(name)
	return strings.Contains(low, "default") || strings.Contains(low, "getenv")
}

type literalScanCtx struct {
	fset           *token.FileSet
	rel            string
	owner          string
	inFunc         bool
	allowSysPath   bool
	allowDefaultEx bool
	isTestFile     bool
	findings       []RuleFinding
}

func (c *literalScanCtx) appendFinding(line int, rule, severity, msg string) {
	c.findings = append(c.findings, RuleFinding{
		File:     c.rel,
		Line:     line,
		Rule:     rule,
		Source:   "astcheck:" + rule,
		Severity: severity,
		Symbol:   c.owner,
		Value:    1,
		Message:  msg,
	})
}

func (c *literalScanCtx) inspectProdLiteral(line int, content string) {
	if c.allowSysPath && !c.allowDefaultEx {
		if path, ok := endpointcheck.FindSystemPath(content); ok {
			c.appendFinding(line, "no-hardcoded-path", "error", endpointcheck.FormatHardcodedPathMessage(path))
			return
		}
	}
	if msg, ok := endpointcheck.CheckCredential(content); ok {
		c.appendFinding(line, "no-hardcoded-credential", "error", msg)
		return
	}
	allowAdv := c.inFunc && !c.allowDefaultEx
	if sev, msg, ok := endpointcheck.CheckEndpoint(content, allowAdv); ok {
		c.appendFinding(line, "no-hardcoded-endpoint", sev, msg)
		return
	}
	if !allowAdv {
		return
	}
	if msg, ok := endpointcheck.CheckHardcodedPort(content); ok {
		c.appendFinding(line, "no-hardcoded-port", "advisory", msg)
	}
}

func (c *literalScanCtx) inspectLiteral(lit *ast.BasicLit) {
	content := unquoteGoString(lit.Value)
	if content == "" {
		return
	}
	line := c.fset.Position(lit.Pos()).Line
	if path, ok := endpointcheck.FindUserHomePath(content); ok {
		c.appendFinding(line, "no-hardcoded-path", "error", endpointcheck.FormatHardcodedPathMessage(path))
		return
	}
	if !c.isTestFile {
		c.inspectProdLiteral(line, content)
	}
}

func (c *literalScanCtx) walkDefaultCall(call *ast.CallExpr) {
	sub := *c
	sub.allowDefaultEx = true
	sub.findings = nil
	for _, arg := range call.Args {
		sub.walk(arg)
	}
	c.findings = append(c.findings, sub.findings...)
}

func (c *literalScanCtx) walk(node ast.Node) {
	if node == nil {
		return
	}
	ast.Inspect(node, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok {
			if isRegexpCompileCall(call) {
				return false
			}
			if isDefaultLookupCall(call) && !c.allowDefaultEx {
				c.walkDefaultCall(call)
				return false
			}
		}
		if lit, ok := n.(*ast.BasicLit); ok && lit.Kind == token.STRING {
			c.inspectLiteral(lit)
		}
		return true
	})
}

func scanProdEndpointFile(fset *token.FileSet, pf parsedFile) []RuleFinding {
	if pf.file == nil || ast.IsGenerated(pf.file) {
		return nil
	}
	var out []RuleFinding
	for _, decl := range pf.file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			if d.Body == nil {
				continue
			}
			ctx := literalScanCtx{fset: fset, rel: pf.rel, owner: d.Name.Name, inFunc: true, allowSysPath: true}
			ctx.walk(d.Body)
			out = append(out, ctx.findings...)
		case *ast.GenDecl:
			out = append(out, scanGenDeclLiterals(fset, pf.rel, d)...)
		}
	}
	return out
}

func scanGenDeclLiterals(fset *token.FileSet, rel string, d *ast.GenDecl) []RuleFinding {
	var out []RuleFinding
	for _, spec := range d.Specs {
		vs, ok := spec.(*ast.ValueSpec)
		if !ok || len(vs.Names) == 0 {
			continue
		}
		name := vs.Names[0].Name
		isDefault := endpointcheck.IsDefaultName(name)
		ctx := literalScanCtx{
			fset:           fset,
			rel:            rel,
			owner:          name,
			inFunc:         false,
			allowSysPath:   !isDefault,
			allowDefaultEx: isDefault,
		}
		ctx.walk(vs)
		out = append(out, ctx.findings...)
	}
	return out
}

func scanTestGenDecl(fset *token.FileSet, rel string, d *ast.GenDecl) []RuleFinding {
	var out []RuleFinding
	for _, spec := range d.Specs {
		vs, ok := spec.(*ast.ValueSpec)
		if !ok || len(vs.Names) == 0 {
			continue
		}
		ctx := literalScanCtx{fset: fset, rel: rel, owner: vs.Names[0].Name, isTestFile: true}
		ctx.walk(vs)
		out = append(out, ctx.findings...)
	}
	return out
}

func scanTestPathAndSleepFile(fset *token.FileSet, pf parsedFile) []RuleFinding {
	if pf.file == nil || ast.IsGenerated(pf.file) {
		return nil
	}
	var out []RuleFinding
	for _, decl := range pf.file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			if d.Body == nil {
				continue
			}
			ctx := literalScanCtx{fset: fset, rel: pf.rel, owner: d.Name.Name, isTestFile: true}
			ctx.walk(d.Body)
			out = append(out, ctx.findings...)
			if !strings.HasPrefix(d.Name.Name, "Benchmark") {
				out = append(out, scanGoTestSleeps(fset, pf.rel, d)...)
			}
		case *ast.GenDecl:
			out = append(out, scanTestGenDecl(fset, pf.rel, d)...)
		}
	}
	return out
}

func isZeroDurationExpr(expr ast.Expr) bool {
	if lit, ok := expr.(*ast.BasicLit); ok {
		return (lit.Kind == token.INT || lit.Kind == token.FLOAT) && (lit.Value == "0" || lit.Value == "0.0")
	}
	if bin, ok := expr.(*ast.BinaryExpr); ok && bin.Op == token.MUL {
		return isZeroDurationExpr(bin.X) || isZeroDurationExpr(bin.Y)
	}
	return false
}

func isTimeSleepCall(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Sleep" {
		return false
	}
	pkgID, ok := sel.X.(*ast.Ident)
	return ok && pkgID.Name == "time"
}

func scanGoTestSleeps(fset *token.FileSet, rel string, fd *ast.FuncDecl) []RuleFinding {
	if fd.Body == nil {
		return nil
	}
	var out []RuleFinding
	ast.Inspect(fd.Body, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || !isTimeSleepCall(call) || len(call.Args) != 1 || isZeroDurationExpr(call.Args[0]) {
			return true
		}
		out = append(out, RuleFinding{
			File:     rel,
			Line:     fset.Position(call.Pos()).Line,
			Rule:     "no-test-sleep",
			Source:   "astcheck:no-test-sleep",
			Severity: "advisory",
			Symbol:   fd.Name.Name,
			Value:    1,
			Message:  "wall-clock sleep in test; synchronize concurrent or async phases with a channel, sync.WaitGroup, Event, promise barrier, wait, or fake clock instead of sleeping",
		})
		return true
	})
	return out
}

func findEndpointAndPathFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	var findings []RuleFinding
	for _, pf := range pkg.prodFiles {
		findings = append(findings, scanProdEndpointFile(fset, pf)...)
	}
	for _, pf := range pkg.testFiles {
		findings = append(findings, scanTestPathAndSleepFile(fset, pf)...)
	}
	return findings
}
