package main

import (
	"bytes"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

type FunctionMetric struct {
	File        string `json:"file"`
	Name        string `json:"name"`
	Line        int    `json:"line"`
	Cyclomatic  int    `json:"cyclomatic"`
	Cognitive   int    `json:"cognitive"`
	ParamCount  int    `json:"paramCount"`
	MaxDepth    int    `json:"maxDepth"`
	PassThrough bool   `json:"passThrough"`
	Exported    bool   `json:"exported"`
}

type DirectiveMatch struct {
	File      string `json:"file"`
	Line      int    `json:"line"`
	Directive string `json:"directive"`
	Source    string `json:"source"`
}

type DeadPrivate struct {
	File string `json:"file"`
	Line int    `json:"line"`
	Name string `json:"name"`
}

var (
	shellcheckDisableRe = regexp.MustCompile(`(?i)\bshellcheck\s+disable=([A-Za-z0-9_,]+)`)
	identWordRe         = regexp.MustCompile(`[A-Za-z_][A-Za-z0-9_]*`)
)

func countProductionLines(src []byte) int {
	count := 0
	for _, line := range strings.Split(string(src), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		count++
	}
	return count
}

func printNode(n syntax.Node) string {
	if n == nil {
		return ""
	}
	var buf bytes.Buffer
	_ = syntax.NewPrinter().Print(&buf, n)
	return buf.String()
}

func wordLiteralText(w *syntax.Word) string {
	if w == nil {
		return ""
	}
	var b strings.Builder
	for _, part := range w.Parts {
		appendWordPartText(&b, part)
	}
	return b.String()
}

func appendWordPartText(b *strings.Builder, part syntax.WordPart) {
	switch p := part.(type) {
	case *syntax.Lit:
		b.WriteString(p.Value)
	case *syntax.SglQuoted:
		b.WriteString(p.Value)
	case *syntax.DblQuoted:
		for _, sub := range p.Parts {
			appendWordPartText(b, sub)
		}
	}
}

func callCmdName(call *syntax.CallExpr) string {
	if call == nil || len(call.Args) == 0 {
		return ""
	}
	return wordLiteralText(call.Args[0])
}

func markSourcedFiles(scripts []*parsedScript) {
	targets := make(map[string]bool)
	for _, sc := range scripts {
		if sc.file != nil {
			addSourcedTargets(sc.file, targets)
		}
	}
	for _, sc := range scripts {
		if targets[sc.rel] || targets[filepath.Base(sc.rel)] {
			sc.isSourced = true
		}
	}
}

func addSourcedTargets(file *syntax.File, targets map[string]bool) {
	for _, st := range file.Stmts {
		syntax.Walk(st, func(n syntax.Node) bool {
			raw, ok := extractSourceArg(n)
			if ok {
				targets[filepath.ToSlash(raw)] = true
				targets[filepath.Base(raw)] = true
			}
			return true
		})
	}
}

func extractSourceArg(n syntax.Node) (string, bool) {
	call, ok := n.(*syntax.CallExpr)
	if !ok || len(call.Args) < 2 {
		return "", false
	}
	cmd := callCmdName(call)
	if cmd != "source" && cmd != "." {
		return "", false
	}
	raw := strings.Trim(printNode(call.Args[1]), `"'`)
	return raw, raw != ""
}

func extractSuppressions(sc *parsedScript) []DirectiveMatch {
	out := make([]DirectiveMatch, 0)
	seen := make(map[int]bool)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		c, ok := n.(*syntax.Comment)
		if !ok {
			return true
		}
		line := int(c.Hash.Line())
		if seen[line] {
			return true
		}
		m := shellcheckDisableRe.FindStringSubmatch(c.Text)
		if len(m) < 2 {
			return true
		}
		seen[line] = true
		out = append(out, DirectiveMatch{
			File:      sc.rel,
			Line:      line,
			Directive: "shellcheck disable=" + m[1],
			Source:    "shcheck:shellcheck-disable",
		})
		return true
	})
	return out
}

func collectFileFuncs(file *syntax.File) ([]*syntax.FuncDecl, []*syntax.Stmt) {
	funcs := make([]*syntax.FuncDecl, 0)
	topStmts := make([]*syntax.Stmt, 0)
	for _, st := range file.Stmts {
		if fd, ok := st.Cmd.(*syntax.FuncDecl); ok && fd.Name != nil {
			funcs = append(funcs, fd)
			continue
		}
		topStmts = append(topStmts, st)
	}
	return funcs, topStmts
}

