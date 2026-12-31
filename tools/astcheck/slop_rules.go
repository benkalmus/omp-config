package main

import (
	"fmt"
	"go/ast"
	"go/token"
	"strings"
)

type ignoredReturnCandidate struct {
	file           string
	line           int
	name           string
	displayName    string
	isMethod       bool
	usedAsValue    bool
	totalCalls     int
	discardedCalls int
}

type ignoredReturnScan struct {
	candidates    map[string]*ignoredReturnCandidate
	discarded     map[*ast.CallExpr]bool
	callFunIdents map[*ast.Ident]bool
	callFunSels   map[*ast.SelectorExpr]bool
	skipIdents    map[*ast.Ident]bool
}

func allPkgFiles(pkg *packageData) []parsedFile {
	out := make([]parsedFile, 0, len(pkg.prodFiles)+len(pkg.testFiles))
	out = append(out, pkg.prodFiles...)
	out = append(out, pkg.testFiles...)
	return out
}

func unwrapParen(expr ast.Expr) ast.Expr {
	for {
		p, ok := expr.(*ast.ParenExpr)
		if !ok {
			return expr
		}
		expr = p.X
	}
}

func isErrorIdent(expr ast.Expr) bool {
	id, ok := unwrapParen(expr).(*ast.Ident)
	return ok && id.Name == "error"
}

func isBlankIdent(expr ast.Expr) bool {
	id, ok := unwrapParen(expr).(*ast.Ident)
	return ok && id.Name == "_"
}

func isNilIdent(expr ast.Expr) bool {
	id, ok := unwrapParen(expr).(*ast.Ident)
	return ok && id.Name == "nil"
}

func collectStructTypes(pkg *packageData) map[string]bool {
	out := make(map[string]bool)
	for _, pf := range allPkgFiles(pkg) {
		for _, decl := range pf.file.Decls {
			recordStructTypesInDecl(decl, out)
		}
	}
	return out
}

func recordStructTypesInDecl(decl ast.Decl, out map[string]bool) {
	gd, ok := decl.(*ast.GenDecl)
	if !ok || gd.Tok != token.TYPE {
		return
	}
	for _, spec := range gd.Specs {
		ts, ok := spec.(*ast.TypeSpec)
		if !ok {
			continue
		}
		if _, isStruct := ts.Type.(*ast.StructType); isStruct {
			out[ts.Name.Name] = true
		}
	}
}

func collectAllInterfaceMethods(pkg *packageData) map[string]bool {
	out := make(map[string]bool)
	for _, pf := range allPkgFiles(pkg) {
		ast.Inspect(pf.file, func(n ast.Node) bool {
			iface, ok := n.(*ast.InterfaceType)
			if !ok || iface.Methods == nil {
				return true
			}
			for _, field := range iface.Methods.List {
				for _, name := range field.Names {
					out[name.Name] = true
				}
			}
			return true
		})
	}
	return out
}

func collectSelectorValues(pkg *packageData) map[string]bool {
	out := make(map[string]bool)
	for _, pf := range allPkgFiles(pkg) {
		callSels := collectCallFunSelectors(pf.file)
		ast.Inspect(pf.file, func(n ast.Node) bool {
			if sel, ok := n.(*ast.SelectorExpr); ok && !callSels[sel] {
				out[sel.Sel.Name] = true
			}
			return true
		})
	}
	return out
}

func collectCallFunSelectors(file *ast.File) map[*ast.SelectorExpr]bool {
	out := make(map[*ast.SelectorExpr]bool)
	ast.Inspect(file, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if sel, ok := unwrapParen(call.Fun).(*ast.SelectorExpr); ok {
			out[sel] = true
		}
		return true
	})
	return out
}

// --- Rule: unused-receiver ---

func findUnusedReceiverFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	structTypes := collectStructTypes(pkg)
	if len(structTypes) == 0 {
		return nil
	}
	ifaceMethods := collectAllInterfaceMethods(pkg)
	selectorVals := collectSelectorValues(pkg)
	var findings []RuleFinding
	for _, item := range prodFuncDecls(pkg) {
		if hit, ok := item.evalUnusedReceiver(fset, structTypes, ifaceMethods, selectorVals); ok {
			findings = append(findings, hit)
		}
	}
	return findings
}

