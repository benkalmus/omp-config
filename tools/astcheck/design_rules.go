package main

import (
	"cmp"
	"fmt"
	"go/ast"
	"go/token"
	"go/types"
	"sort"
	"strconv"
	"strings"
)

const (
	paramBagMinFields        = 4
	privateStructAmberFields = 9
	privateStructRedFields   = 10
	publicStructAmberFields  = 13
	publicStructRedFields    = 15
	privateIfaceMaxMethods   = 4
	publicIfaceMaxMethods    = 7
	singleCallerLeafMaxLines = 6
	singleCallerLeafMaxCyc   = 2
	prodStrRedLines          = 10
	prodStrRedChars          = 500
	prodStrAmberLines        = 9
	prodStrAmberChars        = 400
	testStrRedLines          = 12
	testStrRedChars          = 625
	testStrAmberLines        = 10
	testStrAmberChars        = 500
)

type FindingSpan struct {
	File      string `json:"file"`
	StartLine int    `json:"startLine"`
	EndLine   int    `json:"endLine"`
}

type RuleFinding struct {
	File     string       `json:"file"`
	Line     int          `json:"line"`
	Rule     string       `json:"rule"`
	Message  string       `json:"message"`
	Source   string       `json:"source,omitempty"`
	Severity string       `json:"severity,omitempty"`
	Symbol   string       `json:"symbol,omitempty"`
	Caller   string       `json:"caller,omitempty"`
	Value    int          `json:"value,omitempty"`
	SpanA    *FindingSpan `json:"spanA,omitempty"`
	SpanB    *FindingSpan `json:"spanB,omitempty"`
}

type parsedFile struct {
	rel   string
	file  *ast.File
	lines int
}

type funcParamSpec struct {
	index int
	name  string
	kind  string
}

type unexportedFuncInfo struct {
	file       string
	line       int
	name       string
	params     []funcParamSpec
	branchVars map[string]bool
}

type paramEvidence struct {
	literals        map[string]bool
	literalBoolArg  bool
	computedBoolArg bool
}

type prodFuncDecl struct {
	rel string
	fn  *ast.FuncDecl
}

type prodTypeDecl struct {
	rel  string
	spec *ast.TypeSpec
}

func collectDesignRuleFindings(fset *token.FileSet, pkg *packageData, singleUse []SingleUseStruct) []RuleFinding {
	findings := make([]RuleFinding, 0)
	findings = append(findings, findModeParamFindings(fset, pkg)...)
	findings = append(findings, findEagerErrorArgFindings(fset, pkg)...)
	findings = append(findings, findTypeLifetimeFindings(fset, pkg, singleUse)...)
	findings = append(findings, findRedundantReceiverParamFindings(fset, pkg)...)
	findings = append(findings, findSingleCallerLeafFindings(fset, pkg)...)
	findings = append(findings, findSingleUseGlobalFindings(fset, pkg)...)
	findings = append(findings, findLargeStringLiteralFindings(fset, pkg)...)
	findings = append(findings, findEndpointAndPathFindings(fset, pkg)...)
	findings = append(findings, findUnusedReceiverFindings(fset, pkg)...)
	findings = append(findings, findErrorAsPredicateFindings(fset, pkg)...)
	findings = append(findings, findIgnoredReturnFindings(fset, pkg)...)
	findings = append(findings, findWideReturnTupleFindings(fset, pkg)...)
	sort.Slice(findings, func(i, j int) bool {
		if findings[i].File != findings[j].File {
			return findings[i].File < findings[j].File
		}
		if findings[i].Line != findings[j].Line {
			return findings[i].Line < findings[j].Line
		}
		return findings[i].Rule < findings[j].Rule
	})
	return findings
}

func filterRuleFindingsByFile(items []RuleFinding, filter string) []RuleFinding {
	if filter == "" {
		return items
	}
	out := make([]RuleFinding, 0, len(items))
	for _, item := range items {
		if matchesFileFilter(item.File, filter) || strings.Contains(item.Message, filter) {
			out = append(out, item)
		}
	}
	return out
}

func countReturnTupleSlots(results *ast.FieldList) (int, int) {
	if results == nil {
		return 0, 0
	}
	total := 0
	nonErr := 0
	for _, f := range results.List {
		n := len(f.Names)
		if n == 0 {
			n = 1
		}
		total += n
		if id, ok := f.Type.(*ast.Ident); !ok || id.Name != "error" {
			nonErr += n
		}
	}
	return total, nonErr
}

func findWideReturnTupleFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	var out []RuleFinding
	for _, item := range prodFuncDecls(pkg) {
		fn := item.fn
		if fn.Name == nil || ast.IsExported(fn.Name.Name) {
			continue
		}
		total, nonErr := countReturnTupleSlots(fn.Type.Results)
		if total < 4 || nonErr < 3 {
			continue
		}
		sym := fn.Name.Name
		if recv := funcDeclRecvType(fn); recv != "" {
			sym = recv + "." + sym
		}
		line := fset.Position(fn.Pos()).Line
		out = append(out, RuleFinding{
			File:     item.rel,
			Line:     line,
			Rule:     "wide-return-tuple",
			Severity: "advisory",
			Source:   "astcheck:wide-return-tuple",
			Symbol:   sym,
			Value:    total,
			Message:  fmt.Sprintf("unexported %s returns %d positional values (%d non-error); prefer cohesive methods on a shared scope struct instead of wide positional tuples", sym, total, nonErr),
		})
	}
	return out
}

func prodFuncDecls(pkg *packageData) []prodFuncDecl {
	var out []prodFuncDecl
	for _, pf := range pkg.prodFiles {
		if ast.IsGenerated(pf.file) {
			continue
		}
		for _, decl := range pf.file.Decls {
			if fn, ok := decl.(*ast.FuncDecl); ok && fn.Body != nil {
				out = append(out, prodFuncDecl{rel: pf.rel, fn: fn})
			}
		}
	}
	return out
}

func prodTypeDecls(pkg *packageData) []prodTypeDecl {
	var out []prodTypeDecl
	for _, pf := range pkg.prodFiles {
		if ast.IsGenerated(pf.file) {
			continue
		}
		out = appendFileTypeDecls(pf, out)
	}
	return out
}

func appendFileTypeDecls(pf parsedFile, out []prodTypeDecl) []prodTypeDecl {
	for _, decl := range pf.file.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok || gd.Tok != token.TYPE {
			continue
		}
		for _, spec := range gd.Specs {
			if ts, ok := spec.(*ast.TypeSpec); ok {
				out = append(out, prodTypeDecl{rel: pf.rel, spec: ts})
			}
		}
	}
	return out
}

// --- Rule 1: mode-param ---

func findModeParamFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	targets := indexModeTargets(fset, pkg)
	if len(targets) == 0 {
		return nil
	}
	evidence := make(map[string]map[int]*paramEvidence)
	for _, item := range prodFuncDecls(pkg) {
		recordModeCallsInFunc(item.fn, targets, evidence)
	}
	var findings []RuleFinding
	for _, info := range targets {
		findings = append(findings, info.eval(evidence[info.name])...)
	}
	return findings
}