func collectProdScriptData(sc *parsedScript, rep *Report) {
	funcs, topStmts := collectFileFuncs(sc.file)
	nameIdx := make(map[string]int, len(funcs))
	for i, fd := range funcs {
		nameIdx[fd.Name.Value] = i
	}
	adj := buildFuncAdjacency(funcs, nameIdx)
	calledByAll := collectAllCalledFuncNames(sc.file, nameIdx)
	exported := sc.isSourced || isLibraryScript(sc)
	for i, fd := range funcs {
		metric := FunctionMetric{
			File:        sc.rel,
			Name:        fd.Name.Value,
			Line:        int(fd.Pos().Line()),
			Cyclomatic:  calcNodeCyclomatic(fd.Body),
			Cognitive:   calcNodeCognitive(fd.Body),
			ParamCount:  maxPositionalParam(fd.Body),
			MaxDepth:    calcMaxCallDepth(i, adj, make(map[int]bool)),
			PassThrough: isPassThroughFunc(fd),
			Exported:    exported,
		}
		rep.Functions = append(rep.Functions, metric)
	}
	if pseudo, ok := buildScriptPseudoFunc(sc, topStmts, nameIdx, adj); ok {
		rep.Functions = append(rep.Functions, pseudo)
	}
	if !exported {
		rep.DeadPrivate = append(rep.DeadPrivate, findDeadPrivateFuncs(sc, funcs, calledByAll)...)
	}
}

func buildFuncAdjacency(funcs []*syntax.FuncDecl, nameIdx map[string]int) [][]int {
	adj := make([][]int, len(funcs))
	for i, fd := range funcs {
		seen := make(map[int]bool)
		syntax.Walk(fd.Body, func(n syntax.Node) bool {
			call, ok := n.(*syntax.CallExpr)
			if !ok {
				return true
			}
			target, exists := nameIdx[callCmdName(call)]
			if exists && !seen[target] {
				seen[target] = true
				adj[i] = append(adj[i], target)
			}
			return true
		})
	}
	return adj
}

func collectAllCalledFuncNames(file *syntax.File, nameIdx map[string]int) map[string]int {
	counts := make(map[string]int)
	syntax.Walk(file, func(n syntax.Node) bool {
		call, ok := n.(*syntax.CallExpr)
		if !ok || len(call.Args) == 0 {
			return true
		}
		cmd := callCmdName(call)
		if _, exists := nameIdx[cmd]; exists {
			counts[cmd]++
		}
		recordIndirectFuncRefs(call, cmd, nameIdx, counts)
		return true
	})
	return counts
}

func recordIndirectFuncRefs(call *syntax.CallExpr, cmd string, nameIdx map[string]int, counts map[string]int) {
	if cmd == "trap" && len(call.Args) >= 2 {
		recordTrapFuncRefs(wordLiteralText(call.Args[1]), nameIdx, counts)
		return
	}
	if cmd == "export" {
		recordExportFuncRefs(call.Args[1:], nameIdx, counts)
	}
}

func recordTrapFuncRefs(trapBody string, nameIdx map[string]int, counts map[string]int) {
	for _, tok := range identWordRe.FindAllString(trapBody, -1) {
		if _, exists := nameIdx[tok]; exists {
			counts[tok]++
		}
	}
}

func recordExportFuncRefs(args []*syntax.Word, nameIdx map[string]int, counts map[string]int) {
	hasF := false
	for _, arg := range args {
		txt := wordLiteralText(arg)
		if txt == "-f" {
			hasF = true
			continue
		}
		if _, exists := nameIdx[txt]; hasF && exists {
			counts[txt]++
		}
	}
}

func calcMaxCallDepth(fn int, adj [][]int, visiting map[int]bool) int {
	if visiting[fn] {
		return 0
	}
	visiting[fn] = true
	best := 0
	for _, next := range adj[fn] {
		if next == fn {
			continue
		}
		d := 1 + calcMaxCallDepth(next, adj, visiting)
		if d > best {
			best = d
		}
	}
	visiting[fn] = false
	return best
}

