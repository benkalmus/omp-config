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
	"strings"
)

type FuncMetric struct {
	File        string `json:"file"`
	Name        string `json:"name"`
	Line        int    `json:"line"`
	Lines       int    `json:"lines"`
	Cyclomatic  int    `json:"cyclomatic"`
	Cognitive   int    `json:"cognitive"`
	FuncParams  int    `json:"func_params"`
	Closures    int    `json:"closures"`
	PassThrough bool   `json:"pass_through"`
	Calls       []string `json:"-"`
}

type Report struct {
	RootDir           string       `json:"root_dir"`
	ProductionFiles   int          `json:"production_files"`
	TestFiles         int          `json:"test_files"`
	ProductionLines   int          `json:"production_lines"`
	TestLines         int          `json:"test_lines"`
	FuncCount         int          `json:"func_count"`
	MaxCyclomatic     int          `json:"max_cyclomatic"`
	TotalCyclomatic   int          `json:"total_cyclomatic"`
	MaxCognitive      int          `json:"max_cognitive"`
	TotalCognitive    int          `json:"total_cognitive"`
	MaxRunECallDepth  int          `json:"max_rune_call_depth"`
	FuncParamCount    int          `json:"func_param_count"`
	FuncFieldCount    int          `json:"func_field_count"`
	ClosureCount      int          `json:"closure_count"`
	PassThroughCount  int          `json:"pass_through_count"`
	GenericTypeCount  int          `json:"generic_type_count"`
	InterfaceCount    int          `json:"interface_count"`
	SDKMetaRefs       int          `json:"sdk_meta_refs"`
	InteractiveRefs   int          `json:"interactive_refs"`
	Hotspots          []FuncMetric `json:"hotspots"`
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
	rep := Report{RootDir: root}
	fset := token.NewFileSet()
	funcsByName := map[string]*FuncMetric{}
	var allFuncs []FuncMetric
	var runEEntries [][]string

	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") {
			return nil
		}
		src, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		lineCount := strings.Count(string(src), "\n") + 1
		rel, _ := filepath.Rel(root, path)
		if strings.HasSuffix(path, "_test.go") {
			rep.TestFiles++
			rep.TestLines += lineCount
			return nil
		}
		rep.ProductionFiles++
		rep.ProductionLines += lineCount

		file, parseErr := parser.ParseFile(fset, path, src, 0)
		if parseErr != nil {
			return fmt.Errorf("parse %s: %w", rel, parseErr)
		}

		// Count interactive/SDK references
		srcStr := string(src)
		if strings.Contains(srcStr, "pkg/interactive") {
			rep.InteractiveRefs++
		}
		if strings.Contains(srcStr, "FieldDescription") || strings.Contains(srcStr, "FieldExample") || strings.Contains(srcStr, "WithSuggest") || strings.Contains(srcStr, "WithHelp") || strings.Contains(srcStr, "WithDefault") || strings.Contains(srcStr, "SuggestFunc") || strings.Contains(srcStr, "interactive.Builder") {
			rep.SDKMetaRefs++
		}

		for _, decl := range file.Decls {
			switch d := decl.(type) {
			case *ast.GenDecl:
				inspectGenDecl(d, &rep)
			case *ast.FuncDecl:
				m, runECalls := inspectFuncDecl(fset, rel, d)
				allFuncs = append(allFuncs, m)
				funcsByName[m.Name] = &allFuncs[len(allFuncs)-1]
				if len(runECalls) > 0 {
					runEEntries = append(runEEntries, runECalls)
				}
			}
		}
		return nil
	})
	if err != nil {
		return rep, err
	}

	rep.FuncCount = len(allFuncs)
	for _, f := range allFuncs {
		rep.TotalCyclomatic += f.Cyclomatic
		if f.Cyclomatic > rep.MaxCyclomatic {
			rep.MaxCyclomatic = f.Cyclomatic
		}
		rep.TotalCognitive += f.Cognitive
		if f.Cognitive > rep.MaxCognitive {
			rep.MaxCognitive = f.Cognitive
		}
		rep.FuncParamCount += f.FuncParams
		rep.ClosureCount += f.Closures
		if f.PassThrough {
			rep.PassThroughCount++
		}
	}

	// Compute max call depth from Cobra RunE bodies across local functions
	for _, calls := range runEEntries {
		for _, callee := range calls {
			d := 1 + measureDepth(callee, funcsByName, map[string]bool{})
			if d > rep.MaxRunECallDepth {
				rep.MaxRunECallDepth = d
			}
		}
	}

	// Top 5 hotspots by cognitive + cyclomatic complexity
	sort.Slice(allFuncs, func(i, j int) bool {
		si := allFuncs[i].Cognitive*2 + allFuncs[i].Cyclomatic
		sj := allFuncs[j].Cognitive*2 + allFuncs[j].Cyclomatic
		if si != sj {
			return si > sj
		}
		return allFuncs[i].Name < allFuncs[j].Name
	})
	if len(allFuncs) > 5 {
		rep.Hotspots = allFuncs[:5]
	} else {
		rep.Hotspots = allFuncs
	}
	return rep, nil
}

