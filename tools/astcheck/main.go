package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

type FuncMetric struct {
	File        string   `json:"file"`
	Name        string   `json:"name"`
	Line        int      `json:"line"`
	Lines       int      `json:"lines"`
	Cyclomatic  int      `json:"cyclomatic"`
	Cognitive   int      `json:"cognitive"`
	FuncParams  int      `json:"func_params"`
	Closures    int      `json:"closures"`
	PassThrough bool     `json:"pass_through"`
	Calls       []string `json:"-"`
}

type SpacedSubtest struct {
	File string `json:"file"`
	Line int    `json:"line"`
	Name string `json:"name"`
}

type Report struct {
	RootDir           string          `json:"root_dir"`
	ProductionFiles   int             `json:"production_files"`
	TestFiles         int             `json:"test_files"`
	ProductionLines   int             `json:"production_lines"`
	TestLines         int             `json:"test_lines"`
	FuncCount         int             `json:"func_count"`
	MaxCyclomatic     int             `json:"max_cyclomatic"`
	TotalCyclomatic   int             `json:"total_cyclomatic"`
	MaxCognitive      int             `json:"max_cognitive"`
	TotalCognitive    int             `json:"total_cognitive"`
	MaxEntryCallDepth int             `json:"max_entry_call_depth"`
	FuncParamCount    int             `json:"func_param_count"`
	FuncFieldCount    int             `json:"func_field_count"`
	ClosureCount      int             `json:"closure_count"`
	PassThroughCount  int             `json:"pass_through_count"`
	SpacedSubtests    []SpacedSubtest `json:"spaced_subtests,omitempty"`
	Hotspots          []FuncMetric    `json:"hotspots"`
}

type walkState struct {
	root       string
	fset       *token.FileSet
	report     Report
	allFuncs   []FuncMetric
	entryCalls [][]string
}

func main() {
	dir := flag.String("dir", ".", "directory to analyze recursively")
	flag.Parse()

	rep, err := analyzeDir(*dir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "astcheck: %v\n", err)
		os.Exit(1)
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(rep); err != nil {
		fmt.Fprintf(os.Stderr, "astcheck encode: %v\n", err)
		os.Exit(1)
	}
}

func analyzeDir(root string) (Report, error) {
	st := &walkState{
		root:   root,
		fset:   token.NewFileSet(),
		report: Report{RootDir: root},
	}

	if err := filepath.WalkDir(root, st.visitEntry); err != nil {
		return st.report, err
	}

	funcsByName := aggregateFuncs(&st.report, st.allFuncs)
	st.report.MaxEntryCallDepth = computeMaxEntryDepth(st.entryCalls, funcsByName)
	st.report.Hotspots = topHotspots(st.allFuncs, 10)
	return st.report, nil
}

func (st *walkState) visitEntry(path string, d fs.DirEntry, err error) error {
	if err != nil {
		return err
	}
	if d.IsDir() {
		return skipIgnoredDir(d.Name())
	}
	if !strings.HasSuffix(path, ".go") {
		return nil
	}
	return st.parseGoFile(path)
}

func skipIgnoredDir(name string) error {
	if name == ".git" || name == "vendor" || name == "node_modules" {
		return filepath.SkipDir
	}
	return nil
}

func (st *walkState) parseGoFile(path string) error {
	src, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	lineCount := strings.Count(string(src), "\n") + 1
	rel, _ := filepath.Rel(st.root, path)

	file, err := parser.ParseFile(st.fset, path, src, 0)
	if err != nil {
		return fmt.Errorf("parse %s: %w", rel, err)
	}

	if strings.HasSuffix(path, "_test.go") {
		st.report.TestFiles++
		st.report.TestLines += lineCount
		st.report.SpacedSubtests = append(st.report.SpacedSubtests, findSpacedSubtests(st.fset, rel, file)...)
		return nil
	}

	st.report.ProductionFiles++
	st.report.ProductionLines += lineCount
	st.inspectDecls(rel, file.Decls)
	return nil
}

