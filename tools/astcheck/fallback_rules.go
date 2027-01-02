package main

import (
	"fmt"
	"go/ast"
	"go/token"
	"sort"
	"strings"
)

type SymbolRefItem struct {
	File         string `json:"file"`
	Line         int    `json:"line"`
	Name         string `json:"name"`
	Kind         string `json:"kind"`
	Exported     bool   `json:"exported"`
	ProdRefs     int    `json:"prod_refs"`
	TestRefs     int    `json:"test_refs"`
	Completeness string `json:"completeness"`
	TestRefSite  string `json:"test_ref_site,omitempty"`
}

type DelegateTarget struct {
	Target          string `json:"target"`
	InjectsDefaults bool   `json:"injects_defaults"`
}

type goSymbolDecl struct {
	file     string
	line     int
	pos      token.Pos
	name     string
	bareName string
	kind     string
	exported bool
}

func scanGoSymbolRefs(
	fset *token.FileSet,
	files []parsedFile,
	byBare map[string][]*goSymbolDecl,
	declPos map[token.Pos]bool,
) (map[token.Pos]int, map[token.Pos]string) {
	refs := make(map[token.Pos]int, len(declPos))
	sites := make(map[token.Pos]string, len(declPos))
	sorted := make([]parsedFile, len(files))
	copy(sorted, files)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].rel < sorted[j].rel })
	for _, pf := range sorted {
		skipPos := collectGoFieldDeclPositions(pf.file)
		ast.Inspect(pf.file, func(n ast.Node) bool {
			id, ok := n.(*ast.Ident)
			if !ok || declPos[id.Pos()] || skipPos[id.Pos()] {
				return true
			}
			for _, d := range byBare[id.Name] {
				refs[d.pos]++
				if sites[d.pos] == "" {
					sites[d.pos] = fmt.Sprintf("%s:%d", pf.rel, fset.Position(id.Pos()).Line)
				}
			}
			return true
		})
	}
	return refs, sites
}

func collectPackageSymbolRefs(fset *token.FileSet, pkg *packageData) []SymbolRefItem {
	decls := collectGoPackageSymbols(fset, pkg)
	if len(decls) == 0 {
		return nil
	}
	hasDynamic := packageUsesReflect(pkg)
	byBare := make(map[string][]*goSymbolDecl, len(decls))
	declPos := make(map[token.Pos]bool, len(decls))
	for i := range decls {
		d := &decls[i]
		byBare[d.bareName] = append(byBare[d.bareName], d)
		declPos[d.pos] = true
	}
	prodRefs, _ := scanGoSymbolRefs(fset, pkg.prodFiles, byBare, declPos)
	testRefs, testRefSite := scanGoSymbolRefs(fset, pkg.testFiles, byBare, declPos)

	items := make([]SymbolRefItem, 0, len(decls))
	for _, d := range decls {
		completeness := "exact"
		if d.exported || hasDynamic {
			completeness = "open"
		}
		items = append(items, SymbolRefItem{
			File:         d.file,
			Line:         d.line,
			Name:         d.name,
			Kind:         d.kind,
			Exported:     d.exported,
			ProdRefs:     prodRefs[d.pos],
			TestRefs:     testRefs[d.pos],
			Completeness: completeness,
			TestRefSite:  testRefSite[d.pos],
		})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].File != items[j].File {
			return items[i].File < items[j].File
		}
		if items[i].Line != items[j].Line {
			return items[i].Line < items[j].Line
		}
		return items[i].Name < items[j].Name
	})
	return items
}

func collectGoPackageSymbols(fset *token.FileSet, pkg *packageData) []goSymbolDecl {
	var decls []goSymbolDecl
	for _, pf := range pkg.prodFiles {
		decls = append(decls, collectGoFileSymbols(fset, pf)...)
	}
	return decls
}

