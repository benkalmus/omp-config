package main

import (
	"fmt"
	"go/ast"
	"go/token"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

const (
	defaultMinFileCog    = 12
	defaultSplitFileCog  = 60
	splitFileMaxLines    = 450
	layerTestMaxCog      = 10
	matrixMinTokens      = 5
	matrixMinJaccard     = 0.60
	matrixMinOverlap     = 0.65
	matrixMinSharedGrams = 4
)

type fileBudgetInfo struct {
	cog         int
	funcCount   int
	lines       int
	privateOnly bool
}

func (info fileBudgetInfo) isExemptShared(callerCount int) bool {
	return callerCount >= 2 && (info.funcCount >= 2 || info.lines >= 35)
}

func (info fileBudgetInfo) isFragment(minFileCog int) bool {
	return info.cog < minFileCog && !(info.funcCount >= 3 && info.lines >= 60)
}

type testFuncInfo struct {
	name      string
	file      string
	line      int
	callees   []int
	calleeSet map[int]bool
	isMatrix  bool
	tokens    []string
	ngrams    map[string]bool
}

type pkgRuleGraph struct {
	fset        *token.FileSet
	pkg         *packageData
	idx         packageIndex
	adjacency   [][]int
	prodCallers [][]int
	prodPkgName string
	opts        dupOptions
}

type testFileEnv struct {
	imports     map[string]bool
	prodAliases map[string]bool
	dotImported bool
	blackBox    bool
}

func collectFileAndTestRuleFindings(fset *token.FileSet, pkg *packageData, opts dupOptions) []RuleFinding {
	if opts.minFileCog <= 0 {
		opts.minFileCog = defaultMinFileCog
	}
	if opts.splitFileCog <= 0 {
		opts.splitFileCog = defaultSplitFileCog
	}
	g := newPkgRuleGraph(fset, pkg, opts)
	tests := g.indexTestFuncs()
	var findings []RuleFinding
	findings = append(findings, g.findFileBudgetFindings()...)
	findings = append(findings, g.findRedundantLayerTests(tests)...)
	findings = append(findings, g.findDuplicateTestMatrices(tests)...)
	findings = append(findings, g.findUnmergedTargetTests(tests)...)
	findings = append(findings, g.findTestLayerRuleFindings(tests)...)
	sort.Slice(findings, func(i, j int) bool {
		if findings[i].File != findings[j].File {
			return findings[i].File < findings[j].File
		}
		if findings[i].Line != findings[j].Line {
			return findings[i].Line < findings[j].Line
		}
		if findings[i].Rule != findings[j].Rule {
			return findings[i].Rule < findings[j].Rule
		}
		return findings[i].Symbol < findings[j].Symbol
	})
	return findings
}

func newPkgRuleGraph(fset *token.FileSet, pkg *packageData, opts dupOptions) *pkgRuleGraph {
	idx := indexPackageFuncs(pkg.funcs)
	adj := make([][]int, len(pkg.funcs))
	callers := make([][]int, len(pkg.funcs))
	for i, info := range pkg.funcs {
		targets := resolveCalls(info.calls, idx)
		adj[i] = targets
		for _, target := range targets {
			if target == i {
				continue
			}
			callers[target] = appendUnique(callers[target], i)
		}
	}
	prodPkgName := ""
	for _, pf := range pkg.prodFiles {
		if pf.file != nil && pf.file.Name != nil {
			prodPkgName = pf.file.Name.Name
			break
		}
	}
	return &pkgRuleGraph{
		fset:        fset,
		pkg:         pkg,
		idx:         idx,
		adjacency:   adj,
		prodCallers: callers,
		prodPkgName: prodPkgName,
		opts:        opts,
	}
}

// --- Part 2: Multi-sided file budget ---

func isPrivateOnlyGoFile(file *ast.File) bool {
	if file == nil || ast.IsGenerated(file) {
		return false
	}
	for _, decl := range file.Decls {
		if !isPrivateOnlyDecl(decl) {
			return false
		}
	}
	return true
}

func isPrivateOnlyDecl(decl ast.Decl) bool {
	switch d := decl.(type) {
	case *ast.FuncDecl:
		return !ast.IsExported(d.Name.Name)
	case *ast.GenDecl:
		if d.Tok == token.TYPE {
			return false
		}
		if d.Tok == token.VAR || d.Tok == token.CONST {
			return !genDeclHasExportedValue(d)
		}
	}
	return true
}

func genDeclHasExportedValue(gd *ast.GenDecl) bool {
	for _, spec := range gd.Specs {
		vs, ok := spec.(*ast.ValueSpec)
		if !ok {
			continue
		}
		for _, nm := range vs.Names {
			if ast.IsExported(nm.Name) {
				return true
			}
		}
	}
	return false
}

func (g *pkgRuleGraph) buildFileStats() map[string]fileBudgetInfo {
	stats := make(map[string]fileBudgetInfo, len(g.pkg.prodFiles))
	for _, pf := range g.pkg.prodFiles {
		stats[pf.rel] = fileBudgetInfo{
			lines:       pf.lines,
			privateOnly: isPrivateOnlyGoFile(pf.file),
		}
	}
	for _, info := range g.pkg.funcs {
		st := stats[info.metric.File]
		st.cog += info.metric.Cognitive
		st.funcCount++
		stats[info.metric.File] = st
	}
	return stats
}

func (g *pkgRuleGraph) collectExternalCallerFiles() map[string][]string {
	callerSets := make(map[string]map[string]bool)
	for callerIdx, targets := range g.adjacency {
		callerFile := g.pkg.funcs[callerIdx].metric.File
		for _, targetIdx := range targets {
			targetFile := g.pkg.funcs[targetIdx].metric.File
			if targetFile != callerFile {
				addSetEntry(callerSets, targetFile, callerFile)
			}
		}
	}
	g.recordExternalIdentRefCallers(callerSets)
	out := make(map[string][]string, len(callerSets))
	for file, set := range callerSets {
		list := make([]string, 0, len(set))
		for cf := range set {
			list = append(list, cf)
		}
		sort.Strings(list)
		out[file] = list
	}
	return out
}

func (g *pkgRuleGraph) recordExternalIdentRefCallers(callerSets map[string]map[string]bool) {
	topFuncFile := make(map[string]string, len(g.pkg.funcs))
	for _, info := range g.pkg.funcs {
		if !info.method {
			topFuncFile[info.bareName] = info.metric.File
		}
	}
	for _, pf := range g.pkg.prodFiles {
		if ast.IsGenerated(pf.file) {
			continue
		}
		refs := make(map[string]bool)
		recordIdentRefs(pf.file, "", refs)
		for name := range refs {
			if targetFile, ok := topFuncFile[name]; ok && targetFile != pf.rel {
				addSetEntry(callerSets, targetFile, pf.rel)
			}
		}
	}
}

func (g *pkgRuleGraph) evalFileBudgetFinding(
	rel string,
	info fileBudgetInfo,
	callers []string,
	stats map[string]fileBudgetInfo,
) (RuleFinding, bool) {
	if info.isExemptShared(len(callers)) {
		return RuleFinding{}, false
	}
	if info.isFragment(g.opts.minFileCog) {
		return RuleFinding{
			File:     rel,
			Line:     1,
			Rule:     "fragment-file",
			Source:   "astcheck:fragment-file",
			Severity: "error",
			Symbol:   rel,
			Value:    1,
			Message: fmt.Sprintf(
				"private-only file %s has total_cognitive=%d (min %d) and 0 types/exports; inline into caller file(s) %s",
				rel, info.cog, g.opts.minFileCog, strings.Join(callers, ", "),
			),
		}, true
	}
	calm := g.filterCalmCallers(callers, stats)
	if len(calm) == 0 {
		return RuleFinding{}, false
	}
	calmList := strings.Join(calm, ", ")
	return RuleFinding{
		File:     rel,
		Line:     1,
		Rule:     "premature-file-split",
		Source:   "astcheck:premature-file-split",
		Severity: "error",
		Symbol:   rel,
		Value:    1,
		Message: fmt.Sprintf(
			"private-only file %s split prematurely while caller file(s) %s are below split budget (cognitive < %d, lines < %d); keep helpers in %s",
			rel, calmList, g.opts.splitFileCog, splitFileMaxLines, calmList,
		),
	}, true
}

func (g *pkgRuleGraph) findFileBudgetFindings() []RuleFinding {
	stats := g.buildFileStats()
	extCallers := g.collectExternalCallerFiles()
	files := make([]string, 0, len(g.pkg.prodFiles))
	for _, pf := range g.pkg.prodFiles {
		files = append(files, pf.rel)
	}
	sort.Strings(files)

	var out []RuleFinding
	for _, rel := range files {
		info := stats[rel]
		callers := extCallers[rel]
		if !info.privateOnly || info.funcCount == 0 || len(callers) == 0 {
			continue
		}
		if finding, ok := g.evalFileBudgetFinding(rel, info, callers, stats); ok {
			out = append(out, finding)
		}
	}
	return out
}

func (g *pkgRuleGraph) filterCalmCallers(callers []string, stats map[string]fileBudgetInfo) []string {
	var calm []string
	for _, c := range callers {
		st, ok := stats[c]
		if !ok {
			continue
		}
		cog, lines := st.cog, st.lines
		if base, hasBase := g.opts.baseFileStats[c]; hasBase {
			cog = max(cog, base.Cognitive)
			lines = max(lines, base.Lines)
		}
		if cog < g.opts.splitFileCog && lines < splitFileMaxLines {
			calm = append(calm, c)
		}
	}
	return calm
}

// --- Part 3: Redundant test blockers ---

func (e *testFileEnv) recordImport(imp *ast.ImportSpec, prodPkgName string) {
	path, err := strconv.Unquote(imp.Path.Value)
	if err != nil {
		return
	}
	base := importBase(path)
	alias := base
	if imp.Name != nil {
		alias = imp.Name.Name
	}
	if alias == "_" {
		return
	}
	if alias == "." && base == prodPkgName {
		e.dotImported = true
		return
	}
	if base == prodPkgName || alias == prodPkgName {
		e.prodAliases[alias] = true
	}
}

func (g *pkgRuleGraph) buildTestFileEnv(file *ast.File) testFileEnv {
	env := testFileEnv{
		imports:     importAliases(file),
		prodAliases: make(map[string]bool),
		blackBox:    g.prodPkgName != "" && file.Name != nil && file.Name.Name == g.prodPkgName+"_test",
	}
	if !env.blackBox {
		return env
	}
	for _, imp := range file.Imports {
		env.recordImport(imp, g.prodPkgName)
	}
	return env
}

func (e testFileEnv) resolveCall(call *ast.CallExpr, g *pkgRuleGraph) (int, bool) {
	switch fun := call.Fun.(type) {
	case *ast.Ident:
		if e.blackBox && !e.dotImported {
			return 0, false
		}
		target, ok := g.idx.topLevel[fun.Name]
		if !ok || (e.blackBox && !g.pkg.funcs[target].metric.Exported) {
			return 0, false
		}
		return target, true
	case *ast.SelectorExpr:
		return e.resolveSelectorCall(fun, g)
	}
	return 0, false
}

func (e testFileEnv) resolveSelectorCall(sel *ast.SelectorExpr, g *pkgRuleGraph) (int, bool) {
	if id, ok := sel.X.(*ast.Ident); ok {
		if e.blackBox && e.prodAliases[id.Name] {
			target, found := g.idx.topLevel[sel.Sel.Name]
			if found && g.pkg.funcs[target].metric.Exported {
				return target, true
			}
			return 0, false
		}
		if e.imports[id.Name] {
			return 0, false
		}
	}
	target, ok := g.idx.resolve(callRef{kind: callMethod, name: sel.Sel.Name})
	if !ok || (e.blackBox && !g.pkg.funcs[target].metric.Exported) {
		return 0, false
	}
	return target, true
}

func isTestFuncDecl(decl ast.Decl) (*ast.FuncDecl, bool) {
	fd, ok := decl.(*ast.FuncDecl)
	if !ok || fd.Recv != nil || fd.Body == nil {
		return nil, false
	}
	if !strings.HasPrefix(fd.Name.Name, "Test") || fd.Name.Name == "TestMain" {
		return nil, false
	}
	return fd, true
}

func collectPackageTestFunctions(fset *token.FileSet, pkg *packageData) []DeadSymbol {
	var out []DeadSymbol
	for _, pf := range pkg.testFiles {
		if pf.file == nil || ast.IsGenerated(pf.file) {
			continue
		}
		for _, decl := range pf.file.Decls {
			fd, ok := isTestFuncDecl(decl)
			if !ok {
				continue
			}
			out = append(out, DeadSymbol{
				File: pf.rel,
				Line: fset.Position(fd.Pos()).Line,
				Name: fd.Name.Name,
			})
		}
	}
	return out
}

func (g *pkgRuleGraph) indexTestFile(pf parsedFile) []testFuncInfo {
	if pf.file == nil || ast.IsGenerated(pf.file) {
		return nil
	}
	env := g.buildTestFileEnv(pf.file)
	var out []testFuncInfo
	for _, decl := range pf.file.Decls {
		fd, ok := isTestFuncDecl(decl)
		if !ok {
			continue
		}
		out = append(out, g.inspectTestFunc(pf.rel, fd, env))
	}
	return out
}

func (g *pkgRuleGraph) indexTestFuncs() []testFuncInfo {
	var tests []testFuncInfo
	for _, pf := range g.pkg.testFiles {
		tests = append(tests, g.indexTestFile(pf)...)
	}
	sort.Slice(tests, func(i, j int) bool {
		if tests[i].file != tests[j].file {
			return tests[i].file < tests[j].file
		}
		if tests[i].line != tests[j].line {
			return tests[i].line < tests[j].line
		}
		return tests[i].name < tests[j].name
	})
	return tests
}

func (tf *testFuncInfo) recordNode(n ast.Node, g *pkgRuleGraph, env testFileEnv) bool {
	if tk := dupStmtToken(n); tk != "" {
		tf.tokens = append(tf.tokens, tk)
		if tk == "LOOP" {
			tf.isMatrix = true
		}
		return true
	}
	switch x := n.(type) {
	case *ast.BinaryExpr:
		if tag := dupBinTag(x); tag != "" {
			tf.tokens = append(tf.tokens, tag)
		}
	case *ast.CallExpr:
		tf.recordCall(x, g, env)
	}
	return true
}

func (tf *testFuncInfo) recordCall(call *ast.CallExpr, g *pkgRuleGraph, env testFileEnv) {
	if isRunSelector(call.Fun) {
		tf.isMatrix = true
	}
	if target, ok := env.resolveCall(call, g); ok {
		if !tf.calleeSet[target] {
			tf.calleeSet[target] = true
			tf.callees = append(tf.callees, target)
		}
		tf.tokens = append(tf.tokens, "CALL:PROD")
		return
	}
	if c := dupExprCallee(call.Fun); c != "" && !dupStdlibNoise[c] {
		tf.tokens = append(tf.tokens, "CALL:"+dupShortSel(c))
	}
}

func findPrimaryTestLoop(body *ast.BlockStmt) ast.Node {
	for _, stmt := range body.List {
		switch stmt.(type) {
		case *ast.RangeStmt, *ast.ForStmt:
			return stmt
		}
	}
	return body
}

func (g *pkgRuleGraph) inspectTestFunc(rel string, fd *ast.FuncDecl, env testFileEnv) testFuncInfo {
	tf := testFuncInfo{
		name:      fd.Name.Name,
		file:      rel,
		line:      g.fset.Position(fd.Pos()).Line,
		calleeSet: make(map[int]bool),
	}
	ast.Inspect(fd.Body, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok {
			if target, found := env.resolveCall(call, g); found && !tf.calleeSet[target] {
				tf.calleeSet[target] = true
				tf.callees = append(tf.callees, target)
			}
		}
		return true
	})
	ast.Inspect(findPrimaryTestLoop(fd.Body), func(n ast.Node) bool {
		return tf.recordNode(n, g, env)
	})
	tf.ngrams = dupNgrams(tf.tokens, 3)
	return tf
}

