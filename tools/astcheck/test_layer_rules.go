package main

import (
	"fmt"
	"go/ast"
	"go/token"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const (
	standaloneTestMinTokens  = 10
	standaloneTestMinJaccard = 0.72
	tautologicalMinMocks     = 3
	e2eErrorMatrixMinRows    = 4
)

var (
	unixHomePathRe    = regexp.MustCompile("(?:^|[\\s=:\"'`])(/(?:Users|home)/([A-Za-z0-9._-]+)/[^\\s\"'`<>|*?$}{]+)")
	winHomePathRe     = regexp.MustCompile("(?i)(?:^|[\\s=:\"'`])([A-Za-z]:[/\\\\]Users[/\\\\][A-Za-z0-9._-]+[/\\\\][^\\s\"'`<>|*?$}{]+)")
	privateTempPathRe = regexp.MustCompile("(?:^|[\\s=:\"'`])(/private/(?:var/folders|tmp)/[^\\s\"'`<>|*?$}{]+)")
	tildeHomePathRe   = regexp.MustCompile("(?:^|[\\s=:\"'`])(~/([A-Za-z0-9._][^\\s\"'`<>|*?${}]*))")
	unixHomeSkip      = map[string]bool{"linuxbrew": true}
	tildeHomeSkip     = map[string]bool{"...": true}

	tableLabelFields = map[string]bool{
		"name":        true,
		"desc":        true,
		"description": true,
		"id":          true,
		"label":       true,
		"title":       true,
	}

	e2eErrorStatusInts = map[string]bool{
		"400": true,
		"401": true,
		"403": true,
		"404": true,
		"409": true,
		"422": true,
	}

	e2eErrorStatusNames = map[string]bool{
		"StatusBadRequest":          true,
		"StatusUnauthorized":        true,
		"StatusForbidden":           true,
		"StatusNotFound":            true,
		"StatusConflict":            true,
		"StatusUnprocessableEntity": true,
		"InvalidArgument":           true,
	}

	e2eErrorMsgKeys = map[string]bool{
		"expectedError":  true,
		"wantErrContain": true,
		"wantErrMsg":     true,
		"errContains":    true,
	}
)

func (g *pkgRuleGraph) findTestLayerRuleFindings(tests []testFuncInfo) []RuleFinding {
	out := findDuplicateStandaloneTests(tests)
	zeroCallee := indexZeroCalleeTests(tests)
	for _, pf := range g.pkg.testFiles {
		out = append(out, g.scanTestFileLayerRules(pf, zeroCallee)...)
	}
	return out
}

func indexZeroCalleeTests(tests []testFuncInfo) map[string]testFuncInfo {
	out := make(map[string]testFuncInfo)
	for _, tf := range tests {
		if len(tf.callees) == 0 {
			out[tf.file+":"+tf.name] = tf
		}
	}
	return out
}

func (g *pkgRuleGraph) scanTestFileLayerRules(pf parsedFile, zeroCallee map[string]testFuncInfo) []RuleFinding {
	if pf.file == nil || ast.IsGenerated(pf.file) {
		return nil
	}
	env := g.buildTestFileEnv(pf.file)
	isE2E := isE2ETestFile(pf)
	var out []RuleFinding
	for _, decl := range pf.file.Decls {
		fd, ok := isTestFuncDecl(decl)
		if !ok {
			continue
		}
		tables := collectTestTables(fd.Body)
		out = append(out, g.checkTablesDuplicateRows(pf.rel, fd.Name.Name, tables)...)
		out = append(out, g.checkWeakAssertionsInTest(pf.rel, fd, env)...)
		out = append(out, g.checkBranchingTableTests(pf.rel, fd)...)
		if tf, isZero := zeroCallee[pf.rel+":"+fd.Name.Name]; isZero {
			if f, hit := evalTautologicalMockTest(tf, fd.Body); hit {
				out = append(out, f)
			}
		}
		if isE2E {
			if f, hit := g.evalE2EErrorMatrix(pf.rel, fd, tables); hit {
				out = append(out, f)
			}
		}
	}
	return out
}

// --- Rule 1: duplicate-standalone-test ---

func hasSharedCallee(a, b map[int]bool) bool {
	for id := range a {
		if b[id] {
			return true
		}
	}
	return false
}

func evalStandalonePair(t1, t2 testFuncInfo) (RuleFinding, bool) {
	if !hasSharedCallee(t1.calleeSet, t2.calleeSet) {
		return RuleFinding{}, false
	}
	jc := dupJaccard(t1.ngrams, t2.ngrams)
	if jc < standaloneTestMinJaccard {
		return RuleFinding{}, false
	}
	a := t1.file + ":" + t1.name
	b := t2.file + ":" + t2.name
	if a > b {
		a, b = b, a
	}
	return RuleFinding{
		File:     t1.file,
		Line:     t1.line,
		Rule:     "duplicate-standalone-test",
		Source:   "astcheck:duplicate-standalone-test",
		Severity: "advisory",
		Symbol:   "standalone-test:" + a + "|" + b,
		Value:    1,
		Message: fmt.Sprintf(
			"standalone tests %s (%s) and %s (%s) replay the same setup and assertion skeleton (jaccard=%.2f); double-check whether they should be consolidated into one table-driven test",
			t1.name, t1.file, t2.name, t2.file, jc,
		),
	}, true
}

func findDuplicateStandaloneTests(tests []testFuncInfo) []RuleFinding {
	var standalone []testFuncInfo
	for _, tf := range tests {
		if !tf.isMatrix && len(tf.tokens) >= standaloneTestMinTokens {
			standalone = append(standalone, tf)
		}
	}
	var out []RuleFinding
	for i := range standalone {
		for j := i + 1; j < len(standalone); j++ {
			if f, ok := evalStandalonePair(standalone[i], standalone[j]); ok {
				out = append(out, f)
			}
		}
	}
	return out
}

// --- Shared table extraction helpers ---

func collectIteratedTableVars(body *ast.BlockStmt) map[string]bool {
	vars := make(map[string]bool)
	ast.Inspect(body, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.RangeStmt:
			if id, ok := x.X.(*ast.Ident); ok {
				vars[id.Name] = true
			}
		case *ast.ForStmt:
			recordLenCallIdents(x.Cond, vars)
		}
		return true
	})
	return vars
}