func (item prodFuncDecl) evalUnusedReceiver(
	fset *token.FileSet,
	structTypes map[string]bool,
	ifaceMethods map[string]bool,
	selectorVals map[string]bool,
) (RuleFinding, bool) {
	fn := item.fn
	recvName, recvType, ok := namedStructReceiver(fn, structTypes)
	if !ok || ast.IsExported(fn.Name.Name) || len(fn.Body.List) < 2 {
		return RuleFinding{}, false
	}
	if ifaceMethods[fn.Name.Name] || selectorVals[fn.Name.Name] {
		return RuleFinding{}, false
	}
	if nodeMentionsIdent(fn.Body, recvName) {
		return RuleFinding{}, false
	}
	sym := fmt.Sprintf("%s.%s", recvType, fn.Name.Name)
	return RuleFinding{
		File:     item.rel,
		Line:     fset.Position(fn.Pos()).Line,
		Rule:     "unused-receiver",
		Message:  fmt.Sprintf("method %s never uses receiver %s; make it a plain function", sym, recvName),
		Source:   "astcheck:unused-receiver",
		Severity: "error",
		Symbol:   sym,
		Value:    1,
	}, true
}

func namedStructReceiver(fn *ast.FuncDecl, structTypes map[string]bool) (string, string, bool) {
	if fn.Recv == nil || len(fn.Recv.List) == 0 {
		return "", "", false
	}
	field := fn.Recv.List[0]
	if len(field.Names) == 0 {
		return "", "", false
	}
	recvName := field.Names[0].Name
	if recvName == "" || recvName == "_" {
		return "", "", false
	}
	recvType := receiverBaseName(field.Type)
	if !structTypes[recvType] {
		return "", "", false
	}
	return recvName, recvType, true
}

// --- Rule: error-as-predicate ---

func findErrorAsPredicateFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	plainErr, methodErr := indexErrorConstructingHelpers(pkg)
	if len(plainErr) == 0 && len(methodErr) == 0 {
		return nil
	}
	var findings []RuleFinding
	for _, pf := range pkg.prodFiles {
		if ast.IsGenerated(pf.file) {
			continue
		}
		findings = append(findings, scanErrorAsPredicateFile(fset, pf, plainErr, methodErr)...)
	}
	return findings
}

func indexErrorConstructingHelpers(pkg *packageData) (map[string]bool, map[string]bool) {
	plainErr := make(map[string]bool)
	methodErr := make(map[string]bool)
	methodNonErr := make(map[string]bool)
	for _, item := range prodFuncDecls(pkg) {
		fn := item.fn
		if ast.IsExported(fn.Name.Name) {
			continue
		}
		qualifies := isOnlyErrorReturn(fn.Type.Results) && bodyConstructsError(fn.Body)
		if fn.Recv == nil {
			if qualifies {
				plainErr[fn.Name.Name] = true
			}
			continue
		}
		if qualifies {
			methodErr[fn.Name.Name] = true
		} else {
			methodNonErr[fn.Name.Name] = true
		}
	}
	for name := range methodNonErr {
		delete(methodErr, name)
	}
	return plainErr, methodErr
}

func isOnlyErrorReturn(results *ast.FieldList) bool {
	if results == nil || len(results.List) != 1 || len(results.List[0].Names) > 1 {
		return false
	}
	return isErrorIdent(results.List[0].Type)
}

func bodyConstructsError(body *ast.BlockStmt) bool {
	found := false
	ast.Inspect(body, func(n ast.Node) bool {
		if found {
			return false
		}
		switch node := n.(type) {
		case *ast.CallExpr:
			if isErrorConstructorCall(node) {
				found = true
				return false
			}
		case *ast.CompositeLit:
			if isErrorCompositeLit(node) {
				found = true
				return false
			}
		}
		return true
	})
	return found
}

func isErrorConstructorCall(call *ast.CallExpr) bool {
	switch fun := unwrapParen(call.Fun).(type) {
	case *ast.Ident:
		return hasNewErrorName(fun.Name)
	case *ast.SelectorExpr:
		if pkg, ok := unwrapParen(fun.X).(*ast.Ident); ok {
			if (pkg.Name == "errors" && fun.Sel.Name == "New") || (pkg.Name == "fmt" && fun.Sel.Name == "Errorf") {
				return true
			}
		}
		return hasNewErrorName(fun.Sel.Name)
	}
	return false
}

func hasNewErrorName(name string) bool {
	return (strings.HasPrefix(name, "New") || strings.HasPrefix(name, "new")) && strings.HasSuffix(name, "Error")
}

func isErrorCompositeLit(lit *ast.CompositeLit) bool {
	if lit.Type == nil {
		return false
	}
	name := compositeTypeName(lit.Type)
	return strings.HasSuffix(name, "Error")
}

