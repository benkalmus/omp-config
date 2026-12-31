package main

import (
	"fmt"
	"sort"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

type shDupFunc struct {
	file      string
	name      string
	startLine int
	endLine   int
	stmtCount int
	tokens    []string
	signature string
	trigrams  map[string]bool
}

func (f shDupFunc) span() *FindingSpan {
	return &FindingSpan{
		File:      f.file,
		StartLine: f.startLine,
		EndLine:   f.endLine,
	}
}

func findDupCodeFindings(scripts []*parsedScript) []RuleFinding {
	funcs := make([]shDupFunc, 0)
	findings := make([]RuleFinding, 0)
	for _, sc := range scripts {
		if sc.file == nil || sc.isTest {
			continue
		}
		funcs = append(funcs, collectDupFuncsInScript(sc)...)
		findings = append(findings, findRepeatedGuardsInScript(sc)...)
	}
	findings = append(findings, compareDupFuncPairs(funcs)...)
	return findings
}

func collectDupFuncsInScript(sc *parsedScript) []shDupFunc {
	decls, _ := collectFileFuncs(sc.file)
	out := make([]shDupFunc, 0, len(decls))
	for _, fd := range decls {
		toks, stmts := tokenizeShNode(fd.Body)
		if stmts < 5 && len(toks) < 20 {
			continue
		}
		out = append(out, shDupFunc{
			file:      sc.rel,
			name:      fd.Name.Value,
			startLine: int(fd.Pos().Line()),
			endLine:   int(fd.End().Line()),
			stmtCount: stmts,
			tokens:    toks,
			signature: strings.Join(toks, " "),
			trigrams:  buildTrigrams(toks),
		})
	}
	return out
}

func tokenizeShNode(root syntax.Node) ([]string, int) {
	if root == nil {
		return nil, 0
	}
	toks := make([]string, 0, 32)
	stmts := 0
	syntax.Walk(root, func(n syntax.Node) bool {
		if n == nil {
			return false
		}
		if _, isStmt := n.(*syntax.Stmt); isStmt {
			stmts++
			return true
		}
		if tok := shNodeToken(n); tok != "" {
			toks = append(toks, tok)
		}
		return true
	})
	return toks, stmts
}

func shNodeToken(n syntax.Node) string {
	switch x := n.(type) {
	case *syntax.IfClause:
		return shIfToken(x)
	case *syntax.WhileClause:
		if x.Until {
			return "UNTIL"
		}
		return "WHILE"
	case *syntax.ForClause:
		return "FOR"
	case *syntax.CaseClause:
		return "CASE"
	case *syntax.CaseItem:
		return "CASE_ITEM"
	default:
		return shExprToken(n)
	}
}

func shIfToken(ic *syntax.IfClause) string {
	if len(ic.Cond) == 0 {
		return "ELSE"
	}
	return "IF"
}

func shExprToken(n syntax.Node) string {
	switch x := n.(type) {
	case *syntax.CallExpr:
		return "CALL:" + callCmdName(x)
	case *syntax.BinaryCmd:
		return "BIN:" + x.Op.String()
	case *syntax.DeclClause:
		return "DECL:" + x.Variant.Value
	case *syntax.Assign:
		return "ASSIGN"
	case *syntax.Redirect:
		return "REDIR:" + x.Op.String()
	case *syntax.TestClause:
		return "TEST"
	case *syntax.CmdSubst:
		return "CMDSUBST"
	case *syntax.ParamExp:
		return "PARAM"
	}
	return ""
}

func buildTrigrams(toks []string) map[string]bool {
	out := make(map[string]bool)
	if len(toks) < 3 {
		return out
	}
	for i := 0; i <= len(toks)-3; i++ {
		out[toks[i]+"|"+toks[i+1]+"|"+toks[i+2]] = true
	}
	return out
}

func jaccardSet(a, b map[string]bool) float64 {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	inter := 0
	for k := range a {
		if b[k] {
			inter++
		}
	}
	union := len(a) + len(b) - inter
	if union == 0 {
		return 0
	}
	return float64(inter) / float64(union)
}

func compareDupFuncPairs(funcs []shDupFunc) []RuleFinding {
	findings := make([]RuleFinding, 0)
	for i := range funcs {
		for j := i + 1; j < len(funcs); j++ {
			if f, ok := evalDupFuncPair(funcs[i], funcs[j]); ok {
				findings = append(findings, f)
			}
		}
	}
	return findings
}

func evalDupFuncPair(a, b shDupFunc) (RuleFinding, bool) {
	if a.signature == b.signature && (a.stmtCount >= 5 || len(a.tokens) >= 20) {
		return RuleFinding{
			File:     a.file,
			Line:     a.startLine,
			Rule:     "dup-code",
			Severity: "error",
			Symbol:   a.name + " <-> " + b.name,
			Message:  fmt.Sprintf("exact duplicate function body: %s (%s:%d) and %s (%s:%d)", a.name, a.file, a.startLine, b.name, b.file, b.startLine),
			Source:   "shcheck:dup-code:exact-body",
			SpanA:    a.span(),
			SpanB:    b.span(),
		}, true
	}
	sim := jaccardSet(a.trigrams, b.trigrams)
	minStmts := min(a.stmtCount, b.stmtCount)
	if sim >= 0.75 && minStmts >= 8 {
		return buildSimilarFuncFinding(a, b, sim, "error"), true
	}
	if sim >= 0.45 && sim < 0.75 && minStmts >= 6 {
		return buildSimilarFuncFinding(a, b, sim, "advisory"), true
	}
	return RuleFinding{}, false
}

func buildSimilarFuncFinding(a, b shDupFunc, sim float64, severity string) RuleFinding {
	return RuleFinding{
		File:     a.file,
		Line:     a.startLine,
		Rule:     "dup-code",
		Severity: severity,
		Symbol:   a.name + " <-> " + b.name,
		Message:  fmt.Sprintf("similar function bodies (jaccard=%.2f): %s (%s:%d) and %s (%s:%d)", sim, a.name, a.file, a.startLine, b.name, b.file, b.startLine),
		Source:   "shcheck:dup-code:similar-function",
		SpanA:    a.span(),
		SpanB:    b.span(),
	}
}

func findRepeatedGuardsInScript(sc *parsedScript) []RuleFinding {
	guards := make(map[string][]FindingSpan)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		ic, ok := n.(*syntax.IfClause)
		if !ok || len(ic.Cond) != 1 {
			return true
		}
		if _, isTest := ic.Cond[0].Cmd.(*syntax.TestClause); !isTest {
			return true
		}
		sig := strings.TrimSpace(printNode(ic.Cond[0]))
		if sig == "" {
			return true
		}
		guards[sig] = append(guards[sig], FindingSpan{
			File:      sc.rel,
			StartLine: int(ic.Pos().Line()),
			EndLine:   int(ic.End().Line()),
		})
		return true
	})
	return buildRepeatedGuardFindings(sc.rel, guards)
}

func buildRepeatedGuardFindings(rel string, guards map[string][]FindingSpan) []RuleFinding {
	keys := make([]string, 0, len(guards))
	for k := range guards {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]RuleFinding, 0)
	for _, sig := range keys {
		spans := guards[sig]
		if len(spans) < 3 {
			continue
		}
		sA := spans[0]
		sB := spans[1]
		out = append(out, RuleFinding{
			File:     rel,
			Line:     sA.StartLine,
			Rule:     "dup-code",
			Severity: "advisory",
			Value:    len(spans),
			Message:  fmt.Sprintf("guard condition %q repeated %d times in %s", sig, len(spans), rel),
			Source:   "shcheck:dup-code:repeated-guard",
			SpanA:    &sA,
			SpanB:    &sB,
		})
	}
	return out
}