func isRunSelector(expr ast.Expr) bool {
	sel, ok := expr.(*ast.SelectorExpr)
	return ok && sel.Sel.Name == "Run"
}

func (g *pkgRuleGraph) singleCallerAncestors(start int) []int {
	visited := map[int]bool{start: true}
	var ancestors []int
	curr := g.prodCallers[start][0]
	for !visited[curr] {
		visited[curr] = true
		ancestors = append(ancestors, curr)
		if g.pkg.funcs[curr].metric.Exported || len(g.prodCallers[curr]) != 1 {
			break
		}
		curr = g.prodCallers[curr][0]
	}
	return ancestors
}

func funcDeclKey(file string, line int) string {
	return file + ":" + strconv.Itoa(line)
}

func (g *pkgRuleGraph) indexProdFuncDecls() map[string]*ast.FuncDecl {
	decls := make(map[string]*ast.FuncDecl, len(g.pkg.funcs))
	for _, pf := range g.pkg.prodFiles {
		if pf.file == nil || ast.IsGenerated(pf.file) {
			continue
		}
		for _, decl := range pf.file.Decls {
			fd, ok := decl.(*ast.FuncDecl)
			if !ok || fd.Body == nil {
				continue
			}
			line := g.fset.Position(fd.Pos()).Line
			decls[funcDeclKey(pf.rel, line)] = fd
		}
	}
	return decls
}