func indexModeTargets(fset *token.FileSet, pkg *packageData) map[string]*unexportedFuncInfo {
	targets := make(map[string]*unexportedFuncInfo)
	for _, item := range prodFuncDecls(pkg) {
		if ast.IsExported(item.fn.Name.Name) {
			continue
		}
		params := extractModeCandidateParams(item.fn)
		if len(params) == 0 {
			continue
		}
		targets[item.fn.Name.Name] = &unexportedFuncInfo{
			file:       item.rel,
			line:       fset.Position(item.fn.Pos()).Line,
			name:       item.fn.Name.Name,
			params:     params,
			branchVars: collectBranchConditionIdents(item.fn.Body),
		}
	}
	return targets
}

func recordModeCallsInFunc(
	fn *ast.FuncDecl,
	targets map[string]*unexportedFuncInfo,
	evidence map[string]map[int]*paramEvidence,
) {
	callerParams := funcParamNames(fn)
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		info, exists := targets[calleeName(call.Fun)]
		if exists {
			info.recordCallArgs(call, callerParams, evidence)
		}
		return true
	})
}

func (info *unexportedFuncInfo) recordCallArgs(
	call *ast.CallExpr,
	callerParams map[string]bool,
	evidence map[string]map[int]*paramEvidence,
) {
	for _, p := range info.params {
		if p.index >= len(call.Args) {
			continue
		}
		ev := ensureParamEvidence(evidence, info.name, p.index)
		ev.recordArg(p, call.Args[p.index], callerParams)
	}
}

func (ev *paramEvidence) recordArg(p funcParamSpec, arg ast.Expr, callerParams map[string]bool) {
	if lit, isLit := literalKey(arg); isLit {
		ev.literals[lit] = true
		if p.kind == "bool" {
			ev.literalBoolArg = true
		}
		return
	}
	if p.kind == "bool" && !isForwardedParam(arg, callerParams) {
		ev.computedBoolArg = true
	}
}

func (info *unexportedFuncInfo) eval(byParam map[int]*paramEvidence) []RuleFinding {
	var out []RuleFinding
	for _, p := range info.params {
		ev := byParam[p.index]
		if ev == nil || !info.branchVars[p.name] {
			continue
		}
		if len(ev.literals) >= 2 || (p.kind == "bool" && ev.literalBoolArg) {
			out = append(out, RuleFinding{
				File:     info.file,
				Line:     info.line,
				Rule:     "mode-param",
				Message:  fmt.Sprintf("%s branches on %s param '%s' (literal call args); split into focused helpers", info.name, p.kind, p.name),
				Source:   "astcheck:mode-param",
				Severity: "error",
				Symbol:   info.name,
				Value:    1,
			})
			continue
		}
		if p.kind == "bool" && ev.computedBoolArg {
			out = append(out, RuleFinding{
				File:     info.file,
				Line:     info.line,
				Rule:     "mode-param",
				Message:  fmt.Sprintf("%s branches on bool param '%s' (caller-computed); double-check whether two focused entrypoints are clearer than a boolean mode flag", info.name, p.name),
				Source:   "astcheck:mode-param",
				Severity: "advisory",
				Symbol:   info.name,
				Value:    1,
			})
		}
	}
	return out
}

func ensureParamEvidence(m map[string]map[int]*paramEvidence, name string, idx int) *paramEvidence {
	inner, ok := m[name]
	if !ok {
		inner = make(map[int]*paramEvidence)
		m[name] = inner
	}
	if inner[idx] == nil {
		inner[idx] = &paramEvidence{literals: make(map[string]bool)}
	}
	return inner[idx]
}

func funcParamNames(fn *ast.FuncDecl) map[string]bool {
	out := make(map[string]bool)
	addFieldNames(fn.Recv, out)
	addFieldNames(fn.Type.Params, out)
	return out
}

func addFieldNames(fl *ast.FieldList, out map[string]bool) {
	if fl == nil {
		return
	}
	for _, field := range fl.List {
		for _, name := range field.Names {
			out[name.Name] = true
		}
	}
}

func isForwardedParam(arg ast.Expr, callerParams map[string]bool) bool {
	for {
		sel, ok := arg.(*ast.SelectorExpr)
		if !ok {
			break
		}
		arg = sel.X
	}
	ident, ok := arg.(*ast.Ident)
	return ok && callerParams[ident.Name]
}

func extractModeCandidateParams(fn *ast.FuncDecl) []funcParamSpec {
	if fn.Type.Params == nil {
		return nil
	}
	var out []funcParamSpec
	idx := 0
	for _, field := range fn.Type.Params.List {
		kind := modeParamKind(field.Type)
		if len(field.Names) == 0 {
			idx++
			continue
		}
		for _, name := range field.Names {
			if kind != "" && name.Name != "_" {
				out = append(out, funcParamSpec{index: idx, name: name.Name, kind: kind})
			}
			idx++
		}
	}
	return out
}

func modeParamKind(expr ast.Expr) string {
	ident, ok := expr.(*ast.Ident)
	if !ok {
		return ""
	}
	if ident.Name == "bool" || ident.Name == "string" || ident.Name == "int" {
		return ident.Name
	}
	return ""
}

func collectBranchConditionIdents(body *ast.BlockStmt) map[string]bool {
	used := make(map[string]bool)
	ast.Inspect(body, func(n ast.Node) bool {
		switch stmt := n.(type) {
		case *ast.IfStmt:
			recordExprIdents(stmt.Cond, used)
		case *ast.SwitchStmt:
			recordExprIdents(stmt.Tag, used)
		}
		return true
	})
	return used
}

func recordExprIdents(expr ast.Expr, out map[string]bool) {
	if expr == nil {
		return
	}
	ast.Inspect(expr, func(n ast.Node) bool {
		if id, ok := n.(*ast.Ident); ok {
			out[id.Name] = true
		}
		return true
	})
}

func literalKey(expr ast.Expr) (string, bool) {
	switch e := expr.(type) {
	case *ast.Ident:
		if e.Name == "true" || e.Name == "false" {
			return "bool:" + e.Name, true
		}
	case *ast.BasicLit:
		if e.Kind == token.STRING || e.Kind == token.INT {
			return e.Kind.String() + ":" + e.Value, true
		}
	}
	return "", false
}

func calleeName(fun ast.Expr) string {
	switch f := fun.(type) {
	case *ast.Ident:
		return f.Name
	case *ast.SelectorExpr:
		return f.Sel.Name
	}
	return ""
}

// --- Rule 2: eager-error-arg (surrounding-code aware, commit-hint) ---

type eagerErrorWalker struct {
	fset            *token.FileSet
	rel             string
	localUnexported map[string]bool
	happyPathCallee map[string]bool
	out             *[]RuleFinding
}

