package main

import (
	"go/ast"
	"go/token"
	"sort"
	"strconv"
	"strings"
)

type DirectiveHit struct {
	File string `json:"file"`
	Line int    `json:"line"`
	Text string `json:"text"`
}

type DeadSymbol struct {
	File string `json:"file"`
	Line int    `json:"line"`
	Name string `json:"name"`
}

func calcMaxDepth(node ast.Node, depth int) int {
	if node == nil {
		return depth
	}
	switch n := node.(type) {
	case *ast.IfStmt:
		return maxDepthIf(n, depth)
	case *ast.ForStmt:
		return calcMaxDepth(n.Body, depth+1)
	case *ast.RangeStmt:
		return calcMaxDepth(n.Body, depth+1)
	case *ast.SwitchStmt:
		return calcMaxDepth(n.Body, depth+1)
	case *ast.TypeSwitchStmt:
		return calcMaxDepth(n.Body, depth+1)
	case *ast.SelectStmt:
		return calcMaxDepth(n.Body, depth+1)
	case *ast.LabeledStmt:
		return calcMaxDepth(n.Stmt, depth)
	default:
		return maxDepthLeaf(node, depth)
	}
}

func maxDepthIf(n *ast.IfStmt, depth int) int {
	best := calcMaxDepth(n.Body, depth+1)
	if n.Else == nil {
		return best
	}
	if _, isElseIf := n.Else.(*ast.IfStmt); isElseIf {
		return max(best, calcMaxDepth(n.Else, depth))
	}
	return max(best, calcMaxDepth(n.Else, depth+1))
}

func maxDepthLeaf(node ast.Node, depth int) int {
	switch n := node.(type) {
	case *ast.BlockStmt:
		return maxDepthStmts(n.List, depth)
	case *ast.CaseClause:
		return maxDepthStmts(n.Body, depth)
	case *ast.CommClause:
		return maxDepthStmts(n.Body, depth)
	case *ast.FuncLit:
		return calcMaxDepth(n.Body, depth+1)
	case *ast.ExprStmt:
		return maxDepthFuncLits(n.X, depth)
	case *ast.ReturnStmt:
		return maxDepthExprs(n.Results, depth)
	case *ast.AssignStmt:
		return maxDepthExprs(n.Rhs, depth)
	case *ast.DeferStmt:
		return maxDepthFuncLits(n.Call, depth)
	case *ast.GoStmt:
		return maxDepthFuncLits(n.Call, depth)
	}
	return depth
}

func maxDepthStmts(stmts []ast.Stmt, depth int) int {
	best := depth
	for _, stmt := range stmts {
		best = max(best, calcMaxDepth(stmt, depth))
	}
	return best
}

func maxDepthExprs(exprs []ast.Expr, depth int) int {
	best := depth
	for _, expr := range exprs {
		best = max(best, maxDepthFuncLits(expr, depth))
	}
	return best
}

func maxDepthFuncLits(expr ast.Expr, depth int) int {
	if expr == nil {
		return depth
	}
	best := depth
	ast.Inspect(expr, func(child ast.Node) bool {
		fl, ok := child.(*ast.FuncLit)
		if !ok {
			return true
		}
		best = max(best, calcMaxDepth(fl.Body, depth+1))
		return false
	})
	return best
}

func findNolints(fset *token.FileSet, rel string, file *ast.File) []DirectiveHit {
	var hits []DirectiveHit
	for _, group := range file.Comments {
		for _, comment := range group.List {
			trimmed := strings.TrimSpace(strings.TrimPrefix(comment.Text, "//"))
			trimmed = strings.TrimSpace(strings.TrimPrefix(trimmed, "/*"))
			if strings.HasPrefix(trimmed, "nolint") {
				hits = append(hits, DirectiveHit{
					File: rel,
					Line: fset.Position(comment.Pos()).Line,
					Text: strings.TrimSpace(comment.Text),
				})
			}
		}
	}
	return hits
}

func findTestSkips(fset *token.FileSet, rel string, file *ast.File) []DirectiveHit {
	var hits []DirectiveHit
	ast.Inspect(file, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || !isSkipMethod(sel.Sel.Name) {
			return true
		}
		hits = append(hits, DirectiveHit{
			File: rel,
			Line: fset.Position(call.Pos()).Line,
			Text: sel.Sel.Name,
		})
		return true
	})
	return hits
}

func isSkipMethod(name string) bool {
	return name == "Skip" || name == "Skipf" || name == "SkipNow"
}

func collectPackageImports(file *ast.File, dst map[string]struct{}) {
	for _, imp := range file.Imports {
		path, err := strconv.Unquote(imp.Path.Value)
		if err != nil || path == "" {
			continue
		}
		dst[path] = struct{}{}
	}
}

func sortedKeys(set map[string]struct{}) []string {
	if len(set) == 0 {
		return nil
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func recordIdentRefs(node ast.Node, excludeName string, dst map[string]bool) {
	if node == nil {
		return
	}
	ast.Inspect(node, func(n ast.Node) bool {
		id, ok := n.(*ast.Ident)
		if ok && id.Name != excludeName {
			dst[id.Name] = true
		}
		return true
	})
}

func findDeadUnexported(pkg *packageData, callers []int) []DeadSymbol {
	var dead []DeadSymbol
	for i, info := range pkg.funcs {
		if info.method || info.metric.Exported {
			continue
		}
		name := info.bareName
		if name == "init" || name == "main" {
			continue
		}
		if callers[i] > 0 || pkg.identRefs[name] {
			continue
		}
		dead = append(dead, DeadSymbol{
			File: info.metric.File,
			Line: info.metric.Line,
			Name: name,
		})
	}
	sort.Slice(dead, func(i, j int) bool {
		if dead[i].File != dead[j].File {
			return dead[i].File < dead[j].File
		}
		if dead[i].Line != dead[j].Line {
			return dead[i].Line < dead[j].Line
		}
		return dead[i].Name < dead[j].Name
	})
	return dead
}

func filterDirectivesByFile(items []DirectiveHit, filter string) []DirectiveHit {
	if filter == "" {
		return items
	}
	out := make([]DirectiveHit, 0, len(items))
	for _, item := range items {
		if matchesFileFilter(item.File, filter) {
			out = append(out, item)
		}
	}
	return out
}

func filterDeadSymbolsByFile(items []DeadSymbol, filter string) []DeadSymbol {
	if filter == "" {
		return items
	}
	out := make([]DeadSymbol, 0, len(items))
	for _, item := range items {
		if matchesFileFilter(item.File, filter) {
			out = append(out, item)
		}
	}
	return out
}