func collectGoFileSymbols(fset *token.FileSet, pf parsedFile) []goSymbolDecl {
	var decls []goSymbolDecl
	for _, decl := range pf.file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			if item, ok := makeGoFuncSymbol(fset, pf.rel, d); ok {
				decls = append(decls, item)
			}
		case *ast.GenDecl:
			if d.Tok == token.TYPE {
				decls = append(decls, collectGoTypeSymbols(fset, pf.rel, d)...)
			}
		}
	}
	return decls
}

func makeGoFuncSymbol(fset *token.FileSet, rel string, fd *ast.FuncDecl) (goSymbolDecl, bool) {
	if fd.Name == nil || fd.Name.Name == "_" {
		return goSymbolDecl{}, false
	}
	if fd.Recv == nil && (fd.Name.Name == "init" || fd.Name.Name == "main") {
		return goSymbolDecl{}, false
	}
	kind := "func"
	name := fd.Name.Name
	exported := fd.Name.IsExported()
	if fd.Recv != nil && len(fd.Recv.List) > 0 {
		kind = "method"
		recv := recvTypeName(fd.Recv.List[0].Type)
		name = recv + "." + fd.Name.Name
		exported = fd.Name.IsExported() && ast.IsExported(recv)
	}
	return goSymbolDecl{
		file:     rel,
		line:     fset.Position(fd.Name.Pos()).Line,
		pos:      fd.Name.Pos(),
		name:     name,
		bareName: fd.Name.Name,
		kind:     kind,
		exported: exported,
	}, true
}

func collectGoTypeSymbols(fset *token.FileSet, rel string, gd *ast.GenDecl) []goSymbolDecl {
	var out []goSymbolDecl
	for _, spec := range gd.Specs {
		ts, ok := spec.(*ast.TypeSpec)
		if !ok || ts.Name == nil || ts.Name.Name == "_" {
			continue
		}
		out = append(out, goSymbolDecl{
			file:     rel,
			line:     fset.Position(ts.Name.Pos()).Line,
			pos:      ts.Name.Pos(),
			name:     ts.Name.Name,
			bareName: ts.Name.Name,
			kind:     "type",
			exported: ts.Name.IsExported(),
		})
	}
	return out
}

func packageUsesReflect(pkg *packageData) bool {
	if _, ok := pkg.imports["reflect"]; ok {
		return true
	}
	for _, pf := range pkg.testFiles {
		for _, imp := range pf.file.Imports {
			if strings.Trim(imp.Path.Value, `"`) == "reflect" {
				return true
			}
		}
	}
	return false
}

func collectGoFieldDeclPositions(file *ast.File) map[token.Pos]bool {
	skip := make(map[token.Pos]bool)
	ast.Inspect(file, func(n ast.Node) bool {
		st, ok := n.(*ast.StructType)
		if !ok || st.Fields == nil {
			return true
		}
		for _, field := range st.Fields.List {
			for _, name := range field.Names {
				skip[name.Pos()] = true
			}
		}
		return true
	})
	return skip
}

func (item SymbolRefItem) filterFilePath() string {
	return item.File
}

// --- Compatibility shim detection (delegates_to) ---

func detectGoDelegatesTo(fd *ast.FuncDecl, cognitive int) *DelegateTarget {
	if fd.Body == nil || cognitive > 1 || len(fd.Body.List) == 0 || len(fd.Body.List) > 4 {
		return nil
	}
	call := extractGoDelegateCall(fd.Body.List)
	if call == nil {
		return nil
	}
	target := goCallTargetName(call.Fun)
	if target == "" {
		return nil
	}
	params := goParamIndexMap(fd.Type.Params)
	if !goCallForwardsAllParams(call.Args, params) {
		return nil
	}
	if !goCallInjectsDefault(call.Args, params) {
		return nil
	}
	return &DelegateTarget{
		Target:          target,
		InjectsDefaults: true,
	}
}