func isConstructorName(bareName string) bool {
	s := strings.TrimLeft(bareName, "_")
	for _, prefix := range []string{"new", "make"} {
		if len(s) > len(prefix) && strings.HasPrefix(s, prefix) {
			next := s[len(prefix)]
			if (next >= 'A' && next <= 'Z') || next == '_' {
				return true
			}
		}
	}
	return false
}

func isStructCompositeLit(cl *ast.CompositeLit) bool {
	if cl.Type == nil {
		return false
	}
	switch cl.Type.(type) {
	case *ast.ArrayType, *ast.MapType:
		return false
	}
	return true
}

func isInstanceConstructNode(n ast.Node) bool {
	switch x := n.(type) {
	case *ast.CompositeLit:
		return isStructCompositeLit(x)
	case *ast.CallExpr:
		id, ok := x.Fun.(*ast.Ident)
		return ok && id.Name == "new"
	case *ast.ReturnStmt:
		for _, res := range x.Results {
			if u, ok := res.(*ast.UnaryExpr); ok && u.Op == token.AND {
				return true
			}
		}
	}
	return false
}

func funcConstructsInstance(fd *ast.FuncDecl) bool {
	if fd == nil || fd.Body == nil || fd.Type.Results == nil || len(fd.Type.Results.List) == 0 {
		return false
	}
	found := false
	ast.Inspect(fd.Body, func(n ast.Node) bool {
		if found {
			return false
		}
		if isInstanceConstructNode(n) {
			found = true
			return false
		}
		return true
	})
	return found
}