func recordLenCallIdents(node ast.Node, vars map[string]bool) {
	if node == nil {
		return
	}
	ast.Inspect(node, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || len(call.Args) != 1 {
			return true
		}
		fn, ok := call.Fun.(*ast.Ident)
		if !ok || fn.Name != "len" {
			return true
		}
		if arg, ok := call.Args[0].(*ast.Ident); ok {
			vars[arg.Name] = true
		}
		return true
	})
}

func isTableCompositeLit(expr ast.Expr) (*ast.CompositeLit, bool) {
	cl, ok := expr.(*ast.CompositeLit)
	if !ok || len(cl.Elts) < 2 {
		return nil, false
	}
	switch cl.Type.(type) {
	case *ast.ArrayType, *ast.MapType:
		return cl, true
	}
	return nil, false
}

func collectTestTables(body *ast.BlockStmt) []*ast.CompositeLit {
	iterVars := collectIteratedTableVars(body)
	seen := make(map[token.Pos]bool)
	var tables []*ast.CompositeLit
	addTable := func(expr ast.Expr) {
		cl, ok := isTableCompositeLit(expr)
		if ok && !seen[cl.Pos()] {
			seen[cl.Pos()] = true
			tables = append(tables, cl)
		}
	}
	ast.Inspect(body, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.RangeStmt:
			addTable(x.X)
		case *ast.AssignStmt:
			collectAssignedTables(x.Lhs, x.Rhs, iterVars, addTable)
		case *ast.ValueSpec:
			collectValueSpecTables(x, iterVars, addTable)
		}
		return true
	})
	return tables
}