func extractGoDelegateCall(stmts []ast.Stmt) *ast.CallExpr {
	last := stmts[len(stmts)-1]
	switch s := last.(type) {
	case *ast.ReturnStmt:
		if len(s.Results) == 1 {
			if call, ok := s.Results[0].(*ast.CallExpr); ok {
				return call
			}
		}
		if len(stmts) >= 2 {
			return extractGoAssignedDelegateCall(stmts[len(stmts)-2], s.Results)
		}
	case *ast.ExprStmt:
		if len(stmts) == 1 {
			if call, ok := s.X.(*ast.CallExpr); ok {
				return call
			}
		}
	}
	return nil
}

func extractGoAssignedDelegateCall(prev ast.Stmt, results []ast.Expr) *ast.CallExpr {
	assign, ok := prev.(*ast.AssignStmt)
	if !ok || len(assign.Rhs) != 1 || len(results) == 0 {
		return nil
	}
	call, ok := assign.Rhs[0].(*ast.CallExpr)
	if !ok {
		return nil
	}
	if !goExprsMatchAssignLhs(assign.Lhs, results) {
		return nil
	}
	return call
}

func goExprsMatchAssignLhs(lhs, results []ast.Expr) bool {
	if len(lhs) != len(results) {
		return false
	}
	for i := range lhs {
		lid, lok := lhs[i].(*ast.Ident)
		rid, rok := results[i].(*ast.Ident)
		if !lok || !rok || lid.Name != rid.Name {
			return false
		}
	}
	return true
}

func goCallTargetName(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.Ident:
		return e.Name
	case *ast.SelectorExpr:
		return e.Sel.Name
	default:
		return ""
	}
}

func goCallForwardsAllParams(args []ast.Expr, params map[string]int) bool {
	if len(args) <= len(params) {
		return false
	}
	argIdents := make(map[string]bool, len(args))
	for _, a := range args {
		if id, ok := a.(*ast.Ident); ok {
			argIdents[id.Name] = true
		}
	}
	for p := range params {
		if !argIdents[p] {
			return false
		}
	}
	return true
}

func goCallInjectsDefault(args []ast.Expr, params map[string]int) bool {
	for _, a := range args {
		if id, ok := a.(*ast.Ident); ok {
			if _, isParam := params[id.Name]; isParam {
				continue
			}
		}
		if isGoDefaultArgExpr(a) {
			return true
		}
	}
	return false
}

func isGoDefaultArgExpr(expr ast.Expr) bool {
	switch e := expr.(type) {
	case *ast.BasicLit:
		return true
	case *ast.Ident:
		return e.Name == "nil" || e.Name == "true" || e.Name == "false"
	case *ast.CompositeLit:
		return true
	case *ast.UnaryExpr:
		if e.Op == token.AND {
			_, ok := e.X.(*ast.CompositeLit)
			return ok
		}
		_, ok := e.X.(*ast.BasicLit)
		return ok
	case *ast.CallExpr:
		return len(e.Args) == 0
	default:
		return false
	}
}

// --- Fallback RuleFindings (dead-param-fallback, fallback-error-catch, fallback-dual-field) ---

type goFallbackScanner struct {
	fset      *token.FileSet
	pkg       *packageData
	fnSpans   map[string]FindingSpan
	callSites map[string][]*ast.CallExpr
}

func findFallbackRuleFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	sc := &goFallbackScanner{
		fset:      fset,
		pkg:       pkg,
		fnSpans:   indexGoFuncSpans(fset, pkg.prodFiles),
		callSites: indexGoProdCallSites(pkg.prodFiles),
	}
	var findings []RuleFinding
	for _, pf := range pkg.prodFiles {
		findings = append(findings, sc.scanFile(pf)...)
	}
	return findings
}

func indexGoFuncSpans(fset *token.FileSet, files []parsedFile) map[string]FindingSpan {
	spans := make(map[string]FindingSpan)
	for _, pf := range files {
		for _, decl := range pf.file.Decls {
			fd, ok := decl.(*ast.FuncDecl)
			if !ok || fd.Name == nil {
				continue
			}
			span := FindingSpan{
				File:      pf.rel,
				StartLine: fset.Position(fd.Pos()).Line,
				EndLine:   fset.Position(fd.End()).Line,
			}
			spans[fd.Name.Name] = span
			spans[funcDeclName(fd)] = span
		}
	}
	return spans
}