func buildScriptPseudoFunc(sc *parsedScript, topStmts []*syntax.Stmt, nameIdx map[string]int, adj [][]int) (FunctionMetric, bool) {
	if countProductionLines(sc.src) <= 25 || len(topStmts) == 0 {
		return FunctionMetric{}, false
	}
	cyc := 1
	cog := 0
	maxParam := 0
	maxDepth := 0
	for _, st := range topStmts {
		cyc += calcNodeCyclomatic(st) - 1
		cog += calcNodeCognitive(st)
		if p := maxPositionalParam(st); p > maxParam {
			maxParam = p
		}
		if d := topStmtCallDepth(st, nameIdx, adj); d > maxDepth {
			maxDepth = d
		}
	}
	if cyc <= 10 && cog <= 15 {
		return FunctionMetric{}, false
	}
	return FunctionMetric{
		File:        sc.rel,
		Name:        "<script>",
		Line:        1,
		Cyclomatic:  cyc,
		Cognitive:   cog,
		ParamCount:  maxParam,
		MaxDepth:    maxDepth,
		PassThrough: false,
		Exported:    true,
	}, true
}

func topStmtCallDepth(st *syntax.Stmt, nameIdx map[string]int, adj [][]int) int {
	best := 0
	syntax.Walk(st, func(n syntax.Node) bool {
		call, ok := n.(*syntax.CallExpr)
		if !ok {
			return true
		}
		if idx, exists := nameIdx[callCmdName(call)]; exists {
			d := 1 + calcMaxCallDepth(idx, adj, make(map[int]bool))
			if d > best {
				best = d
			}
		}
		return true
	})
	return best
}

func findDeadPrivateFuncs(sc *parsedScript, funcs []*syntax.FuncDecl, called map[string]int) []DeadPrivate {
	out := make([]DeadPrivate, 0)
	for _, fd := range funcs {
		name := fd.Name.Value
		if isDeadPrivateExempt(name) || called[name] > 0 {
			continue
		}
		out = append(out, DeadPrivate{
			File: sc.rel,
			Line: int(fd.Pos().Line()),
			Name: name,
		})
	}
	return out
}

func isDeadPrivateExempt(name string) bool {
	if name == "main" || name == "usage" || name == "cleanup" {
		return true
	}
	return strings.HasPrefix(name, "setup") || strings.HasPrefix(name, "teardown")
}

func calcNodeCyclomatic(root syntax.Node) int {
	if root == nil {
		return 1
	}
	cyc := 1
	syntax.Walk(root, func(n syntax.Node) bool {
		if isCyclomaticNode(n) {
			cyc++
		}
		return true
	})
	return cyc
}

func isCyclomaticNode(n syntax.Node) bool {
	switch x := n.(type) {
	case *syntax.IfClause:
		return len(x.Cond) > 0
	case *syntax.WhileClause, *syntax.ForClause:
		return true
	case *syntax.CaseItem:
		return !isDefaultCaseItem(x)
	case *syntax.BinaryCmd:
		return x.Op == syntax.AndStmt || x.Op == syntax.OrStmt
	case *syntax.BinaryTest:
		return x.Op == syntax.AndTest || x.Op == syntax.OrTest
	}
	return false
}

func isDefaultCaseItem(item *syntax.CaseItem) bool {
	if len(item.Patterns) != 1 {
		return false
	}
	return strings.TrimSpace(printNode(item.Patterns[0])) == "*"
}

func calcNodeCognitive(root syntax.Node) int {
	if root == nil {
		return 0
	}
	if st, ok := root.(*syntax.Stmt); ok {
		return cognitiveStmt(st, 0)
	}
	return 0
}

func cognitiveStmts(stmts []*syntax.Stmt, nesting int) int {
	total := 0
	for _, st := range stmts {
		total += cognitiveStmt(st, nesting)
	}
	return total
}

func cognitiveStmt(st *syntax.Stmt, nesting int) int {
	if st == nil || st.Cmd == nil {
		return 0
	}
	switch c := st.Cmd.(type) {
	case *syntax.Block:
		return cognitiveStmts(c.Stmts, nesting)
	case *syntax.Subshell:
		return cognitiveStmts(c.Stmts, nesting)
	case *syntax.IfClause:
		return cognitiveIf(c, nesting)
	case *syntax.WhileClause:
		return (1 + nesting) + cognitiveStmts(c.Cond, nesting) + cognitiveStmts(c.Do, nesting+1)
	case *syntax.ForClause:
		return (1 + nesting) + cognitiveStmts(c.Do, nesting+1)
	case *syntax.CaseClause:
		return cognitiveCase(c, nesting)
	default:
		return cognitiveSimpleCmd(st.Cmd, nesting)
	}
}