func hasHappyPathEarlyReturn(body *ast.BlockStmt) bool {
	if body == nil || len(body.List) == 0 {
		return false
	}
	ifStmt, ok := body.List[0].(*ast.IfStmt)
	if !ok || ifStmt.Body == nil || len(ifStmt.Body.List) == 0 {
		return false
	}
	ret, ok := ifStmt.Body.List[0].(*ast.ReturnStmt)
	if !ok || len(ret.Results) != 1 {
		return false
	}
	id, ok := ret.Results[0].(*ast.Ident)
	return ok && id.Name == "nil"
}

func isErrorBranchCond(cond ast.Expr) bool {
	text := types.ExprString(cond)
	return strings.Contains(text, "err != nil") || strings.Contains(text, "!ok")
}

func findEagerErrorArgFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	localUnexported := make(map[string]bool)
	happyPathCallee := make(map[string]bool)
	decls := prodFuncDecls(pkg)
	for _, item := range decls {
		if ast.IsExported(item.fn.Name.Name) {
			continue
		}
		localUnexported[item.fn.Name.Name] = true
		if hasHappyPathEarlyReturn(item.fn.Body) {
			happyPathCallee[item.fn.Name.Name] = true
		}
	}
	var findings []RuleFinding
	for _, item := range decls {
		w := eagerErrorWalker{
			fset:            fset,
			rel:             item.rel,
			localUnexported: localUnexported,
			happyPathCallee: happyPathCallee,
			out:             &findings,
		}
		w.walk(item.fn.Body, false, false)
	}
	return findings
}

func (w eagerErrorWalker) walk(node ast.Node, inLoop, inErrBranch bool) {
	if node == nil {
		return
	}
	switch n := node.(type) {
	case *ast.ForStmt:
		w.walk(n.Body, true, inErrBranch)
		return
	case *ast.RangeStmt:
		w.walk(n.Body, true, inErrBranch)
		return
	case *ast.IfStmt:
		w.walkIf(n, inLoop, inErrBranch)
		return
	case *ast.ReturnStmt:
		w.walkReturn(n, inLoop, inErrBranch)
		return
	case *ast.CallExpr:
		w.checkCall(n, inLoop, inErrBranch)
	}
	ast.Inspect(node, func(child ast.Node) bool {
		if child == nil || child == node {
			return true
		}
		w.walk(child, inLoop, inErrBranch)
		return false
	})
}

func (w eagerErrorWalker) walkIf(n *ast.IfStmt, inLoop, inErrBranch bool) {
	errBranch := inErrBranch || isErrorBranchCond(n.Cond)
	w.walk(n.Init, inLoop, inErrBranch)
	w.walk(n.Cond, inLoop, inErrBranch)
	w.walk(n.Body, inLoop, errBranch)
	w.walk(n.Else, inLoop, inErrBranch)
}

func (w eagerErrorWalker) walkReturn(n *ast.ReturnStmt, inLoop, inErrBranch bool) {
	for _, res := range n.Results {
		if call, ok := res.(*ast.CallExpr); ok && !w.happyPathCallee[calleeName(call.Fun)] {
			continue
		}
		w.walk(res, inLoop, inErrBranch)
	}
}

func (w eagerErrorWalker) checkCall(call *ast.CallExpr, inLoop, inErrBranch bool) {
	callee := calleeName(call.Fun)
	if inErrBranch || !w.localUnexported[callee] || (!inLoop && !w.happyPathCallee[callee]) {
		return
	}
	for _, arg := range call.Args {
		eager := eagerErrorCallName(arg)
		if eager == "" {
			continue
		}
		*w.out = append(*w.out, RuleFinding{
			File:     w.rel,
			Line:     w.fset.Position(call.Pos()).Line,
			Rule:     "eager-error-arg",
			Message:  fmt.Sprintf("call to %s eagerly allocates via %s on happy path; pass structured context (e.g. role/index) instead of pre-formatted strings or printf varargs", callee, eager),
			Source:   "astcheck:eager-error-arg",
			Severity: "commit-hint",
		})
		return
	}
}

func eagerErrorCallName(expr ast.Expr) string {
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return ""
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return ""
	}
	pkg, ok := sel.X.(*ast.Ident)
	if !ok {
		return ""
	}
	full := pkg.Name + "." + sel.Sel.Name
	if full == "fmt.Sprintf" || full == "fmt.Errorf" || full == "errors.New" {
		return full
	}
	return ""
}

// --- Rule 3: type-lifetime ---

func findTypeLifetimeFindings(fset *token.FileSet, pkg *packageData, singleUse []SingleUseStruct) []RuleFinding {
	singleUseSet := make(map[string]bool, len(singleUse))
	for _, s := range singleUse {
		singleUseSet[s.Name] = true
	}
	var findings []RuleFinding
	findings = append(findings, findStructLifetimeFindings(fset, pkg, singleUseSet)...)
	findings = append(findings, findOneShotNamedTypes(fset, pkg)...)
	findings = append(findings, findInterfaceLifetimeFindings(fset, pkg)...)
	return findings
}

func isExemptStructName(name string) bool {
	return strings.HasSuffix(name, "Options") || strings.HasSuffix(name, "Config")
}

func countStructFields(st *ast.StructType) (int, bool) {
	if st.Fields == nil {
		return 0, false
	}
	count := 0
	hasTag := false
	for _, f := range st.Fields.List {
		if f.Tag != nil && strings.Trim(f.Tag.Value, "`") != "" {
			hasTag = true
		}
		if len(f.Names) == 0 {
			count++
		} else {
			count += len(f.Names)
		}
	}
	return count, hasTag
}

type structLifetimeChecker struct {
	fset           *token.FileSet
	pkg            *packageData
	singleUseSet   map[string]bool
	constructions  map[string]map[string]bool
	callers        map[string]map[string]bool
	methodsByType  map[string]map[string]bool
	ifaceMethods   map[string]bool
	extMethodCalls map[string]map[string]bool
}

func findStructLifetimeFindings(fset *token.FileSet, pkg *packageData, singleUseSet map[string]bool) []RuleFinding {
	methodsByType := collectProdTypeMethodSets(pkg)
	checker := structLifetimeChecker{
		fset:           fset,
		pkg:            pkg,
		singleUseSet:   singleUseSet,
		constructions:  countCompositeLitOwners(pkg),
		callers:        buildCallerSets(pkg),
		methodsByType:  methodsByType,
		ifaceMethods:   collectPackageInterfaceMethods(pkg),
		extMethodCalls: collectExternalMethodCalls(pkg, methodsByType),
	}
	var findings []RuleFinding
	for _, item := range prodTypeDecls(pkg) {
		st, ok := item.spec.Type.(*ast.StructType)
		if !ok {
			continue
		}
		if f, hit := checker.eval(item, st); hit {
			findings = append(findings, f)
		}
	}
	return findings
}