func (st *walkState) inspectDecls(rel string, decls []ast.Decl) {
	for _, decl := range decls {
		switch d := decl.(type) {
		case *ast.GenDecl:
			st.report.FuncFieldCount += countFuncFields(d)
		case *ast.FuncDecl:
			m, calls := inspectFuncDecl(st.fset, rel, d)
			st.allFuncs = append(st.allFuncs, m)
			if len(calls) > 0 {
				st.entryCalls = append(st.entryCalls, calls)
			}
		}
	}
}

func aggregateFuncs(rep *Report, allFuncs []FuncMetric) map[string]*FuncMetric {
	funcsByName := make(map[string]*FuncMetric, len(allFuncs))
	rep.FuncCount = len(allFuncs)
	for i := range allFuncs {
		m := &allFuncs[i]
		funcsByName[m.Name] = m
		rep.TotalCyclomatic += m.Cyclomatic
		rep.TotalCognitive += m.Cognitive
		rep.MaxCyclomatic = max(rep.MaxCyclomatic, m.Cyclomatic)
		rep.MaxCognitive = max(rep.MaxCognitive, m.Cognitive)
		rep.FuncParamCount += m.FuncParams
		rep.ClosureCount += m.Closures
		if m.PassThrough {
			rep.PassThroughCount++
		}
	}
	return funcsByName
}

func computeMaxEntryDepth(entryCalls [][]string, funcsByName map[string]*FuncMetric) int {
	best := 0
	for _, rootCalls := range entryCalls {
		for _, target := range rootCalls {
			if _, exists := funcsByName[target]; !exists {
				continue
			}
			depth := 1 + maxCallDepth(target, funcsByName, map[string]bool{})
			best = max(best, depth)
		}
	}
	return best
}

func topHotspots(allFuncs []FuncMetric, limit int) []FuncMetric {
	sorted := append([]FuncMetric(nil), allFuncs...)
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].Cognitive != sorted[j].Cognitive {
			return sorted[i].Cognitive > sorted[j].Cognitive
		}
		return sorted[i].Cyclomatic > sorted[j].Cyclomatic
	})
	if len(sorted) < limit {
		return sorted
	}
	return sorted[:limit]
}

func findSpacedSubtests(fset *token.FileSet, rel string, file *ast.File) []SpacedSubtest {
	var found []SpacedSubtest
	ast.Inspect(file, func(n ast.Node) bool {
		sub, ok := spacedSubtestFromNode(fset, rel, n)
		if ok {
			found = append(found, sub)
		}
		return true
	})
	return found
}

func spacedSubtestFromNode(fset *token.FileSet, rel string, n ast.Node) (SpacedSubtest, bool) {
	call, ok := n.(*ast.CallExpr)
	if !ok || len(call.Args) < 2 {
		return SpacedSubtest{}, false
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Run" {
		return SpacedSubtest{}, false
	}
	lit, ok := call.Args[0].(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return SpacedSubtest{}, false
	}
	val, err := strconv.Unquote(lit.Value)
	if err != nil || !strings.Contains(val, " ") {
		return SpacedSubtest{}, false
	}
	return SpacedSubtest{
		File: rel,
		Line: fset.Position(call.Pos()).Line,
		Name: val,
	}, true
}

func maxCallDepth(fnName string, funcs map[string]*FuncMetric, seen map[string]bool) int {
	if seen[fnName] {
		return 0
	}
	fn, ok := funcs[fnName]
	if !ok {
		return 0
	}
	seen[fnName] = true
	defer delete(seen, fnName)
	best := 0
	for _, callee := range fn.Calls {
		if _, exists := funcs[callee]; !exists {
			continue
		}
		best = max(best, 1+maxCallDepth(callee, funcs, seen))
	}
	return best
}