func (g *pkgRuleGraph) returnsUnexportedZeroMethodStruct(fd *ast.FuncDecl) bool {
	if fd == nil || fd.Type.Results == nil {
		return false
	}
	for _, f := range fd.Type.Results.List {
		retName := receiverBaseName(f.Type)
		if retName == "" || ast.IsExported(retName) || g.pkg.methodReceivers[retName] != 0 {
			continue
		}
		for _, s := range g.pkg.structs {
			if s.name == retName {
				return true
			}
		}
	}
	return false
}

func (g *pkgRuleGraph) isConstructorHelper(info *funcInfo, decls map[string]*ast.FuncDecl) bool {
	fd := decls[funcDeclKey(info.metric.File, info.metric.Line)]
	if g.returnsUnexportedZeroMethodStruct(fd) {
		return false
	}
	if isConstructorName(info.bareName) {
		return true
	}
	if info.metric.Cognitive != 0 {
		return false
	}
	return funcConstructsInstance(fd)
}

func (g *pkgRuleGraph) testCallsExportedProd(tf testFuncInfo) bool {
	for _, callee := range tf.callees {
		if g.pkg.funcs[callee].metric.Exported {
			return true
		}
	}
	return false
}

func isEarlierTest(a, b testFuncInfo) bool {
	if a.file != b.file {
		return a.file < b.file
	}
	return a.name < b.name
}