func indexGoProdCallSites(files []parsedFile) map[string][]*ast.CallExpr {
	calls := make(map[string][]*ast.CallExpr)
	for _, pf := range files {
		ast.Inspect(pf.file, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			name := goCallTargetName(call.Fun)
			if name != "" {
				calls[name] = append(calls[name], call)
			}
			return true
		})
	}
	return calls
}

func (sc *goFallbackScanner) scanFile(pf parsedFile) []RuleFinding {
	var findings []RuleFinding
	for _, decl := range pf.file.Decls {
		fd, ok := decl.(*ast.FuncDecl)
		if !ok || fd.Body == nil || fd.Name == nil {
			continue
		}
		fnName := funcDeclName(fd)
		findings = append(findings, sc.scanDeadParamFallbacks(pf, fd, fnName)...)
		findings = append(findings, sc.scanErrorCatchFallbacks(pf, fd, fnName)...)
		findings = append(findings, sc.scanGoCmpOrCalls(pf, fd.Body, fnName)...)
		findings = append(findings, sc.scanGoBlockDualFields(pf, fd.Body, fnName)...)
	}
	return findings
}

// 1. dead-param-fallback

func (sc *goFallbackScanner) scanDeadParamFallbacks(pf parsedFile, fd *ast.FuncDecl, fnName string) []RuleFinding {
	params := goParamIndexMap(fd.Type.Params)
	if len(params) == 0 {
		return nil
	}
	exported := fd.Name.IsExported()
	if fd.Recv != nil && len(fd.Recv.List) > 0 {
		exported = exported && ast.IsExported(recvTypeName(fd.Recv.List[0].Type))
	}
	limit := min(3, len(fd.Body.List))
	var findings []RuleFinding
	seen := make(map[string]bool)
	for _, stmt := range fd.Body.List[:limit] {
		paramName, ok := matchGoPrologueParamFallback(stmt, params)
		if !ok || seen[paramName] {
			continue
		}
		seen[paramName] = true
		sev := "advisory"
		if !exported {
			sev = sc.unexportedDeadParamSeverity(fd.Name.Name, params[paramName])
		}
		span := sc.nodeSpan(pf.rel, stmt)
		findings = append(findings, RuleFinding{
			File:     pf.rel,
			Line:     span.StartLine,
			Rule:     "dead-param-fallback",
			Source:   "astcheck:dead-param-fallback",
			Severity: sev,
			Symbol:   fnName + ":" + paramName,
			Value:    1,
			Message:  fmt.Sprintf("prologue fallback assigns default to parameter %q in %s", paramName, fnName),
			SpanA:    &span,
			SpanB:    &span,
		})
	}
	return findings
}

func goParamIndexMap(fl *ast.FieldList) map[string]int {
	if fl == nil {
		return nil
	}
	out := make(map[string]int)
	idx := 0
	for _, field := range fl.List {
		if len(field.Names) == 0 {
			idx++
			continue
		}
		for _, n := range field.Names {
			if n.Name != "_" {
				out[n.Name] = idx
			}
			idx++
		}
	}
	return out
}

func matchGoPrologueParamFallback(stmt ast.Stmt, params map[string]int) (string, bool) {
	ifStmt, ok := stmt.(*ast.IfStmt)
	if !ok || ifStmt.Else != nil || ifStmt.Body == nil || len(ifStmt.Body.List) != 1 {
		return "", false
	}
	paramName, ok := matchGoEmptyCheck(ifStmt.Cond, params)
	if !ok {
		return "", false
	}
	if !assignsNonErrorDefault(ifStmt.Body.List[0], paramName) {
		return "", false
	}
	return paramName, true
}