func (c structLifetimeChecker) hasInterfaceOrExportedMethod(mset map[string]bool) bool {
	for mname := range mset {
		if c.ifaceMethods[mname] || ast.IsExported(mname) {
			return true
		}
	}
	return false
}

func isConcurrencyType(expr ast.Expr) bool {
	for {
		star, ok := expr.(*ast.StarExpr)
		if !ok {
			break
		}
		expr = star.X
	}
	if _, ok := expr.(*ast.ChanType); ok {
		return true
	}
	sel, ok := expr.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	id, ok := sel.X.(*ast.Ident)
	return ok && (id.Name == "sync" || id.Name == "atomic")
}

func hasConcurrencyField(st *ast.StructType) bool {
	if st.Fields == nil {
		return false
	}
	for _, f := range st.Fields.List {
		if isConcurrencyType(f.Type) {
			return true
		}
	}
	return false
}

func (c structLifetimeChecker) hasTypeRefs(name string) bool {
	return c.pkg.paramTypeRefs[name] > 0 ||
		c.pkg.resultTypeRefs[name] > 0 ||
		c.pkg.fieldTypeRefs[name] > 0 ||
		c.pkg.varTypeRefs[name] > 0
}

func (c structLifetimeChecker) isOneMethodParamBag(name string, fields int, st *ast.StructType) bool {
	if ast.IsExported(name) || fields < paramBagMinFields || c.hasTypeRefs(name) {
		return false
	}
	if len(c.constructions[name]) == 0 || hasConcurrencyField(st) {
		return false
	}
	mset := c.methodsByType[name]
	if len(mset) < 1 || len(mset) > 2 || c.hasInterfaceOrExportedMethod(mset) {
		return false
	}
	return len(c.extMethodCalls[name]) <= 1
}

func structLifetimeFinding(file string, line int, symbol, severity, message string, value int) RuleFinding {
	return RuleFinding{
		File:     file,
		Line:     line,
		Rule:     "type-lifetime",
		Message:  message,
		Source:   "astcheck:type-lifetime",
		Severity: severity,
		Symbol:   symbol,
		Value:    value,
	}
}

func (c structLifetimeChecker) isBreadthOneZeroMethod(name string) bool {
	if ast.IsExported(name) || c.pkg.methodReceivers[name] != 0 || c.singleUseSet[name] {
		return false
	}
	return isBreadthOneChain(name, c.pkg, c.constructions, c.callers)
}

func funcReturnsScalarType(results *ast.FieldList, name string) bool {
	if results == nil {
		return false
	}
	matched := false
	for _, f := range results.List {
		expr := f.Type
		if star, ok := expr.(*ast.StarExpr); ok {
			expr = star.X
		}
		if id, ok := expr.(*ast.Ident); ok && id.Name == name {
			matched = true
			continue
		}
		if nodeMentionsIdent(f.Type, name) {
			return false
		}
	}
	return matched
}

func (c structLifetimeChecker) isUnpackOnlyReturnBag(name string, fields int, st *ast.StructType) (string, bool) {
	if ast.IsExported(name) || fields < 3 || c.singleUseSet[name] || hasConcurrencyField(st) {
		return "", false
	}
	nonResultRefs := c.pkg.methodReceivers[name] + c.pkg.paramTypeRefs[name] + c.pkg.fieldTypeRefs[name] + c.pkg.varTypeRefs[name]
	if nonResultRefs != 0 || c.pkg.resultTypeRefs[name] != 1 || len(c.constructions[name]) != 1 {
		return "", false
	}
	for _, item := range prodFuncDecls(c.pkg) {
		if funcReturnsScalarType(item.fn.Type.Results, name) {
			return item.fn.Name.Name, true
		}
	}
	return "", false
}

func (c structLifetimeChecker) eval(item prodTypeDecl, st *ast.StructType) (RuleFinding, bool) {
	name := item.spec.Name.Name
	fields, hasTag := countStructFields(st)
	if hasTag {
		return RuleFinding{}, false
	}
	line := c.fset.Position(item.spec.Pos()).Line
	if c.isOneMethodParamBag(name, fields, st) {
		msg := fmt.Sprintf("unexported struct %s has %d fields, 0 signature refs, and only 1 externally-called method; replace one-shot builder/parameter bag with a shared multi-method scope struct (>= 3 methods) or direct parameters", name, fields)
		return structLifetimeFinding(item.rel, line, name, "error", msg, typeFileBreadth(c.pkg, name)), true
	}
	if isExemptStructName(name) {
		return RuleFinding{}, false
	}
	amber, red, scope := privateStructAmberFields, privateStructRedFields, "unexported"
	if ast.IsExported(name) {
		amber, red, scope = publicStructAmberFields, publicStructRedFields, "exported"
	}
	if fields > red {
		msg := fmt.Sprintf("%s struct %s has %d fields (max %d); keep only shared client/config fields on ONE shared builder/scope struct with cohesive methods and pass per-call inputs as method parameters (do not split into single-use or 0-method sub-structs)", scope, name, fields, red)
		return structLifetimeFinding(item.rel, line, name, "error", msg, fields), true
	}
	if fields >= amber {
		msg := fmt.Sprintf("%s struct %s has %d fields (approaching limit %d)", scope, name, fields, red)
		return structLifetimeFinding(item.rel, line, name, "advisory", msg, fields), true
	}
	if c.isBreadthOneZeroMethod(name) {
		msg := fmt.Sprintf("unexported 0-method struct %s has breadth-1 lifetime (constructed in 1 func and only forwarded down a single-caller chain); pass values directly or add cohesive methods", name)
		return structLifetimeFinding(item.rel, line, name, "error", msg, typeFileBreadth(c.pkg, name)), true
	}
	if ctorName, ok := c.isUnpackOnlyReturnBag(name, fields, st); ok {
		remedy := fmt.Sprintf("put cohesive methods on %s or on a shared scope struct instead of returning a 0-method value bag", name)
		if fields < 4 {
			remedy = fmt.Sprintf("return the %d values directly or put cohesive methods on %s", fields, name)
		}
		msg := fmt.Sprintf("unexported 0-method struct %s (%d fields) is only returned by 1 helper and unpacked by callers (0 param/field refs); %s", name, fields, remedy)
		finding := structLifetimeFinding(item.rel, line, name, "error", msg, typeFileBreadth(c.pkg, name, ctorName))
		finding.Source = "astcheck:type-lifetime:unpack-return-bag"
		return finding, true
	}
	return RuleFinding{}, false
}

func isStatusFieldName(name string) bool {
	switch strings.ToLower(name) {
	case "found", "matched", "exists", "valid", "ok", "handled":
		return true
	}
	return false
}

func isBoolTypeIdent(expr ast.Expr) bool {
	id, ok := expr.(*ast.Ident)
	return ok && id.Name == "bool"
}