func cognitiveSimpleCmd(cmd syntax.Command, nesting int) int {
	if bc, ok := cmd.(*syntax.BinaryCmd); ok {
		return cognitiveBinaryCmd(bc, nesting)
	}
	if tc, ok := cmd.(*syntax.TestClause); ok {
		return countTestBoolOps(tc.X, 0)
	}
	return 0
}

func cognitiveIf(ic *syntax.IfClause, nesting int) int {
	total := (1 + nesting) + cognitiveStmts(ic.Cond, nesting) + cognitiveStmts(ic.Then, nesting+1)
	cur := ic.Else
	for cur != nil {
		total++
		if len(cur.Cond) > 0 {
			total += cognitiveStmts(cur.Cond, nesting)
		}
		total += cognitiveStmts(cur.Then, nesting+1)
		cur = cur.Else
	}
	return total
}

func cognitiveCase(cc *syntax.CaseClause, nesting int) int {
	total := 1 + nesting
	for _, item := range cc.Items {
		total += cognitiveStmts(item.Stmts, nesting+1)
	}
	return total
}

func cognitiveBinaryCmd(bc *syntax.BinaryCmd, nesting int) int {
	total := 0
	if bc.Op == syntax.AndStmt || bc.Op == syntax.OrStmt {
		total += countBinCmdOps(bc, 0)
	}
	total += cognitiveStmt(bc.X, nesting)
	total += cognitiveStmt(bc.Y, nesting)
	return total
}

func countBinCmdOps(st *syntax.BinaryCmd, parent syntax.BinCmdOperator) int {
	if st == nil {
		return 0
	}
	count := 0
	if (st.Op == syntax.AndStmt || st.Op == syntax.OrStmt) && st.Op != parent {
		count = 1
	}
	if left, ok := st.X.Cmd.(*syntax.BinaryCmd); ok {
		count += countBinCmdOps(left, st.Op)
	}
	return count
}

func countTestBoolOps(expr syntax.TestExpr, parent syntax.BinTestOperator) int {
	switch e := expr.(type) {
	case *syntax.BinaryTest:
		c := 0
		if (e.Op == syntax.AndTest || e.Op == syntax.OrTest) && e.Op != parent {
			c = 1
		}
		return c + countTestBoolOps(e.X, e.Op) + countTestBoolOps(e.Y, e.Op)
	case *syntax.ParenTest:
		return countTestBoolOps(e.X, 0)
	case *syntax.UnaryTest:
		return countTestBoolOps(e.X, 0)
	}
	return 0
}

func maxPositionalParam(root syntax.Node) int {
	refs := make(map[int]bool)
	collectPositionalRefs(root, refs)
	maxParam := 0
	for num := range refs {
		if num > maxParam {
			maxParam = num
		}
	}
	return maxParam
}

func extractSingleSimpleCall(fd *syntax.FuncDecl) (*syntax.CallExpr, bool) {
	if fd == nil || fd.Body == nil {
		return nil, false
	}
	blk, ok := fd.Body.Cmd.(*syntax.Block)
	if !ok || len(blk.Stmts) != 1 {
		return nil, false
	}
	return asSimpleForwardCall(blk.Stmts[0])
}

func asSimpleForwardCall(st *syntax.Stmt) (*syntax.CallExpr, bool) {
	if st.Negated || st.Background || len(st.Redirs) > 0 {
		return nil, false
	}
	call, ok := st.Cmd.(*syntax.CallExpr)
	if !ok || len(call.Assigns) > 0 || len(call.Args) < 2 {
		return nil, false
	}
	return call, true
}

func isPassThroughFunc(fd *syntax.FuncDecl) bool {
	call, ok := extractSingleSimpleCall(fd)
	if !ok {
		return false
	}
	for _, arg := range call.Args[1:] {
		if isForwardingArg(arg) {
			return true
		}
	}
	return false
}

func isForwardingArg(w *syntax.Word) bool {
	txt := strings.TrimSpace(printNode(w))
	if txt == `"$@"` || txt == `$@` || txt == `"$*"` || txt == `$*` {
		return true
	}
	if strings.HasPrefix(txt, `"$`) && strings.HasSuffix(txt, `"`) {
		inner := strings.TrimSuffix(strings.TrimPrefix(txt, `"$`), `"`)
		inner = strings.TrimSuffix(strings.TrimPrefix(inner, "{"), "}")
		_, err := strconv.Atoi(inner)
		return err == nil
	}
	return false
}