func collectAssignedTables(lhs, rhs []ast.Expr, iterVars map[string]bool, add func(ast.Expr)) {
	for i := 0; i < len(lhs) && i < len(rhs); i++ {
		if id, ok := lhs[i].(*ast.Ident); ok && iterVars[id.Name] {
			add(rhs[i])
		}
	}
}

func collectValueSpecTables(vs *ast.ValueSpec, iterVars map[string]bool, add func(ast.Expr)) {
	for i := 0; i < len(vs.Names) && i < len(vs.Values); i++ {
		if iterVars[vs.Names[i].Name] {
			add(vs.Values[i])
		}
	}
}

func extractTableRows(cl *ast.CompositeLit) []*ast.CompositeLit {
	rows := make([]*ast.CompositeLit, 0, len(cl.Elts))
	_, isMap := cl.Type.(*ast.MapType)
	for _, elt := range cl.Elts {
		if isMap {
			if kv, ok := elt.(*ast.KeyValueExpr); ok {
				if row, ok := kv.Value.(*ast.CompositeLit); ok {
					rows = append(rows, row)
				}
			}
			continue
		}
		if row, ok := elt.(*ast.CompositeLit); ok {
			rows = append(rows, row)
		}
	}
	return rows
}

// --- Rule 2: intra-table-duplicate-row ---

func normConstCompositeLit(cl *ast.CompositeLit) (string, bool) {
	parts := make([]string, 0, len(cl.Elts))
	for _, elt := range cl.Elts {
		if kv, ok := elt.(*ast.KeyValueExpr); ok {
			k, okK := normConstRowExpr(kv.Key)
			if id, isID := kv.Key.(*ast.Ident); isID {
				k, okK = id.Name, true
			}
			v, okV := normConstRowExpr(kv.Value)
			if !okK || !okV {
				return "", false
			}
			parts = append(parts, k+"="+v)
			continue
		}
		v, ok := normConstRowExpr(elt)
		if !ok {
			return "", false
		}
		parts = append(parts, v)
	}
	return "{" + strings.Join(parts, ",") + "}", true
}

func normConstAtom(expr ast.Expr) (string, bool) {
	switch e := expr.(type) {
	case *ast.BasicLit:
		return e.Value, true
	case *ast.Ident:
		if e.Name == "true" || e.Name == "false" || e.Name == "nil" {
			return e.Name, true
		}
	case *ast.SelectorExpr:
		if id, ok := e.X.(*ast.Ident); ok {
			return id.Name + "." + e.Sel.Name, true
		}
	}
	return "", false
}

func normConstRowExpr(expr ast.Expr) (string, bool) {
	if s, ok := normConstAtom(expr); ok {
		return s, true
	}
	switch e := expr.(type) {
	case *ast.UnaryExpr:
		return normConstUnary(e)
	case *ast.BinaryExpr:
		return normConstBinary(e)
	case *ast.ParenExpr:
		return normConstRowExpr(e.X)
	case *ast.CompositeLit:
		return normConstCompositeLit(e)
	}
	return "", false
}

func normConstUnary(e *ast.UnaryExpr) (string, bool) {
	if e.Op != token.SUB && e.Op != token.ADD && e.Op != token.NOT {
		return "", false
	}
	x, ok := normConstRowExpr(e.X)
	if !ok {
		return "", false
	}
	return e.Op.String() + x, true
}

func normConstBinary(e *ast.BinaryExpr) (string, bool) {
	x, okX := normConstRowExpr(e.X)
	y, okY := normConstRowExpr(e.Y)
	if !okX || !okY {
		return "", false
	}
	return "(" + x + e.Op.String() + y + ")", true
}