func measureDepth(name string, funcs map[string]*FuncMetric, seen map[string]bool) int {
	fn, ok := funcs[name]
	if !ok || seen[name] {
		return 0
	}
	seen[name] = true
	defer delete(seen, name)
	best := 1
	for _, next := range fn.Calls {
		if _, exists := funcs[next]; exists {
			d := 1 + measureDepth(next, funcs, seen)
			if d > best {
				best = d
			}
		}
	}
	return best
}

func inspectGenDecl(d *ast.GenDecl, rep *Report) {
	if d.Tok != token.TYPE {
		return
	}
	for _, spec := range d.Specs {
		ts, ok := spec.(*ast.TypeSpec)
		if !ok {
			continue
		}
		if ts.TypeParams != nil && len(ts.TypeParams.List) > 0 {
			rep.GenericTypeCount++
		}
		switch t := ts.Type.(type) {
		case *ast.InterfaceType:
			rep.InterfaceCount++
		case *ast.StructType:
			if t.Fields == nil {
				continue
			}
			for _, field := range t.Fields.List {
				if _, isFunc := field.Type.(*ast.FuncType); isFunc {
					n := len(field.Names)
					if n == 0 {
						n = 1
					}
					rep.FuncFieldCount += n
				}
			}
		}
	}
}

func inspectFuncDecl(fset *token.FileSet, rel string, fn *ast.FuncDecl) (FuncMetric, []string) {
	start := fset.Position(fn.Pos()).Line
	end := fset.Position(fn.End()).Line
	m := FuncMetric{
		File:       rel,
		Name:       fn.Name.Name,
		Line:       start,
		Lines:      end - start + 1,
		Cyclomatic: 1,
	}
	if fn.Type.TypeParams != nil && len(fn.Type.TypeParams.List) > 0 {
		// generic function tracked at package level via inspectGenDecl/types
	}
	if fn.Type.Params != nil {
		for _, p := range fn.Type.Params.List {
			if _, isFunc := p.Type.(*ast.FuncType); isFunc {
				n := len(p.Names)
				if n == 0 {
					n = 1
				}
				m.FuncParams += n
			}
		}
	}
	if fn.Body == nil {
		return m, nil
	}

	m.Cyclomatic = calcCyclomatic(fn.Body)
	m.Cognitive = calcCognitive(fn.Body, 0)
	m.PassThrough = isPassThrough(fn.Body)

	var runECalls []string
	callSet := map[string]bool{}
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.FuncLit:
			m.Closures++
		case *ast.KeyValueExpr:
			if id, ok := x.Key.(*ast.Ident); ok && id.Name == "RunE" {
				if fl, ok := x.Value.(*ast.FuncLit); ok {
					runECalls = append(runECalls, collectCalls(fl.Body)...)
				}
			}
		case *ast.CallExpr:
			if name := callName(x.Fun); name != "" {
				callSet[name] = true
			}
		}
		return true
	})
	for name := range callSet {
		m.Calls = append(m.Calls, name)
	}
	return m, runECalls
}