func matchGoEmptyCheck(cond ast.Expr, params map[string]int) (string, bool) {
	bin, ok := cond.(*ast.BinaryExpr)
	if !ok {
		return "", false
	}
	if bin.Op != token.EQL && bin.Op != token.LEQ {
		return "", false
	}
	id, ok := bin.X.(*ast.Ident)
	if !ok {
		return "", false
	}
	if _, isParam := params[id.Name]; !isParam {
		return "", false
	}
	if isGoZeroOrNilExpr(bin.Y) {
		return id.Name, true
	}
	return "", false
}

func isGoZeroOrNilExpr(expr ast.Expr) bool {
	if id, ok := expr.(*ast.Ident); ok {
		return id.Name == "nil"
	}
	if lit, ok := expr.(*ast.BasicLit); ok {
		return lit.Value == `""` || lit.Value == "0"
	}
	return false
}

func assignsNonErrorDefault(stmt ast.Stmt, target string) bool {
	assign, ok := stmt.(*ast.AssignStmt)
	if !ok || assign.Tok != token.ASSIGN || len(assign.Lhs) != 1 || len(assign.Rhs) != 1 {
		return false
	}
	lhs, ok := assign.Lhs[0].(*ast.Ident)
	if !ok || lhs.Name != target {
		return false
	}
	return !isGoErrorConstructorCall(assign.Rhs[0])
}

func (sc *goFallbackScanner) unexportedDeadParamSeverity(bareName string, paramIdx int) string {
	calls := sc.callSites[bareName]
	if len(calls) == 0 {
		return "advisory"
	}
	for _, call := range calls {
		if call.Ellipsis.IsValid() || paramIdx >= len(call.Args) {
			return "advisory"
		}
		if !isGoExplicitNonEmptyArg(call.Args[paramIdx]) {
			return "advisory"
		}
	}
	return "error"
}

func isGoExplicitNonEmptyArg(expr ast.Expr) bool {
	switch e := expr.(type) {
	case *ast.BasicLit:
		return e.Value != `""` && e.Value != "0"
	case *ast.CompositeLit:
		return true
	case *ast.UnaryExpr:
		if e.Op == token.AND {
			_, ok := e.X.(*ast.CompositeLit)
			return ok
		}
		return false
	case *ast.CallExpr:
		return true
	default:
		return false
	}
}

// 2. fallback-error-catch

var goLoggingReceivers = map[string]bool{
	"log": true, "logger": true, "slog": true, "zap": true, "fmt": true, "t": true, "errors": true,
}

func (sc *goFallbackScanner) scanErrorCatchFallbacks(pf parsedFile, fd *ast.FuncDecl, fnName string) []RuleFinding {
	var findings []RuleFinding
	ast.Inspect(fd.Body, func(n ast.Node) bool {
		ifStmt, ok := n.(*ast.IfStmt)
		if !ok || ifStmt.Body == nil || !isGoErrNotNilCond(ifStmt.Cond) {
			return true
		}
		if goBlockPropagatesErr(ifStmt.Body, fd.Type) {
			return true
		}
		altFn := findGoFallbackCallInBlock(ifStmt.Body)
		if altFn == "" {
			return true
		}
		spanA := sc.nodeSpan(pf.rel, ifStmt)
		spanB := spanA
		if targetSpan, ok := sc.fnSpans[altFn]; ok {
			spanB = targetSpan
		}
		findings = append(findings, RuleFinding{
			File:     pf.rel,
			Line:     spanA.StartLine,
			Rule:     "fallback-error-catch",
			Source:   "astcheck:fallback:error-catch",
			Severity: "advisory",
			Symbol:   fnName + "->" + altFn,
			Value:    1,
			Message:  fmt.Sprintf("error branch in %s swallows error and falls back to %s", fnName, altFn),
			SpanA:    &spanA,
			SpanB:    &spanB,
		})
		return true
	})
	return findings
}

func isGoErrNotNilCond(cond ast.Expr) bool {
	bin, ok := cond.(*ast.BinaryExpr)
	if !ok || bin.Op != token.NEQ {
		return false
	}
	xID, xok := bin.X.(*ast.Ident)
	yID, yok := bin.Y.(*ast.Ident)
	if xok && yok {
		if yID.Name == "nil" && isGoErrIdentName(xID.Name) {
			return true
		}
		if xID.Name == "nil" && isGoErrIdentName(yID.Name) {
			return true
		}
	}
	return false
}