func normalizeKeyedRow(elts []ast.Expr) (string, bool) {
	pairs := make([]string, 0, len(elts))
	for _, elt := range elts {
		kv, ok := elt.(*ast.KeyValueExpr)
		if !ok {
			return "", false
		}
		keyID, ok := kv.Key.(*ast.Ident)
		if !ok {
			return "", false
		}
		if tableLabelFields[strings.ToLower(keyID.Name)] {
			continue
		}
		val, ok := normConstRowExpr(kv.Value)
		if !ok {
			return "", false
		}
		pairs = append(pairs, keyID.Name+"="+val)
	}
	if len(pairs) < 2 {
		return "", false
	}
	sort.Strings(pairs)
	return strings.Join(pairs, ","), true
}

func normalizePositionalRow(elts []ast.Expr) (string, bool) {
	start := 0
	if len(elts) >= 3 {
		if bl, ok := elts[0].(*ast.BasicLit); ok && bl.Kind == token.STRING {
			start = 1
		}
	}
	rest := elts[start:]
	if len(rest) < 2 {
		return "", false
	}
	vals := make([]string, 0, len(rest))
	for _, elt := range rest {
		val, ok := normConstRowExpr(elt)
		if !ok {
			return "", false
		}
		vals = append(vals, val)
	}
	return strings.Join(vals, ","), true
}

func normalizeTableRow(row *ast.CompositeLit) (string, bool) {
	if len(row.Elts) < 2 {
		return "", false
	}
	if _, isKeyed := row.Elts[0].(*ast.KeyValueExpr); isKeyed {
		return normalizeKeyedRow(row.Elts)
	}
	return normalizePositionalRow(row.Elts)
}

func (g *pkgRuleGraph) checkTableDuplicateRows(rel, testName string, tbl *ast.CompositeLit) []RuleFinding {
	seen := make(map[string]int)
	var out []RuleFinding
	for _, row := range extractTableRows(tbl) {
		sig, ok := normalizeTableRow(row)
		if !ok {
			continue
		}
		lineB := g.fset.Position(row.Pos()).Line
		if lineA, dup := seen[sig]; dup {
			out = append(out, RuleFinding{
				File:     rel,
				Line:     lineB,
				Rule:     "intra-table-duplicate-row",
				Source:   "astcheck:intra-table-duplicate-row",
				Severity: "advisory",
				Symbol:   fmt.Sprintf("table-row:%s:%s:%s", rel, testName, sig),
				Value:    1,
				Message: fmt.Sprintf(
					"table test %s (%s) has duplicate row payload at line %d matching line %d; double-check whether these rows exercise distinct inputs or assertions",
					testName, rel, lineB, lineA,
				),
			})
			continue
		}
		seen[sig] = lineB
	}
	return out
}

func (g *pkgRuleGraph) checkTablesDuplicateRows(rel, testName string, tables []*ast.CompositeLit) []RuleFinding {
	var out []RuleFinding
	for _, tbl := range tables {
		out = append(out, g.checkTableDuplicateRows(rel, testName, tbl)...)
	}
	return out
}

// --- Rule 3: weak-test-assertion ---

func countBlankIdents(exprs []ast.Expr) int {
	count := 0
	for _, e := range exprs {
		if id, ok := e.(*ast.Ident); ok && id.Name == "_" {
			count++
		}
	}
	return count
}

func (g *pkgRuleGraph) checkWeakAssertionsInTest(rel string, fd *ast.FuncDecl, env testFileEnv) []RuleFinding {
	var out []RuleFinding
	ast.Inspect(fd.Body, func(n ast.Node) bool {
		assign, ok := n.(*ast.AssignStmt)
		if !ok || len(assign.Rhs) != 1 || len(assign.Lhs) < 3 {
			return true
		}
		call, ok := assign.Rhs[0].(*ast.CallExpr)
		if !ok {
			return true
		}
		target, ok := env.resolveCall(call, g)
		if !ok {
			return true
		}
		blanks := countBlankIdents(assign.Lhs)
		if blanks < 2 {
			return true
		}
		callee := g.pkg.funcs[target].metric.Name
		out = append(out, RuleFinding{
			File:     rel,
			Line:     g.fset.Position(assign.Pos()).Line,
			Rule:     "weak-test-assertion",
			Source:   "astcheck:weak-test-assertion",
			Severity: "error",
			Symbol:   fd.Name.Name + ":" + callee,
			Value:    1,
			Message: fmt.Sprintf(
				"test %s discards %d return values of %s with blank identifiers; assert observable outputs or use a focused helper",
				fd.Name.Name, blanks, callee,
			),
		})
		return true
	})
	return out
}