func countFuncFields(gd *ast.GenDecl) int {
	if gd.Tok != token.TYPE {
		return 0
	}
	count := 0
	for _, spec := range gd.Specs {
		ts, ok := spec.(*ast.TypeSpec)
		if !ok {
			continue
		}
		st, ok := ts.Type.(*ast.StructType)
		if !ok || st.Fields == nil {
			continue
		}
		count += countStructFuncFields(st.Fields.List)
	}
	return count
}

func countStructFuncFields(fields []*ast.Field) int {
	count := 0
	for _, f := range fields {
		if _, isFunc := f.Type.(*ast.FuncType); isFunc {
			count++
		}
	}
	return count
}

func inspectFuncDecl(fset *token.FileSet, rel string, fd *ast.FuncDecl) (FuncMetric, []string) {
	start := fset.Position(fd.Pos()).Line
	end := fset.Position(fd.End()).Line
	m := FuncMetric{
		File:       rel,
		Name:       funcDeclName(fd),
		Line:       start,
		Lines:      end - start + 1,
		Cyclomatic: 1,
		FuncParams: countFuncParams(fd.Type.Params),
	}
	if fd.Body == nil {
		return m, nil
	}

	m.Cyclomatic = calcCyclomatic(fd.Body)
	m.Cognitive = calcCognitive(fd.Body, 0)
	m.PassThrough = isPassThrough(fd)

	calls, entryCalls, closures := scanFuncBody(fd.Body)
	m.Calls = calls
	m.Closures = closures
	if len(entryCalls) == 0 && fd.Name.IsExported() {
		entryCalls = calls
	}
	return m, entryCalls
}

func funcDeclName(fd *ast.FuncDecl) string {
	name := fd.Name.Name
	if fd.Recv != nil && len(fd.Recv.List) > 0 {
		return recvTypeName(fd.Recv.List[0].Type) + "." + name
	}
	return name
}

func countFuncParams(params *ast.FieldList) int {
	if params == nil {
		return 0
	}
	total := 0
	for _, field := range params.List {
		if _, ok := field.Type.(*ast.FuncType); !ok {
			continue
		}
		total += max(len(field.Names), 1)
	}
	return total
}

func scanFuncBody(body *ast.BlockStmt) ([]string, []string, int) {
	var entryCalls []string
	calleeSet := map[string]bool{}
	closures := 0

	ast.Inspect(body, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.FuncLit:
			closures++
		case *ast.KeyValueExpr:
			if ident, ok := x.Key.(*ast.Ident); ok && (ident.Name == "RunE" || ident.Name == "Run") {
				entryCalls = append(entryCalls, extractCallNames(x.Value)...)
			}
		case *ast.CallExpr:
			if cname := callName(x.Fun); cname != "" {
				calleeSet[cname] = true
			}
		}
		return true
	})

	calls := make([]string, 0, len(calleeSet))
	for c := range calleeSet {
		calls = append(calls, c)
	}
	return calls, entryCalls, closures
}

func extractCallNames(node ast.Node) []string {
	var names []string
	ast.Inspect(node, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if cname := callName(call.Fun); cname != "" {
			names = append(names, cname)
		}
		return true
	})
	return names
}

func callName(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.Ident:
		return e.Name
	case *ast.SelectorExpr:
		return e.Sel.Name
	}
	return ""
}

func recvTypeName(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.StarExpr:
		return recvTypeName(e.X)
	case *ast.Ident:
		return e.Name
	case *ast.IndexExpr:
		return recvTypeName(e.X)
	}
	return ""
}

func isPassThrough(fd *ast.FuncDecl) bool {
	if fd.Body == nil || len(fd.Body.List) != 1 {
		return false
	}
	switch stmt := fd.Body.List[0].(type) {
	case *ast.ReturnStmt:
		if len(stmt.Results) == 1 {
			_, ok := stmt.Results[0].(*ast.CallExpr)
			return ok
		}
	case *ast.ExprStmt:
		_, ok := stmt.X.(*ast.CallExpr)
		return ok
	}
	return false
}