func isGoErrIdentName(name string) bool {
	low := strings.ToLower(name)
	return low == "err" || strings.HasSuffix(low, "err") || strings.HasPrefix(low, "err")
}

func goFuncReturnsTrailingError(ft *ast.FuncType) bool {
	if ft == nil || ft.Results == nil || len(ft.Results.List) == 0 {
		return false
	}
	last := ft.Results.List[len(ft.Results.List)-1]
	id, ok := last.Type.(*ast.Ident)
	return ok && id.Name == "error"
}

func goBlockPropagatesErr(block *ast.BlockStmt, ft *ast.FuncType) bool {
	propagates := false
	ast.Inspect(block, func(n ast.Node) bool {
		if propagates {
			return false
		}
		switch s := n.(type) {
		case *ast.ReturnStmt:
			if goReturnIncludesErr(s.Results, ft) {
				propagates = true
			}
		case *ast.CallExpr:
			if id, ok := s.Fun.(*ast.Ident); ok && id.Name == "panic" {
				propagates = true
			}
		}
		return !propagates
	})
	return propagates
}

func goReturnIncludesErr(results []ast.Expr, ft *ast.FuncType) bool {
	for _, r := range results {
		if id, ok := r.(*ast.Ident); ok && isGoErrIdentName(id.Name) {
			return true
		}
		if isGoErrorConstructorCall(r) {
			return true
		}
	}
	return goFuncReturnsTrailingError(ft) && goTrailingSlotPropagatesErr(results)
}

func isGoErrorWrappingCall(expr ast.Expr) bool {
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return false
	}
	name := goCallTargetName(call.Fun)
	if strings.HasSuffix(name, "Error") || strings.HasSuffix(name, "Errorf") || strings.HasSuffix(name, "Err") {
		return true
	}
	for _, arg := range call.Args {
		if id, ok := arg.(*ast.Ident); ok && isGoErrIdentName(id.Name) {
			return true
		}
	}
	return false
}

func goTrailingSlotPropagatesErr(results []ast.Expr) bool {
	if len(results) == 0 {
		return false
	}
	last := results[len(results)-1]
	if id, ok := last.(*ast.Ident); ok && id.Name == "nil" {
		return false
	}
	if isGoErrorWrappingCall(last) {
		return true
	}
	for _, lead := range results[:len(results)-1] {
		if !isGoZeroReturnSlotExpr(lead) {
			return false
		}
	}
	return len(results) >= 2
}

func isGoZeroReturnSlotExpr(expr ast.Expr) bool {
	if isGoZeroOrNilExpr(expr) {
		return true
	}
	if id, ok := expr.(*ast.Ident); ok && id.Name == "false" {
		return true
	}
	if comp, ok := expr.(*ast.CompositeLit); ok {
		return len(comp.Elts) == 0
	}
	return false
}

func isGoErrorConstructorCall(expr ast.Expr) bool {
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return false
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	pkgID, ok := sel.X.(*ast.Ident)
	if !ok {
		return false
	}
	switch pkgID.Name {
	case "fmt":
		return sel.Sel.Name == "Errorf"
	case "errors":
		return sel.Sel.Name == "New" || sel.Sel.Name == "Join"
	case "status":
		return sel.Sel.Name == "Error" || sel.Sel.Name == "Errorf"
	case "connect":
		return sel.Sel.Name == "NewError"
	default:
		return false
	}
}

func findGoFallbackCallInBlock(block *ast.BlockStmt) string {
	for _, stmt := range block.List {
		if name := goStmtFallbackCallName(stmt); name != "" {
			return name
		}
	}
	return ""
}

func goStmtFallbackCallName(stmt ast.Stmt) string {
	var exprs []ast.Expr
	switch s := stmt.(type) {
	case *ast.ReturnStmt:
		exprs = s.Results
	case *ast.AssignStmt:
		exprs = s.Rhs
	}
	for _, r := range exprs {
		if name := goNonLoggingCallName(r); name != "" {
			return name
		}
	}
	return ""
}