func extractStructStatusFields(st *ast.StructType) []string {
	if st.Fields == nil {
		return nil
	}
	var out []string
	for _, f := range st.Fields.List {
		if !isBoolTypeIdent(f.Type) {
			continue
		}
		for _, name := range f.Names {
			if isStatusFieldName(name.Name) {
				out = append(out, name.Name)
			}
		}
	}
	return out
}

func collectPackageInterfaceDefs(pkg *packageData) map[string][]string {
	out := make(map[string][]string)
	for _, item := range prodTypeDecls(pkg) {
		iface, ok := item.spec.Type.(*ast.InterfaceType)
		if !ok || iface.Methods == nil {
			continue
		}
		methods := interfaceMethodNames(iface)
		if len(methods) > 0 {
			out[item.spec.Name.Name] = methods
		}
	}
	return out
}

func extractEmbeddedTypeName(expr ast.Expr) string {
	if star, ok := expr.(*ast.StarExpr); ok {
		expr = star.X
	}
	if id, ok := expr.(*ast.Ident); ok {
		return id.Name
	}
	return ""
}

func collectStructBases(st *ast.StructType, mset map[string]bool, ifaces map[string][]string) []string {
	var bases []string
	if st.Fields != nil {
		for _, f := range st.Fields.List {
			if len(f.Names) == 0 {
				if emb := extractEmbeddedTypeName(f.Type); emb != "" {
					bases = append(bases, emb)
				}
			}
		}
	}
	for ifaceName, reqMethods := range ifaces {
		if satisfiesAllMethods(mset, reqMethods) {
			bases = append(bases, "iface:"+ifaceName)
		}
	}
	sort.Strings(bases)
	return bases
}

func satisfiesAllMethods(mset map[string]bool, reqMethods []string) bool {
	if len(mset) == 0 {
		return false
	}
	for _, m := range reqMethods {
		if !mset[m] {
			return false
		}
	}
	return true
}

func collectPackageProdTypes(fset *token.FileSet, pkg *packageData) []ProdType {
	methodsByType := collectProdTypeMethodSets(pkg)
	ifaces := collectPackageInterfaceDefs(pkg)
	var out []ProdType
	for _, item := range prodTypeDecls(pkg) {
		st, ok := item.spec.Type.(*ast.StructType)
		if !ok {
			continue
		}
		name := item.spec.Name.Name
		fields, _ := countStructFields(st)
		mset := methodsByType[name]
		out = append(out, ProdType{
			File:         item.rel,
			Line:         fset.Position(item.spec.Pos()).Line,
			Name:         name,
			Exported:     ast.IsExported(name),
			Fields:       fields,
			Methods:      sortedBoolMapKeys(mset),
			StatusFields: extractStructStatusFields(st),
			Bases:        collectStructBases(st, mset, ifaces),
		})
	}
	return out
}

func sortedBoolMapKeys(m map[string]bool) []string {
	if len(m) == 0 {
		return nil
	}
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func compareProdTypes(a, b ProdType) int {
	if a.File != b.File {
		return cmp.Compare(a.File, b.File)
	}
	if a.Line != b.Line {
		return cmp.Compare(a.Line, b.Line)
	}
	return cmp.Compare(a.Name, b.Name)
}

func collectProdTypeMethodSets(pkg *packageData) map[string]map[string]bool {
	out := make(map[string]map[string]bool)
	for _, pf := range pkg.prodFiles {
		if !ast.IsGenerated(pf.file) {
			recordMethodSetsInFile(pf.file, out)
		}
	}
	return out
}

func collectPackageInterfaceMethods(pkg *packageData) map[string]bool {
	out := make(map[string]bool)
	for _, item := range prodTypeDecls(pkg) {
		iface, ok := item.spec.Type.(*ast.InterfaceType)
		if !ok || iface.Methods == nil {
			continue
		}
		for _, mname := range interfaceMethodNames(iface) {
			out[mname] = true
		}
	}
	return out
}

func funcDeclRecvType(fn *ast.FuncDecl) string {
	if fn.Recv == nil || len(fn.Recv.List) == 0 {
		return ""
	}
	return receiverBaseName(fn.Recv.List[0].Type)
}

func recordExtCallsInFunc(fn *ast.FuncDecl, typesByMethod map[string][]string, out map[string]map[string]bool) {
	recvType := funcDeclRecvType(fn)
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		for _, typeName := range typesByMethod[sel.Sel.Name] {
			if typeName != recvType {
				addSetEntry(out, typeName, sel.Sel.Name)
			}
		}
		return true
	})
}

func collectExternalMethodCalls(pkg *packageData, methodsByType map[string]map[string]bool) map[string]map[string]bool {
	typesByMethod := make(map[string][]string)
	for typeName, mset := range methodsByType {
		for mname := range mset {
			typesByMethod[mname] = append(typesByMethod[mname], typeName)
		}
	}
	out := make(map[string]map[string]bool)
	for _, item := range prodFuncDecls(pkg) {
		recordExtCallsInFunc(item.fn, typesByMethod, out)
	}
	return out
}

func countCompositeLitOwners(pkg *packageData) map[string]map[string]bool {
	owners := make(map[string]map[string]bool)
	for _, item := range prodFuncDecls(pkg) {
		fnName := item.fn.Name.Name
		ast.Inspect(item.fn.Body, func(n ast.Node) bool {
			if lit, ok := n.(*ast.CompositeLit); ok {
				if id, ok := lit.Type.(*ast.Ident); ok {
					addSetEntry(owners, id.Name, fnName)
				}
			}
			return true
		})
	}
	return owners
}

func buildCallerSets(pkg *packageData) map[string]map[string]bool {
	callers := make(map[string]map[string]bool)
	for _, item := range prodFuncDecls(pkg) {
		bareName := item.fn.Name.Name
		callerName := funcDeclName(item.fn)
		ast.Inspect(item.fn.Body, func(n ast.Node) bool {
			if call, ok := n.(*ast.CallExpr); ok {
				if callee := calleeName(call.Fun); callee != "" && callee != bareName {
					addSetEntry(callers, callee, callerName)
				}
			}
			return true
		})
	}
	return callers
}

func addSetEntry(m map[string]map[string]bool, key, val string) {
	if m[key] == nil {
		m[key] = make(map[string]bool)
	}
	m[key][val] = true
}

func isBreadthOneChain(
	typeName string,
	pkg *packageData,
	constructions map[string]map[string]bool,
	callers map[string]map[string]bool,
) bool {
	if pkg.varTypeRefs[typeName] > 0 || pkg.fieldTypeRefs[typeName] > 0 || len(constructions[typeName]) != 1 {
		return false
	}
	consumers := funcsTakingParamType(pkg, typeName)
	if len(consumers) < 2 {
		return false
	}
	for _, fnName := range consumers {
		if len(callers[fnName]) > 1 {
			return false
		}
	}
	return true
}

func funcsTakingParamType(pkg *packageData, typeName string) []string {
	var out []string
	for _, item := range prodFuncDecls(pkg) {
		if item.fn.Type.Params != nil && paramListMentions(item.fn.Type.Params, typeName) {
			out = append(out, item.fn.Name.Name)
		}
	}
	return out
}