// --- Rule 4: tautological-mock-matrix ---

func hasMockKeyword(name string) bool {
	low := strings.ToLower(name)
	return strings.Contains(low, "mock") || strings.Contains(low, "fake") || strings.Contains(low, "stub")
}

func isMockReceiverExpr(expr ast.Expr) bool {
	for expr != nil {
		switch e := expr.(type) {
		case *ast.CallExpr:
			expr = e.Fun
		case *ast.SelectorExpr:
			if e.Sel.Name == "EXPECT" || e.Sel.Name == "On" || hasMockKeyword(e.Sel.Name) {
				return true
			}
			expr = e.X
		case *ast.Ident:
			return hasMockKeyword(e.Name)
		default:
			return false
		}
	}
	return false
}

func isMockExpectationCall(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	switch sel.Sel.Name {
	case "EXPECT":
		return true
	case "On":
		if isMockReceiverExpr(sel.X) {
			return true
		}
		if len(call.Args) >= 1 {
			bl, ok := call.Args[0].(*ast.BasicLit)
			return ok && bl.Kind == token.STRING
		}
	case "Return":
		return isMockReceiverExpr(sel.X)
	}
	return false
}

func countMockExpectationCalls(body *ast.BlockStmt) int {
	count := 0
	ast.Inspect(body, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok && isMockExpectationCall(call) {
			count++
		}
		return true
	})
	return count
}

func evalTautologicalMockTest(tf testFuncInfo, body *ast.BlockStmt) (RuleFinding, bool) {
	mocks := countMockExpectationCalls(body)
	if mocks < tautologicalMinMocks {
		return RuleFinding{}, false
	}
	return RuleFinding{
		File:     tf.file,
		Line:     tf.line,
		Rule:     "tautological-mock-matrix",
		Source:   "astcheck:tautological-mock-matrix",
		Severity: "advisory",
		Symbol:   tf.file + ":" + tf.name,
		Value:    1,
		Message: fmt.Sprintf(
			"test %s (%s) configures %d mock expectations without calling real in-unit production logic; double-check whether this test only echoes mock setup",
			tf.name, tf.file, mocks,
		),
	}, true
}

// --- Rule 5: e2e-error-matrix ---