var goBuiltinNonFallback = map[string]bool{
	"len": true, "cap": true, "make": true, "new": true, "append": true, "min": true, "max": true,
}

func goNonLoggingCallName(expr ast.Expr) string {
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return ""
	}
	switch fn := call.Fun.(type) {
	case *ast.Ident:
		if goBuiltinNonFallback[fn.Name] {
			return ""
		}
		return fn.Name
	case *ast.SelectorExpr:
		if recv, ok := fn.X.(*ast.Ident); ok && goLoggingReceivers[strings.ToLower(recv.Name)] {
			return ""
		}
		return fn.Sel.Name
	default:
		return ""
	}
}

// 3. fallback-dual-field

func (sc *goFallbackScanner) scanGoCmpOrCalls(pf parsedFile, body *ast.BlockStmt, fnName string) []RuleFinding {
	var findings []RuleFinding
	ast.Inspect(body, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || !isGoCmpOrCall(call) || len(call.Args) < 2 {
			return true
		}
		srcA := goFieldOrEnvSource(call.Args[0])
		srcB := goFieldOrEnvSource(call.Args[1])
		if srcA == "" || srcB == "" || srcA == srcB {
			return true
		}
		span := sc.clampedSpan(pf, call)
		findings = append(findings, makeGoDualFieldFinding(pf.rel, fnName, srcA, srcB, span))
		return true
	})
	return findings
}

func isGoCmpOrCall(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Or" {
		return false
	}
	id, ok := sel.X.(*ast.Ident)
	return ok && id.Name == "cmp"
}

func (sc *goFallbackScanner) scanGoBlockDualFields(pf parsedFile, body *ast.BlockStmt, fnName string) []RuleFinding {
	var findings []RuleFinding
	varSources := make(map[string]string)
	for _, stmt := range body.List {
		recordGoVarSource(stmt, varSources)
		srcA, srcB, ok := matchGoDualFieldIf(stmt, varSources)
		if !ok {
			continue
		}
		span := sc.clampedSpan(pf, stmt)
		findings = append(findings, makeGoDualFieldFinding(pf.rel, fnName, srcA, srcB, span))
	}
	return findings
}

func recordGoVarSource(stmt ast.Stmt, varSources map[string]string) {
	assign, ok := stmt.(*ast.AssignStmt)
	if !ok || len(assign.Lhs) != 1 || len(assign.Rhs) != 1 {
		return
	}
	id, ok := assign.Lhs[0].(*ast.Ident)
	if !ok {
		return
	}
	if src := goFieldOrEnvSource(assign.Rhs[0]); src != "" {
		varSources[id.Name] = src
	}
}

func isGoStructOverlayAssign(condSrc string, stmt ast.Stmt) bool {
	assign, ok := stmt.(*ast.AssignStmt)
	if !ok || len(assign.Lhs) != 1 || len(assign.Rhs) != 1 {
		return false
	}
	lhsSrc := goFieldOrEnvSource(assign.Lhs[0])
	rhsSrc := goFieldOrEnvSource(assign.Rhs[0])
	if lhsSrc != condSrc || rhsSrc == "" {
		return false
	}
	lDot, rDot := strings.LastIndex(lhsSrc, "."), strings.LastIndex(rhsSrc, ".")
	if lDot <= 0 || rDot <= 0 {
		return false
	}
	return lhsSrc[:lDot] != rhsSrc[:rDot] && lhsSrc[lDot+1:] == rhsSrc[rDot+1:]
}