func paramListMentions(fields *ast.FieldList, typeName string) bool {
	found := false
	for _, f := range fields.List {
		ast.Inspect(f.Type, func(n ast.Node) bool {
			if id, ok := n.(*ast.Ident); ok && id.Name == typeName {
				found = true
				return false
			}
			return true
		})
	}
	return found
}

func findOneShotNamedTypes(fset *token.FileSet, pkg *packageData) []RuleFinding {
	enumTypes := collectConstTypedNames(pkg)
	var findings []RuleFinding
	for _, item := range prodTypeDecls(pkg) {
		if !isOneShotNamedCandidate(item.spec, pkg, enumTypes) {
			continue
		}
		name := item.spec.Name.Name
		if countFuncsReferencingIdent(pkg, name) <= 1 {
			findings = append(findings, RuleFinding{
				File:     item.rel,
				Line:     fset.Position(item.spec.Pos()).Line,
				Rule:     "type-lifetime",
				Message:  fmt.Sprintf("unexported 0-method named type %s is used in <= 1 function; use the underlying type directly or add cohesive methods", name),
				Source:   "astcheck:type-lifetime",
				Severity: "error",
				Symbol:   name,
				Value:    typeFileBreadth(pkg, name),
			})
		}
	}
	return findings
}

func isOneShotNamedCandidate(ts *ast.TypeSpec, pkg *packageData, enumTypes map[string]bool) bool {
	name := ts.Name.Name
	if ast.IsExported(name) || ts.Assign.IsValid() || pkg.methodReceivers[name] > 0 || enumTypes[name] {
		return false
	}
	if _, isStruct := ts.Type.(*ast.StructType); isStruct {
		return false
	}
	if _, isIface := ts.Type.(*ast.InterfaceType); isIface {
		return false
	}
	return pkg.fieldTypeRefs[name] == 0 && pkg.varTypeRefs[name] == 0
}

func collectConstTypedNames(pkg *packageData) map[string]bool {
	out := make(map[string]bool)
	for _, pf := range pkg.prodFiles {
		if ast.IsGenerated(pf.file) {
			continue
		}
		recordConstTypedInFile(pf.file, out)
	}
	return out
}

func recordConstTypedInFile(file *ast.File, out map[string]bool) {
	for _, decl := range file.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok || gd.Tok != token.CONST {
			continue
		}
		for _, spec := range gd.Specs {
			vs, ok := spec.(*ast.ValueSpec)
			if ok && vs.Type != nil {
				if id, ok := vs.Type.(*ast.Ident); ok {
					out[id.Name] = true
				}
			}
		}
	}
}

func countFuncsReferencingIdent(pkg *packageData, name string) int {
	count := 0
	for _, item := range prodFuncDecls(pkg) {
		if nodeMentionsIdent(item.fn, name) {
			count++
		}
	}
	return count
}

func typeFileBreadth(pkg *packageData, names ...string) int {
	files := 0
	for _, pf := range pkg.prodFiles {
		if ast.IsGenerated(pf.file) {
			continue
		}
		for _, name := range names {
			if name != "" && nodeMentionsIdent(pf.file, name) {
				files++
				break
			}
		}
	}
	return max(1, files)
}

func nodeMentionsIdent(root ast.Node, name string) bool {
	hit := false
	ast.Inspect(root, func(n ast.Node) bool {
		if id, ok := n.(*ast.Ident); ok && id.Name == name {
			hit = true
			return false
		}
		return true
	})
	return hit
}

func findInterfaceLifetimeFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	methodsByType := collectTypeMethodSets(pkg)
	var findings []RuleFinding
	for _, item := range prodTypeDecls(pkg) {
		iface, ok := item.spec.Type.(*ast.InterfaceType)
		if !ok || iface.Methods == nil || len(iface.Methods.List) == 0 {
			continue
		}
		findings = append(findings, item.evalInterfaceLifetime(fset, iface, methodsByType)...)
	}
	return findings
}

func (item prodTypeDecl) evalInterfaceLifetime(
	fset *token.FileSet,
	iface *ast.InterfaceType,
	methodsByType map[string]map[string]bool,
) []RuleFinding {
	req := interfaceMethodNames(iface)
	if len(req) == 0 {
		return nil
	}
	name := item.spec.Name.Name
	exported := ast.IsExported(name)
	maxMethods, scope := privateIfaceMaxMethods, "unexported"
	if exported {
		maxMethods, scope = publicIfaceMaxMethods, "exported"
	}
	line := fset.Position(item.spec.Pos()).Line
	var out []RuleFinding
	if len(req) > maxMethods {
		out = append(out, RuleFinding{
			File:     item.rel,
			Line:     line,
			Rule:     "type-lifetime",
			Message:  fmt.Sprintf("%s interface %s has %d methods (target <= %d); prefer smaller composable interfaces", scope, name, len(req), maxMethods),
			Source:   "astcheck:type-lifetime",
			Severity: "advisory",
			Symbol:   name + ":methods",
			Value:    len(req),
		})
	}
	if !exported {
		if impls := countImplementingTypes(req, methodsByType); impls < 2 {
			out = append(out, RuleFinding{
				File:     item.rel,
				Line:     line,
				Rule:     "type-lifetime",
				Message:  fmt.Sprintf("unexported interface %s has %d in-package implementation(s) (prod+tests); verify external impls or use the concrete type directly", name, impls),
				Source:   "astcheck:type-lifetime",
				Severity: "advisory",
				Symbol:   name,
			})
		}
	}
	return out
}

func collectTypeMethodSets(pkg *packageData) map[string]map[string]bool {
	out := make(map[string]map[string]bool)
	allFiles := append([]parsedFile{}, pkg.prodFiles...)
	allFiles = append(allFiles, pkg.testFiles...)
	for _, pf := range allFiles {
		if ast.IsGenerated(pf.file) {
			continue
		}
		recordMethodSetsInFile(pf.file, out)
	}
	return out
}

func recordMethodSetsInFile(file *ast.File, out map[string]map[string]bool) {
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Recv == nil || len(fn.Recv.List) == 0 {
			continue
		}
		if recv := receiverBaseName(fn.Recv.List[0].Type); recv != "" {
			addSetEntry(out, recv, fn.Name.Name)
		}
	}
}

func interfaceMethodNames(iface *ast.InterfaceType) []string {
	var names []string
	for _, field := range iface.Methods.List {
		if len(field.Names) == 0 {
			return nil
		}
		for _, n := range field.Names {
			names = append(names, n.Name)
		}
	}
	return names
}

func receiverBaseName(expr ast.Expr) string {
	switch t := expr.(type) {
	case *ast.StarExpr:
		return receiverBaseName(t.X)
	case *ast.Ident:
		return t.Name
	case *ast.IndexExpr:
		return receiverBaseName(t.X)
	case *ast.IndexListExpr:
		return receiverBaseName(t.X)
	}
	return ""
}