func hasE2ETagWord(line string) bool {
	for _, tok := range strings.FieldsFunc(line, func(r rune) bool {
		return (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '_'
	}) {
		if tok == "e2e" {
			return true
		}
	}
	return false
}

func hasE2EBuildTag(file *ast.File) bool {
	for _, cg := range file.Comments {
		if cg.Pos() >= file.Package {
			break
		}
		for _, c := range cg.List {
			txt := strings.TrimSpace(c.Text)
			if (strings.HasPrefix(txt, "//go:build") || strings.HasPrefix(txt, "// +build")) && hasE2ETagWord(txt) {
				return true
			}
		}
	}
	return false
}

func isE2ETestFile(pf parsedFile) bool {
	if strings.HasSuffix(filepath.Base(pf.rel), "_e2e_test.go") {
		return true
	}
	slash := filepath.ToSlash(pf.rel)
	if strings.Contains("/"+slash, "/e2e/") {
		return true
	}
	return hasE2EBuildTag(pf.file)
}

func isE2EErrorKV(kv *ast.KeyValueExpr) bool {
	k, ok := kv.Key.(*ast.Ident)
	if !ok {
		return false
	}
	if k.Name == "wantErr" || k.Name == "expectErr" {
		v, ok := kv.Value.(*ast.Ident)
		return ok && v.Name == "true"
	}
	if e2eErrorMsgKeys[k.Name] {
		v, ok := kv.Value.(*ast.BasicLit)
		return ok && v.Kind == token.STRING && unquoteGoString(v.Value) != ""
	}
	return false
}

func isE2EErrorRow(row *ast.CompositeLit) bool {
	hit := false
	ast.Inspect(row, func(n ast.Node) bool {
		if hit {
			return false
		}
		switch x := n.(type) {
		case *ast.BasicLit:
			hit = x.Kind == token.INT && e2eErrorStatusInts[x.Value]
		case *ast.Ident:
			hit = e2eErrorStatusNames[x.Name]
		case *ast.SelectorExpr:
			hit = e2eErrorStatusNames[x.Sel.Name]
		case *ast.KeyValueExpr:
			hit = isE2EErrorKV(x)
		}
		return !hit
	})
	return hit
}

func maxE2EErrorRowsInTables(tables []*ast.CompositeLit) int {
	best := 0
	for _, tbl := range tables {
		count := 0
		for _, row := range extractTableRows(tbl) {
			if isE2EErrorRow(row) {
				count++
			}
		}
		if count > best {
			best = count
		}
	}
	return best
}

func (g *pkgRuleGraph) evalE2EErrorMatrix(rel string, fd *ast.FuncDecl, tables []*ast.CompositeLit) (RuleFinding, bool) {
	errRows := maxE2EErrorRowsInTables(tables)
	if errRows < e2eErrorMatrixMinRows {
		return RuleFinding{}, false
	}
	return RuleFinding{
		File:     rel,
		Line:     g.fset.Position(fd.Pos()).Line,
		Rule:     "e2e-error-matrix",
		Source:   "astcheck:e2e-error-matrix",
		Severity: "advisory",
		Symbol:   rel + ":" + fd.Name.Name,
		Value:    1,
		Message: fmt.Sprintf(
			"E2E test %s (%s) sweeps %d error/4xx cases (max 3 representative E2E failure modes); double-check whether exhaustive validation matrices belong in unit or integration tests",
			fd.Name.Name, rel, errRows,
		),
	}, true
}

// --- Rule 6: no-hardcoded-path ---

func isRegexpCompileCall(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	pkgID, ok := sel.X.(*ast.Ident)
	if !ok || pkgID.Name != "regexp" {
		return false
	}
	return strings.HasPrefix(sel.Sel.Name, "Compile") || strings.HasPrefix(sel.Sel.Name, "MustCompile")
}

func hasPathSubmatch(re *regexp.Regexp, content string, skip map[string]bool) bool {
	for _, m := range re.FindAllStringSubmatch(content, -1) {
		if len(m) >= 3 && !skip[m[2]] {
			return true
		}
	}
	return false
}

func isHardcodedHomePath(content string) bool {
	if content == "" || strings.Contains(content, "://") {
		return false
	}
	if hasPathSubmatch(unixHomePathRe, content, unixHomeSkip) || winHomePathRe.MatchString(content) || privateTempPathRe.MatchString(content) {
		return true
	}
	return hasPathSubmatch(tildeHomePathRe, content, tildeHomeSkip)
}

func scanHardcodedPathsInNode(fset *token.FileSet, rel, owner string, node ast.Node) []RuleFinding {
	var out []RuleFinding
	ast.Inspect(node, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok && isRegexpCompileCall(call) {
			return false
		}
		lit, ok := n.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			return true
		}
		content := unquoteGoString(lit.Value)
		if !isHardcodedHomePath(content) {
			return true
		}
		out = append(out, RuleFinding{
			File:     rel,
			Line:     fset.Position(lit.Pos()).Line,
			Rule:     "no-hardcoded-path",
			Source:   "astcheck:no-hardcoded-path",
			Severity: "error",
			Symbol:   owner,
			Value:    1,
			Message: fmt.Sprintf(
				"hardcoded user/home path %q in %s; use $HOME / os.UserHomeDir / Path.home() / os.homedir(), config/env variables, temp dirs, or relative paths",
				content, owner,
			),
		})
		return true
	})
	return out
}