func calcCyclomatic(body *ast.BlockStmt) int {
	c := 1
	ast.Inspect(body, func(n ast.Node) bool {
		if isCyclomaticBranch(n) {
			c++
		}
		return true
	})
	return c
}

func isCyclomaticBranch(n ast.Node) bool {
	switch x := n.(type) {
	case *ast.IfStmt, *ast.ForStmt, *ast.RangeStmt:
		return true
	case *ast.CaseClause:
		return x.List != nil
	case *ast.CommClause:
		return x.Comm != nil
	case *ast.BinaryExpr:
		return x.Op == token.LAND || x.Op == token.LOR
	}
	return false
}

func calcCognitive(node ast.Node, nesting int) int {
	if node == nil {
		return 0
	}
	switch n := node.(type) {
	case *ast.IfStmt:
		return cognitiveIf(n, nesting)
	case *ast.ForStmt:
		return 1 + nesting + countBoolOps(n.Cond) + calcCognitive(n.Body, nesting+1)
	case *ast.RangeStmt:
		return 1 + nesting + calcCognitive(n.Body, nesting+1)
	case *ast.SwitchStmt:
		return 1 + nesting + calcCognitive(n.Body, nesting+1)
	case *ast.TypeSwitchStmt:
		return 1 + nesting + calcCognitive(n.Body, nesting+1)
	case *ast.SelectStmt:
		return 1 + nesting + calcCognitive(n.Body, nesting+1)
	default:
		return calcCognitiveLeaf(node, nesting)
	}
}

func calcCognitiveLeaf(node ast.Node, nesting int) int {
	switch n := node.(type) {
	case *ast.BlockStmt:
		return sumStmtsCognitive(n.List, nesting)
	case *ast.CaseClause:
		return sumStmtsCognitive(n.Body, nesting)
	case *ast.CommClause:
		return sumStmtsCognitive(n.Body, nesting)
	case *ast.FuncLit:
		return calcCognitive(n.Body, nesting+1)
	case *ast.ExprStmt:
		return cognitiveFuncLits(n.X, nesting)
	case *ast.AssignStmt:
		return cognitiveAssignRhs(n.Rhs, nesting)
	}
	return 0
}

func sumStmtsCognitive(stmts []ast.Stmt, nesting int) int {
	score := 0
	for _, stmt := range stmts {
		score += calcCognitive(stmt, nesting)
	}
	return score
}

func cognitiveIf(n *ast.IfStmt, nesting int) int {
	score := 1 + nesting + countBoolOps(n.Cond) + calcCognitive(n.Body, nesting+1)
	if n.Else == nil {
		return score
	}
	if _, isElseIf := n.Else.(*ast.IfStmt); isElseIf {
		return score + calcCognitive(n.Else, nesting)
	}
	return score + 1 + calcCognitive(n.Else, nesting+1)
}

func cognitiveAssignRhs(rhs []ast.Expr, nesting int) int {
	score := 0
	for _, expr := range rhs {
		score += cognitiveFuncLits(expr, nesting)
	}
	return score
}

func cognitiveFuncLits(expr ast.Expr, nesting int) int {
	score := 0
	ast.Inspect(expr, func(child ast.Node) bool {
		if fl, ok := child.(*ast.FuncLit); ok {
			score += calcCognitive(fl.Body, nesting+1)
			return false
		}
		return true
	})
	return score
}

func countBoolOps(expr ast.Expr) int {
	if expr == nil {
		return 0
	}
	c := 0
	ast.Inspect(expr, func(n ast.Node) bool {
		if b, ok := n.(*ast.BinaryExpr); ok && (b.Op == token.LAND || b.Op == token.LOR) {
			c++
		}
		return true
	})
	return c
}