func compositeTypeName(expr ast.Expr) string {
	switch t := unwrapParen(expr).(type) {
	case *ast.Ident:
		return t.Name
	case *ast.SelectorExpr:
		return t.Sel.Name
	case *ast.IndexExpr:
		return compositeTypeName(t.X)
	case *ast.IndexListExpr:
		return compositeTypeName(t.X)
	}
	return ""
}

func scanErrorAsPredicateFile(
	fset *token.FileSet,
	pf parsedFile,
	plainErr map[string]bool,
	methodErr map[string]bool,
) []RuleFinding {
	imports := importAliases(pf.file)
	var findings []RuleFinding
	ast.Inspect(pf.file, func(n ast.Node) bool {
		bin, ok := n.(*ast.BinaryExpr)
		if !ok || (bin.Op != token.EQL && bin.Op != token.NEQ) {
			return true
		}
		call := callComparedToNil(bin)
		if call == nil {
			return true
		}
		name, matched := matchErrorHelperCall(call, plainErr, methodErr, imports)
		if !matched {
			return true
		}
		findings = append(findings, RuleFinding{
			File:     pf.rel,
			Line:     fset.Position(bin.Pos()).Line,
			Rule:     "error-as-predicate",
			Message:  fmt.Sprintf("call to error-returning helper %s used as boolean predicate (==/!= nil), discarding constructed error; return/propagate the error or use a bool predicate", name),
			Source:   "astcheck:error-as-predicate",
			Severity: "error",
			Symbol:   name,
			Value:    1,
		})
		return true
	})
	return findings
}

func callComparedToNil(bin *ast.BinaryExpr) *ast.CallExpr {
	other := bin.X
	if isNilIdent(bin.X) {
		other = bin.Y
	} else if !isNilIdent(bin.Y) {
		return nil
	}
	call, ok := unwrapParen(other).(*ast.CallExpr)
	if !ok {
		return nil
	}
	return call
}

func matchErrorHelperCall(
	call *ast.CallExpr,
	plainErr map[string]bool,
	methodErr map[string]bool,
	imports map[string]bool,
) (string, bool) {
	switch fun := unwrapParen(call.Fun).(type) {
	case *ast.Ident:
		return fun.Name, plainErr[fun.Name]
	case *ast.SelectorExpr:
		if pkg, ok := unwrapParen(fun.X).(*ast.Ident); ok && imports[pkg.Name] {
			return "", false
		}
		return fun.Sel.Name, methodErr[fun.Sel.Name]
	}
	return "", false
}

// --- Rule: ignored-return ---

func findIgnoredReturnFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	candidates := indexIgnoredReturnCandidates(fset, pkg)
	if len(candidates) == 0 {
		return nil
	}
	for _, pf := range allPkgFiles(pkg) {
		scan := newIgnoredReturnScan(candidates, pf.file)
		ast.Inspect(pf.file, scan.visitNode)
	}
	var findings []RuleFinding
	for _, cand := range candidates {
		if cand.usedAsValue || cand.totalCalls == 0 || cand.discardedCalls != cand.totalCalls {
			continue
		}
		findings = append(findings, RuleFinding{
			File:     cand.file,
			Line:     cand.line,
			Rule:     "ignored-return",
			Message:  fmt.Sprintf("return value of %s is discarded at all %d call site(s); remove the unused return value", cand.displayName, cand.totalCalls),
			Source:   "astcheck:ignored-return",
			Severity: "error",
			Symbol:   cand.displayName,
			Value:    cand.totalCalls,
		})
	}
	return findings
}

func indexIgnoredReturnCandidates(fset *token.FileSet, pkg *packageData) map[string]*ignoredReturnCandidate {
	declCounts := countFuncDeclsByName(pkg)
	ifaceMethods := collectAllInterfaceMethods(pkg)
	out := make(map[string]*ignoredReturnCandidate)
	for _, item := range prodFuncDecls(pkg) {
		fn := item.fn
		name := fn.Name.Name
		if ast.IsExported(name) || declCounts[name] != 1 {
			continue
		}
		if fn.Recv != nil && ifaceMethods[name] {
			continue
		}
		if !returnsDiscardableFirstResult(fn.Type.Results) {
			continue
		}
		out[name] = &ignoredReturnCandidate{
			file:        item.rel,
			line:        fset.Position(fn.Pos()).Line,
			name:        name,
			displayName: formatFuncDisplayName(fn),
			isMethod:    fn.Recv != nil,
		}
	}
	return out
}

func countFuncDeclsByName(pkg *packageData) map[string]int {
	counts := make(map[string]int)
	for _, pf := range allPkgFiles(pkg) {
		for _, decl := range pf.file.Decls {
			if fn, ok := decl.(*ast.FuncDecl); ok {
				counts[fn.Name.Name]++
			}
		}
	}
	return counts
}