func countImplementingTypes(required []string, methodsByType map[string]map[string]bool) int {
	impls := 0
	for _, methods := range methodsByType {
		if implementsAll(required, methods) {
			impls++
		}
	}
	return impls
}

func implementsAll(required []string, methods map[string]bool) bool {
	for _, req := range required {
		if !methods[req] {
			return false
		}
	}
	return true
}

// --- Rule 4: redundant-receiver-param ---

type methodCallSite struct {
	recvExpr string
	args     []ast.Expr
}

func (s methodCallSite) sameRecvField(paramIdx int) (string, bool) {
	sel, ok := s.args[paramIdx].(*ast.SelectorExpr)
	if !ok || types.ExprString(sel.X) != s.recvExpr {
		return "", false
	}
	return sel.Sel.Name, true
}

func collectMethodCalls(pkg *packageData) map[string][]methodCallSite {
	out := make(map[string][]methodCallSite)
	for _, pf := range pkg.prodFiles {
		if ast.IsGenerated(pf.file) {
			continue
		}
		recordMethodCallsInFile(pf.file, importAliases(pf.file), out)
	}
	return out
}

func recordMethodCallsInFile(file *ast.File, imports map[string]bool, out map[string][]methodCallSite) {
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			recordMethodCallNode(n, imports, out)
			return true
		})
	}
}

func recordMethodCallNode(n ast.Node, imports map[string]bool, out map[string][]methodCallSite) {
	call, ok := n.(*ast.CallExpr)
	if !ok {
		return
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return
	}
	if id, ok := sel.X.(*ast.Ident); ok && imports[id.Name] {
		return
	}
	out[sel.Sel.Name] = append(out[sel.Sel.Name], methodCallSite{
		recvExpr: types.ExprString(sel.X),
		args:     call.Args,
	})
}

func commonRecvFieldArg(sites []methodCallSite, paramIdx, totalParams int) (string, bool) {
	commonField := ""
	matched := 0
	for _, site := range sites {
		if len(site.args) != totalParams {
			continue
		}
		matched++
		field, ok := site.sameRecvField(paramIdx)
		if !ok {
			return "", false
		}
		if commonField == "" {
			commonField = field
		} else if commonField != field {
			return "", false
		}
	}
	return commonField, matched >= 1 && commonField != ""
}

func countFieldListParams(fl *ast.FieldList) int {
	total := 0
	for _, f := range fl.List {
		total += max(len(f.Names), 1)
	}
	return total
}

func findRedundantReceiverParamFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	fieldsByStruct := collectStructFieldTypes(pkg)
	methodCalls := collectMethodCalls(pkg)
	var findings []RuleFinding
	for _, item := range prodFuncDecls(pkg) {
		fn := item.fn
		if fn.Recv == nil || len(fn.Recv.List) == 0 || fn.Type.Params == nil || ast.IsExported(fn.Name.Name) {
			continue
		}
		findings = append(findings, evalRedundantReceiverParams(fset, item, fieldsByStruct, methodCalls[fn.Name.Name])...)
	}
	return findings
}

func evalRedundantReceiverParams(
	fset *token.FileSet,
	item prodFuncDecl,
	fieldsByStruct map[string]map[string]string,
	sites []methodCallSite,
) []RuleFinding {
	fn := item.fn
	recvField := fn.Recv.List[0]
	recvType := receiverBaseName(recvField.Type)
	structFields := fieldsByStruct[recvType]
	if len(structFields) == 0 || len(sites) == 0 {
		return nil
	}
	recvVar := ""
	if len(recvField.Names) > 0 {
		recvVar = recvField.Names[0].Name
	}
	assigned := collectAssignedRecvFields(fn.Body, recvVar)
	totalParams := countFieldListParams(fn.Type.Params)
	var out []RuleFinding
	paramIdx := 0
	for _, field := range fn.Type.Params.List {
		if len(field.Names) == 0 {
			paramIdx++
			continue
		}
		ptype := types.ExprString(field.Type)
		for _, pname := range field.Names {
			fieldName, ok := commonRecvFieldArg(sites, paramIdx, totalParams)
			paramIdx++
			if !ok || assigned[fieldName] {
				continue
			}
			if _, exists := structFields[fieldName]; exists {
				out = append(out, RuleFinding{
					File:     item.rel,
					Line:     fset.Position(fn.Pos()).Line,
					Rule:     "redundant-receiver-param",
					Message:  fmt.Sprintf("method (%s).%s takes param %q (%s) which every call passes as receiver field %s", recvType, fn.Name.Name, pname.Name, ptype, fieldName),
					Source:   "astcheck:redundant-receiver-param",
					Severity: "error",
					Symbol:   recvType + "." + fn.Name.Name + ":" + pname.Name,
					Value:    1,
				})
			}
		}
	}
	return out
}

func collectStructFieldTypes(pkg *packageData) map[string]map[string]string {
	out := make(map[string]map[string]string)
	for _, item := range prodTypeDecls(pkg) {
		st, ok := item.spec.Type.(*ast.StructType)
		if !ok || st.Fields == nil {
			continue
		}
		ftypes := make(map[string]string)
		for _, f := range st.Fields.List {
			tstr := types.ExprString(f.Type)
			for _, name := range f.Names {
				ftypes[name.Name] = tstr
			}
		}
		out[item.spec.Name.Name] = ftypes
	}
	return out
}

func collectAssignedRecvFields(body *ast.BlockStmt, recvVar string) map[string]bool {
	out := make(map[string]bool)
	if recvVar == "" {
		return out
	}
	ast.Inspect(body, func(n ast.Node) bool {
		assign, ok := n.(*ast.AssignStmt)
		if !ok {
			return true
		}
		recordRecvAssignments(assign.Lhs, recvVar, out)
		return true
	})
	return out
}

func recordRecvAssignments(lhs []ast.Expr, recvVar string, out map[string]bool) {
	for _, expr := range lhs {
		sel, ok := expr.(*ast.SelectorExpr)
		if !ok {
			continue
		}
		if id, ok := sel.X.(*ast.Ident); ok && id.Name == recvVar {
			out[sel.Sel.Name] = true
		}
	}
}

// --- Rule 5: single-caller-leaf (commit-hint) ---

func collectUnexportedFuncNames(pkg *packageData) map[string]bool {
	out := make(map[string]bool)
	for _, item := range prodFuncDecls(pkg) {
		if !ast.IsExported(item.fn.Name.Name) {
			out[item.fn.Name.Name] = true
		}
	}
	return out
}

func callsSharedUnexportedCore(fn *ast.FuncDecl, unexported map[string]bool, callers map[string]map[string]bool) bool {
	shared := false
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		if shared {
			return false
		}
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		callee := calleeName(call.Fun)
		if callee != "" && callee != fn.Name.Name && unexported[callee] && len(callers[callee]) >= 2 {
			shared = true
			return false
		}
		return true
	})
	return shared
}

func findSingleCallerLeafFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	callers := buildCallerSets(pkg)
	unexported := collectUnexportedFuncNames(pkg)
	var findings []RuleFinding
	for _, item := range prodFuncDecls(pkg) {
		fn := item.fn
		if ast.IsExported(fn.Name.Name) || fn.Name.Name == "init" || len(callers[fn.Name.Name]) != 1 {
			continue
		}
		startLine := fset.Position(fn.Pos()).Line
		lines := fset.Position(fn.End()).Line - startLine + 1
		if lines > singleCallerLeafMaxLines || calcCyclomatic(fn.Body) > singleCallerLeafMaxCyc {
			continue
		}
		if callsSharedUnexportedCore(fn, unexported, callers) {
			continue
		}
		var soleCaller string
		for c := range callers[fn.Name.Name] {
			soleCaller = c
		}
		findings = append(findings, RuleFinding{
			File:     item.rel,
			Line:     startLine,
			Rule:     "single-caller-leaf",
			Message:  fmt.Sprintf("unexported %s has 1 caller, %d lines, cyc <= %d; consider inlining instead of micro-slicing", fn.Name.Name, lines, singleCallerLeafMaxCyc),
			Source:   "astcheck:single-caller-leaf",
			Severity: "commit-hint",
			Symbol:   fn.Name.Name,
			Caller:   soleCaller,
			Value:    1,
		})
	}
	return findings
}

// --- Rule 6: single-use-global (advisory, cheap literals only) ---

func findSingleUseGlobalFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	var findings []RuleFinding
	for _, pf := range pkg.prodFiles {
		if ast.IsGenerated(pf.file) {
			continue
		}
		findings = append(findings, findSingleUseGlobalsInFile(fset, pf, pkg)...)
	}
	return findings
}

func findSingleUseGlobalsInFile(fset *token.FileSet, pf parsedFile, pkg *packageData) []RuleFinding {
	var out []RuleFinding
	for _, decl := range pf.file.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok || gd.Tok != token.VAR {
			continue
		}
		out = append(out, evalGlobalVarSpecs(fset, pf.rel, gd.Specs, pkg)...)
	}
	return out
}

func evalGlobalVarSpecs(fset *token.FileSet, rel string, specs []ast.Spec, pkg *packageData) []RuleFinding {
	var out []RuleFinding
	for _, spec := range specs {
		vs, ok := spec.(*ast.ValueSpec)
		if !ok {
			continue
		}
		for idx, name := range vs.Names {
			if ast.IsExported(name.Name) || name.Name == "_" || strings.HasPrefix(name.Name, "err") || !isCheapLiteralGlobal(vs, idx) {
				continue
			}
			if countFuncsReferencingIdent(pkg, name.Name) == 1 {
				out = append(out, RuleFinding{
					File:     rel,
					Line:     fset.Position(name.Pos()).Line,
					Rule:     "single-use-global",
					Message:  fmt.Sprintf("unexported package var %s is used in only 1 function; scope it locally", name.Name),
					Source:   "astcheck:single-use-global",
					Severity: "advisory",
				})
			}
		}
	}
	return out
}

func isCheapLiteralGlobal(vs *ast.ValueSpec, idx int) bool {
	if idx >= len(vs.Values) {
		return false
	}
	switch v := vs.Values[idx].(type) {
	case *ast.BasicLit:
		return true
	case *ast.Ident:
		return v.Name == "true" || v.Name == "false"
	}
	return false
}

// --- Rule 7: large-string-literal (3-zone, +25% test limits) ---

type strLimits struct {
	redLines   int
	redChars   int
	amberLines int
	amberChars int
}

var (
	prodStrLimits = strLimits{prodStrRedLines, prodStrRedChars, prodStrAmberLines, prodStrAmberChars}
	testStrLimits = strLimits{testStrRedLines, testStrRedChars, testStrAmberLines, testStrAmberChars}
)

func findLargeStringLiteralFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	var findings []RuleFinding
	for _, pf := range pkg.prodFiles {
		findings = append(findings, scanGoStringLiterals(fset, pf, prodStrLimits)...)
	}
	for _, pf := range pkg.testFiles {
		findings = append(findings, scanGoStringLiterals(fset, pf, testStrLimits)...)
	}
	return findings
}

func unquoteGoString(raw string) string {
	if s, err := strconv.Unquote(raw); err == nil {
		return s
	}
	return raw
}

func evalStringLiteralSize(rel string, line int, owner string, content string, lim strLimits) (RuleFinding, bool) {
	lines := strings.Count(content, "\n") + 1
	chars := len(content)
	if lines > lim.redLines && chars > lim.redChars {
		return RuleFinding{
			File:     rel,
			Line:     line,
			Rule:     "large-string-literal",
			Message:  fmt.Sprintf("string literal is %d lines / %d chars (max %d lines / %d chars); extract to a fixture file with the proper extension (e.g. testdata/<name>.<ext> or //go:embed)", lines, chars, lim.redLines, lim.redChars),
			Source:   "astcheck:large-string-literal",
			Severity: "error",
			Symbol:   owner,
			Value:    chars,
		}, true
	}
	if lines >= lim.amberLines && chars >= lim.amberChars {
		return RuleFinding{
			File:     rel,
			Line:     line,
			Rule:     "large-string-literal",
			Message:  fmt.Sprintf("string literal is %d lines / %d chars (approaching limit %d lines / %d chars); consider extracting to a fixture file", lines, chars, lim.redLines, lim.redChars),
			Source:   "astcheck:large-string-literal",
			Severity: "advisory",
			Symbol:   owner,
			Value:    chars,
		}, true
	}
	return RuleFinding{}, false
}

func scanGoDeclStrings(fset *token.FileSet, rel string, owner string, node ast.Node, lim strLimits) []RuleFinding {
	var out []RuleFinding
	ast.Inspect(node, func(n ast.Node) bool {
		lit, ok := n.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			return true
		}
		line := fset.Position(lit.Pos()).Line
		if f, hit := evalStringLiteralSize(rel, line, owner, unquoteGoString(lit.Value), lim); hit {
			out = append(out, f)
		}
		return true
	})
	return out
}

func scanGoStringLiterals(fset *token.FileSet, pf parsedFile, lim strLimits) []RuleFinding {
	if ast.IsGenerated(pf.file) {
		return nil
	}
	var out []RuleFinding
	for _, decl := range pf.file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			out = append(out, scanGoDeclStrings(fset, pf.rel, d.Name.Name, d, lim)...)
		case *ast.GenDecl:
			for _, spec := range d.Specs {
				if vs, ok := spec.(*ast.ValueSpec); ok && len(vs.Names) > 0 {
					out = append(out, scanGoDeclStrings(fset, pf.rel, vs.Names[0].Name, vs, lim)...)
				}
			}
		}
	}
	return out
}