func collectCalls(body *ast.BlockStmt) []string {
	var out []string
	ast.Inspect(body, func(n ast.Node) bool {
		if ce, ok := n.(*ast.CallExpr); ok {
			if name := callName(ce.Fun); name != "" {
				out = append(out, name)
			}
		}
		return true
	})
	return out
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

func isPassThrough(body *ast.BlockStmt) bool {
	if len(body.List) != 1 {
		return false
	}
	switch s := body.List[0].(type) {
	case *ast.ReturnStmt:
		if len(s.Results) == 1 {
			_, isCall := s.Results[0].(*ast.CallExpr)
			return isCall
		}
	case *ast.ExprStmt:
		_, isCall := s.X.(*ast.CallExpr)
		return isCall
	}
	return false
}

func calcCyclomatic(body *ast.BlockStmt) int {
	c := 1
	ast.Inspect(body, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.IfStmt, *ast.ForStmt, *ast.RangeStmt:
			c++
		case *ast.CaseClause:
			if x.List != nil {
				c++
			}
		case *ast.CommClause:
			if x.Comm != nil {
				c++
			}
		case *ast.BinaryExpr:
			if x.Op == token.LAND || x.Op == token.LOR {
				c++
			}
		}
		return true
	})
	return c
}

func calcCognitive(node ast.Node, nesting int) int {
	if node == nil {
		return 0
	}
	score := 0
	switch n := node.(type) {
	case *ast.BlockStmt:
		for _, stmt := range n.List {
			score += calcCognitive(stmt, nesting)
		}
	case *ast.IfStmt:
		score += 1 + nesting
		score += countBoolOps(n.Cond)
		score += calcCognitive(n.Body, nesting+1)
		if n.Else != nil {
			if _, isElseIf := n.Else.(*ast.IfStmt); isElseIf {
				score += calcCognitive(n.Else, nesting)
			} else {
				score += 1 + calcCognitive(n.Else, nesting+1)
			}
		}
	case *ast.ForStmt:
		score += 1 + nesting
		score += countBoolOps(n.Cond)
		score += calcCognitive(n.Body, nesting+1)
	case *ast.RangeStmt:
		score += 1 + nesting
		score += calcCognitive(n.Body, nesting+1)
	case *ast.SwitchStmt:
		score += 1 + nesting
		score += calcCognitive(n.Body, nesting+1)
	case *ast.TypeSwitchStmt:
		score += 1 + nesting
		score += calcCognitive(n.Body, nesting+1)
	case *ast.SelectStmt:
		score += 1 + nesting
		score += calcCognitive(n.Body, nesting+1)
	case *ast.CaseClause:
		for _, stmt := range n.Body {
			score += calcCognitive(stmt, nesting)
		}
	case *ast.CommClause:
		for _, stmt := range n.Body {
			score += calcCognitive(stmt, nesting)
		}
	case *ast.FuncLit:
		score += calcCognitive(n.Body, nesting+1)
	case *ast.ExprStmt:
		ast.Inspect(n.X, func(child ast.Node) bool {
			if fl, ok := child.(*ast.FuncLit); ok {
				score += calcCognitive(fl.Body, nesting+1)
				return false
			}
			return true
		})
	case *ast.AssignStmt:
		for _, rhs := range n.Rhs {
			ast.Inspect(rhs, func(child ast.Node) bool {
				if fl, ok := child.(*ast.FuncLit); ok {
					score += calcCognitive(fl.Body, nesting+1)
					return false
				}
				return true
			})
		}
	}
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