func returnsDiscardableFirstResult(results *ast.FieldList) bool {
	if results == nil || len(results.List) == 0 {
		return false
	}
	types := flattenResultTypes(results)
	if len(types) == 1 {
		return !isErrorIdent(types[0])
	}
	if len(types) == 2 {
		return !isErrorIdent(types[0]) && isErrorIdent(types[1])
	}
	return false
}

func flattenResultTypes(results *ast.FieldList) []ast.Expr {
	var out []ast.Expr
	for _, field := range results.List {
		n := len(field.Names)
		if n == 0 {
			n = 1
		}
		for range n {
			out = append(out, field.Type)
		}
	}
	return out
}

func formatFuncDisplayName(fn *ast.FuncDecl) string {
	if fn.Recv == nil || len(fn.Recv.List) == 0 {
		return fn.Name.Name
	}
	recv := receiverBaseName(fn.Recv.List[0].Type)
	if recv == "" {
		return fn.Name.Name
	}
	return recv + "." + fn.Name.Name
}

func newIgnoredReturnScan(candidates map[string]*ignoredReturnCandidate, file *ast.File) *ignoredReturnScan {
	scan := &ignoredReturnScan{
		candidates:    candidates,
		discarded:     make(map[*ast.CallExpr]bool),
		callFunIdents: make(map[*ast.Ident]bool),
		callFunSels:   make(map[*ast.SelectorExpr]bool),
		skipIdents:    make(map[*ast.Ident]bool),
	}
	ast.Inspect(file, scan.indexNode)
	return scan
}

func (s *ignoredReturnScan) indexNode(n ast.Node) bool {
	switch node := n.(type) {
	case *ast.ExprStmt:
		if call, ok := unwrapParen(node.X).(*ast.CallExpr); ok {
			s.discarded[call] = true
		}
	case *ast.AssignStmt:
		s.indexAssign(node)
	case *ast.CallExpr:
		s.indexCallFun(node)
	case *ast.FuncDecl:
		s.skipIdents[node.Name] = true
	case *ast.SelectorExpr:
		s.skipIdents[node.Sel] = true
	case *ast.KeyValueExpr:
		if id, ok := node.Key.(*ast.Ident); ok {
			s.skipIdents[id] = true
		}
	case *ast.TypeSpec:
		s.skipIdents[node.Name] = true
	}
	return true
}

func (s *ignoredReturnScan) indexAssign(stmt *ast.AssignStmt) {
	if len(stmt.Rhs) != 1 || len(stmt.Lhs) == 0 || !isBlankIdent(stmt.Lhs[0]) {
		return
	}
	if call, ok := unwrapParen(stmt.Rhs[0]).(*ast.CallExpr); ok {
		s.discarded[call] = true
	}
}

func (s *ignoredReturnScan) indexCallFun(call *ast.CallExpr) {
	switch fun := unwrapParen(call.Fun).(type) {
	case *ast.Ident:
		s.callFunIdents[fun] = true
	case *ast.SelectorExpr:
		s.callFunSels[fun] = true
	}
}

func (s *ignoredReturnScan) visitNode(n ast.Node) bool {
	switch node := n.(type) {
	case *ast.CallExpr:
		s.recordCall(node)
	case *ast.SelectorExpr:
		s.markSelectorValue(node)
	case *ast.Ident:
		s.markIdentValue(node)
	}
	return true
}

func (s *ignoredReturnScan) markSelectorValue(sel *ast.SelectorExpr) {
	if s.callFunSels[sel] {
		return
	}
	if cand, ok := s.candidates[sel.Sel.Name]; ok && cand.isMethod {
		cand.usedAsValue = true
	}
}

func (s *ignoredReturnScan) markIdentValue(id *ast.Ident) {
	if s.callFunIdents[id] || s.skipIdents[id] {
		return
	}
	if cand, ok := s.candidates[id.Name]; ok && !cand.isMethod {
		cand.usedAsValue = true
	}
}

func (s *ignoredReturnScan) recordCall(call *ast.CallExpr) {
	switch fun := unwrapParen(call.Fun).(type) {
	case *ast.Ident:
		cand, ok := s.candidates[fun.Name]
		if !ok || cand.isMethod {
			return
		}
		cand.totalCalls++
		if s.discarded[call] {
			cand.discardedCalls++
		}
	case *ast.SelectorExpr:
		cand, ok := s.candidates[fun.Sel.Name]
		if !ok || !cand.isMethod {
			return
		}
		cand.totalCalls++
		if s.discarded[call] {
			cand.discardedCalls++
		}
	}
}