func scanHardcodedPathsInFile(fset *token.FileSet, pf parsedFile) []RuleFinding {
	if pf.file == nil || ast.IsGenerated(pf.file) {
		return nil
	}
	var out []RuleFinding
	for _, decl := range pf.file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			out = append(out, scanHardcodedPathsInNode(fset, pf.rel, d.Name.Name, d)...)
		case *ast.GenDecl:
			for _, spec := range d.Specs {
				if vs, ok := spec.(*ast.ValueSpec); ok && len(vs.Names) > 0 {
					out = append(out, scanHardcodedPathsInNode(fset, pf.rel, vs.Names[0].Name, vs)...)
				}
			}
		}
	}
	return out
}

var assertionRecvNames = map[string]bool{
	"t":       true,
	"b":       true,
	"assert":  true,
	"require": true,
}

func nodeHasAssertionCall(node ast.Node) bool {
	if node == nil {
		return false
	}
	found := false
	ast.Inspect(node, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		if id, ok := sel.X.(*ast.Ident); ok && assertionRecvNames[id.Name] {
			found = true
			return false
		}
		return true
	})
	return found
}

func isRowBranchingIf(stmt ast.Stmt, rowVar string) (*ast.IfStmt, bool) {
	ifStmt, ok := stmt.(*ast.IfStmt)
	if !ok || ifStmt.Else == nil || rowVar == "" || !nodeMentionsIdent(ifStmt.Cond, rowVar) {
		return nil, false
	}
	if !nodeHasAssertionCall(ifStmt.Body) || !nodeHasAssertionCall(ifStmt.Else) {
		return nil, false
	}
	return ifStmt, true
}

func subtestClosureBody(call *ast.CallExpr) *ast.BlockStmt {
	if !isTestingRunCall(call) {
		return nil
	}
	fn, ok := call.Args[1].(*ast.FuncLit)
	if !ok {
		return nil
	}
	return fn.Body
}

func (g *pkgRuleGraph) branchingFindingsInRun(rel, testName, rowVar string, body *ast.BlockStmt) []RuleFinding {
	var out []RuleFinding
	for _, stmt := range body.List {
		ifStmt, ok := isRowBranchingIf(stmt, rowVar)
		if !ok {
			continue
		}
		out = append(out, RuleFinding{
			File:     rel,
			Line:     g.fset.Position(ifStmt.Pos()).Line,
			Rule:     "branching-table-test",
			Source:   "astcheck:branching-table-test",
			Severity: "advisory",
			Symbol:   testName + ":" + rowVar,
			Value:    1,
			Message: fmt.Sprintf(
				"table test %s branches with if/else on case variable %q between assertions; split distinct lifecycles/outcomes into separate table tests per RULES.md",
				testName, rowVar,
			),
		})
	}
	return out
}

func (g *pkgRuleGraph) checkBranchingTableTests(rel string, fd *ast.FuncDecl) []RuleFinding {
	var out []RuleFinding
	ast.Inspect(fd.Body, func(n ast.Node) bool {
		rs, ok := n.(*ast.RangeStmt)
		if !ok || rs.Body == nil {
			return true
		}
		rowVar := exprIdentName(rs.Value)
		if rowVar == "" {
			return true
		}
		ast.Inspect(rs.Body, func(inner ast.Node) bool {
			call, ok := inner.(*ast.CallExpr)
			if !ok {
				return true
			}
			if body := subtestClosureBody(call); body != nil {
				out = append(out, g.branchingFindingsInRun(rel, fd.Name.Name, rowVar, body)...)
			}
			return true
		})
		return true
	})
	return out
}

func findHardcodedPathFindings(fset *token.FileSet, pkg *packageData) []RuleFinding {
	var findings []RuleFinding
	for _, pf := range pkg.prodFiles {
		findings = append(findings, scanHardcodedPathsInFile(fset, pf)...)
	}
	for _, pf := range pkg.testFiles {
		findings = append(findings, scanHardcodedPathsInFile(fset, pf)...)
	}
	return findings
}