func collectAncestorTests(
	t1Idx int,
	ancestors []int,
	testsByCallee map[int][]int,
	tests []testFuncInfo,
) (int, int, []string) {
	bestAi, bestT2 := -1, -1
	idSet := make(map[string]bool)
	for _, ai := range ancestors {
		for _, t2Idx := range testsByCallee[ai] {
			if t2Idx == t1Idx {
				continue
			}
			t2 := tests[t2Idx]
			idSet[t2.file+":"+t2.name] = true
			if bestT2 < 0 || isEarlierTest(t2, tests[bestT2]) {
				bestAi = ai
				bestT2 = t2Idx
			}
		}
	}
	if bestT2 < 0 {
		return -1, -1, nil
	}
	ids := make([]string, 0, len(idSet))
	for id := range idSet {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return bestAi, bestT2, ids
}

func (g *pkgRuleGraph) findRedundantLayerTests(tests []testFuncInfo) []RuleFinding {
	testsByCallee := make(map[int][]int)
	for ti, tf := range tests {
		for _, callee := range tf.callees {
			testsByCallee[callee] = append(testsByCallee[callee], ti)
		}
	}
	decls := g.indexProdFuncDecls()
	seen := make(map[string]bool)
	var out []RuleFinding
	for gi, info := range g.pkg.funcs {
		if info.metric.Exported || info.metric.Cognitive > layerTestMaxCog || len(g.prodCallers[gi]) != 1 {
			continue
		}
		if g.isConstructorHelper(info, decls) || len(testsByCallee[gi]) == 0 {
			continue
		}
		ancestors := g.singleCallerAncestors(gi)
		out = append(out, g.collectLayerTestFindings(gi, ancestors, testsByCallee, tests, seen)...)
	}
	return out
}

func (g *pkgRuleGraph) collectLayerTestFindings(
	gi int,
	ancestors []int,
	testsByCallee map[int][]int,
	tests []testFuncInfo,
	seen map[string]bool,
) []RuleFinding {
	gMetric := g.pkg.funcs[gi].metric
	var out []RuleFinding
	for _, t1Idx := range testsByCallee[gi] {
		t1 := tests[t1Idx]
		if g.testCallsExportedProd(t1) {
			continue
		}
		ai, t2Idx, ancIDs := collectAncestorTests(t1Idx, ancestors, testsByCallee, tests)
		if len(ancIDs) == 0 {
			continue
		}
		t2 := tests[t2Idx]
		sym := fmt.Sprintf("layer-test:%s:%s|%s", t1.file, t1.name, strings.Join(ancIDs, ","))
		if seen[sym] {
			continue
		}
		seen[sym] = true
		aMetric := g.pkg.funcs[ai].metric
		out = append(out, RuleFinding{
			File:     t1.file,
			Line:     t1.line,
			Rule:     "redundant-layer-test",
			Source:   "astcheck:redundant-layer-test",
			Severity: "advisory",
			Symbol:   sym,
			Value:    1,
			Message: fmt.Sprintf(
				"test %s (%s) directly tests single-caller private helper %s (cognitive=%d) already exercised via %s in %s (%s); double-check whether %s is already fully exercised through %s (%s) before keeping a separate private-helper test",
				t1.name, t1.file, gMetric.Name, gMetric.Cognitive, aMetric.Name, t2.name, t2.file, gMetric.Name, aMetric.Name, t2.name,
			),
		})
	}
	return out
}

func (g *pkgRuleGraph) reaches(src, dst int) bool {
	if src == dst {
		return false
	}
	visited := map[int]bool{src: true}
	queue := []int{src}
	for len(queue) > 0 {
		curr := queue[0]
		queue = queue[1:]
		for _, next := range g.adjacency[curr] {
			if next == dst {
				return true
			}
			if !visited[next] {
				visited[next] = true
				queue = append(queue, next)
			}
		}
	}
	return false
}

func (g *pkgRuleGraph) isWrapperReachableEdge(callerIdx, calleeIdx int) bool {
	if !g.reaches(callerIdx, calleeIdx) {
		return false
	}
	caller := g.pkg.funcs[callerIdx].metric
	callee := g.pkg.funcs[calleeIdx].metric
	if !callee.Exported {
		return true
	}
	return caller.Cognitive <= 1 && caller.Cyclomatic <= 2
}

func (g *pkgRuleGraph) findCalleeReaching(callees []int, target, exclude int) (int, bool) {
	for _, c := range callees {
		if c == exclude {
			continue
		}
		if c == target || g.reaches(c, target) {
			return c, true
		}
	}
	return -1, false
}

func (g *pkgRuleGraph) findSharedPrivateCallee(calleesA, calleesB []int, decls map[string]*ast.FuncDecl) (string, string, bool) {
	for h, info := range g.pkg.funcs {
		if info.metric.Exported || info.metric.Cognitive < 2 || g.isConstructorHelper(info, decls) {
			continue
		}
		a, okA := g.findCalleeReaching(calleesA, h, -1)
		if !okA {
			continue
		}
		b, okB := g.findCalleeReaching(calleesB, h, a)
		if !okB {
			a, okA = g.findCalleeReaching(calleesA, h, a)
			b, okB = g.findCalleeReaching(calleesB, h, a)
		}
		if !okA || !okB {
			continue
		}
		return g.pkg.funcs[a].metric.Name + "/" + g.pkg.funcs[b].metric.Name, info.metric.Name, true
	}
	return "", "", false
}

func (g *pkgRuleGraph) findReachableCalleePair(calleesA, calleesB []int, decls map[string]*ast.FuncDecl) (string, string, bool) {
	for _, f := range calleesA {
		for _, target := range calleesB {
			if f == target {
				continue
			}
			if g.isWrapperReachableEdge(f, target) {
				return g.pkg.funcs[f].metric.Name, g.pkg.funcs[target].metric.Name, true
			}
			if g.isWrapperReachableEdge(target, f) {
				return g.pkg.funcs[target].metric.Name, g.pkg.funcs[f].metric.Name, true
			}
		}
	}
	return g.findSharedPrivateCallee(calleesA, calleesB, decls)
}

func (g *pkgRuleGraph) evalMatrixPair(t1, t2 testFuncInfo, decls map[string]*ast.FuncDecl) (RuleFinding, bool) {
	ov, inter := dupOverlap(t1.ngrams, t2.ngrams)
	jc := dupJaccard(t1.ngrams, t2.ngrams)
	if jc < matrixMinJaccard && !(ov >= matrixMinOverlap && inter >= matrixMinSharedGrams) {
		return RuleFinding{}, false
	}
	callerName, calleeName, ok := g.findReachableCalleePair(t1.callees, t2.callees, decls)
	if !ok {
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
		Rule:     "duplicate-test-matrix",
		Source:   "astcheck:duplicate-test-matrix",
		Severity: "advisory",
		Symbol:   "test-matrix:" + a + "|" + b,
		Value:    1,
		Message: fmt.Sprintf(
			"duplicate test matrix: %s (%s) and %s (%s) (jaccard=%.2f, overlap=%.2f); double-check whether %s and %s replay the same table assertions across %s -> %s",
			t1.name, t1.file, t2.name, t2.file, jc, ov, t1.name, t2.name, callerName, calleeName,
		),
	}, true
}

func (g *pkgRuleGraph) findDuplicateTestMatrices(tests []testFuncInfo) []RuleFinding {
	var matrices []testFuncInfo
	for _, tf := range tests {
		if tf.isMatrix && len(tf.tokens) >= matrixMinTokens {
			matrices = append(matrices, tf)
		}
	}
	if len(matrices) < 2 {
		return nil
	}
	decls := g.indexProdFuncDecls()
	var out []RuleFinding
	for i := range matrices {
		for j := i + 1; j < len(matrices); j++ {
			if f, ok := g.evalMatrixPair(matrices[i], matrices[j], decls); ok {
				out = append(out, f)
			}
		}
	}
	return out
}

func isNonUnitTestPath(rel string) bool {
	low := strings.ToLower(filepath.ToSlash(rel))
	for _, seg := range strings.Split(low, "/") {
		if seg == "e2e" || seg == "integration" {
			return true
		}
	}
	base := filepath.Base(low)
	return strings.Contains(base, "_e2e_") || strings.Contains(base, "_integration_")
}

func (g *pkgRuleGraph) findUnmergedTargetTests(tests []testFuncInfo) []RuleFinding {
	groups := make(map[string][]testFuncInfo)
	targets := make(map[string]string)
	var keys []string
	for _, tf := range tests {
		if tf.isMatrix || len(tf.callees) != 1 || isNonUnitTestPath(tf.file) {
			continue
		}
		target := g.pkg.funcs[tf.callees[0]].metric.Name
		key := tf.file + "\x00" + target
		if _, seen := groups[key]; !seen {
			keys = append(keys, key)
			targets[key] = target
		}
		groups[key] = append(groups[key], tf)
	}
	var out []RuleFinding
	for _, key := range keys {
		group := groups[key]
		if len(group) < 3 {
			continue
		}
		first := group[0]
		target := targets[key]
		limit := min(len(group), 4)
		names := make([]string, limit)
		for i := range limit {
			names[i] = group[i].name
		}
		out = append(out, RuleFinding{
			File:     first.file,
			Line:     first.line,
			Rule:     "unmerged-target-tests",
			Source:   "astcheck:unmerged-target-tests",
			Severity: "advisory",
			Symbol:   first.file + ":" + target,
			Value:    len(group),
			Message: fmt.Sprintf(
				"%d standalone unit tests in %s (%s) exercise %s without a table; double-check whether they belong in one table-driven test",
				len(group), filepath.Base(first.file), strings.Join(names, ", "), target,
			),
		})
	}
	return out
}