func matchGoDualFieldIf(stmt ast.Stmt, varSources map[string]string) (string, string, bool) {
	ifStmt, ok := stmt.(*ast.IfStmt)
	if !ok || ifStmt.Body == nil || len(ifStmt.Body.List) != 1 {
		return "", "", false
	}
	condSrc, targetVar := goEmptyFieldOrVarCond(ifStmt.Cond, varSources)
	if condSrc == "" {
		return "", "", false
	}
	if targetVar == "" && isGoStructOverlayAssign(condSrc, ifStmt.Body.List[0]) {
		return "", "", false
	}
	rhsSrc := goAssignedDualFieldSource(ifStmt.Body.List[0], targetVar)
	if rhsSrc == "" || rhsSrc == condSrc {
		return "", "", false
	}
	return condSrc, rhsSrc, true
}

func goEmptyFieldOrVarCond(cond ast.Expr, varSources map[string]string) (string, string) {
	bin, ok := cond.(*ast.BinaryExpr)
	if !ok || bin.Op != token.EQL || !isGoZeroOrNilExpr(bin.Y) {
		return "", ""
	}
	if id, ok := bin.X.(*ast.Ident); ok {
		if src := varSources[id.Name]; src != "" {
			return src, id.Name
		}
		return "", ""
	}
	return goFieldOrEnvSource(bin.X), ""
}

func goAssignedDualFieldSource(stmt ast.Stmt, targetVar string) string {
	switch s := stmt.(type) {
	case *ast.AssignStmt:
		if len(s.Lhs) != 1 || len(s.Rhs) != 1 {
			return ""
		}
		if targetVar != "" {
			id, ok := s.Lhs[0].(*ast.Ident)
			if !ok || id.Name != targetVar {
				return ""
			}
		}
		return goFieldOrEnvSource(s.Rhs[0])
	case *ast.ReturnStmt:
		if len(s.Results) == 1 {
			return goFieldOrEnvSource(s.Results[0])
		}
	}
	return ""
}

func goFieldOrEnvSource(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.SelectorExpr:
		if id, ok := e.X.(*ast.Ident); ok {
			return id.Name + "." + e.Sel.Name
		}
		return e.Sel.Name
	case *ast.IndexExpr:
		if lit, ok := e.Index.(*ast.BasicLit); ok {
			return goIndexBaseName(e.X) + "[" + lit.Value + "]"
		}
	case *ast.CallExpr:
		return goEnvCallSource(e)
	}
	return ""
}

func goIndexBaseName(expr ast.Expr) string {
	if id, ok := expr.(*ast.Ident); ok {
		return id.Name
	}
	if sel, ok := expr.(*ast.SelectorExpr); ok {
		return sel.Sel.Name
	}
	return "map"
}

func goEnvCallSource(call *ast.CallExpr) string {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Getenv" || len(call.Args) != 1 {
		return ""
	}
	pkgID, ok := sel.X.(*ast.Ident)
	if !ok || pkgID.Name != "os" {
		return ""
	}
	lit, ok := call.Args[0].(*ast.BasicLit)
	if !ok {
		return ""
	}
	return "env:" + strings.Trim(lit.Value, `"`)
}

func makeGoDualFieldFinding(rel, fnName, srcA, srcB string, span FindingSpan) RuleFinding {
	return RuleFinding{
		File:     rel,
		Line:     span.StartLine,
		Rule:     "fallback-dual-field",
		Source:   "astcheck:fallback:dual-field",
		Severity: "advisory",
		Symbol:   fmt.Sprintf("%s:%s->%s", fnName, srcA, srcB),
		Value:    1,
		Message:  fmt.Sprintf("dual-field fallback in %s between %s and %s", fnName, srcA, srcB),
		SpanA:    &span,
		SpanB:    &span,
	}
}

func (sc *goFallbackScanner) nodeSpan(rel string, node ast.Node) FindingSpan {
	return FindingSpan{
		File:      rel,
		StartLine: sc.fset.Position(node.Pos()).Line,
		EndLine:   sc.fset.Position(node.End()).Line,
	}
}

func (sc *goFallbackScanner) clampedSpan(pf parsedFile, node ast.Node) FindingSpan {
	span := sc.nodeSpan(pf.rel, node)
	if pf.lines > 0 && span.EndLine < pf.lines {
		span.EndLine = min(span.EndLine+4, pf.lines)
	}
	return span
}
