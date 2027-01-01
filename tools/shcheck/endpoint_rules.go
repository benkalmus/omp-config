package main

import (
	"strings"

	"github.com/benkalmus/omp-config/tools/endpointcheck"
	"mvdan.cc/sh/v3/syntax"
)

func wordHasInterpolation(w *syntax.Word) bool {
	if w == nil {
		return false
	}
	for _, part := range w.Parts {
		switch p := part.(type) {
		case *syntax.ParamExp, *syntax.CmdSubst, *syntax.ArithmExp:
			return true
		case *syntax.DblQuoted:
			for _, sub := range p.Parts {
				switch sub.(type) {
				case *syntax.ParamExp, *syntax.CmdSubst, *syntax.ArithmExp:
					return true
				}
			}
		}
	}
	return false
}

func wordContainsDefaultExpansion(w *syntax.Word) bool {
	if w == nil {
		return false
	}
	found := false
	syntax.Walk(w, func(n syntax.Node) bool {
		pe, ok := n.(*syntax.ParamExp)
		if !ok || pe.Exp == nil {
			return true
		}
		switch pe.Exp.Op {
		case syntax.DefaultUnset, syntax.DefaultUnsetOrNull, syntax.AssignUnset, syntax.AssignUnsetOrNull:
			found = true
			return false
		}
		return true
	})
	return found
}

type shLiteralScanner struct {
	rel       string
	isTest    bool
	inFunc    bool
	seenPos   map[uint]bool
	defaultWs map[*syntax.Word]bool
	findings  []RuleFinding
}

func collectDefaultAssignWords(file *syntax.File) map[*syntax.Word]bool {
	out := make(map[*syntax.Word]bool)
	syntax.Walk(file, func(n syntax.Node) bool {
		as, ok := n.(*syntax.Assign)
		if ok && as.Name != nil && as.Value != nil && endpointcheck.IsDefaultName(as.Name.Value) {
			out[as.Value] = true
		}
		return true
	})
	return out
}

func (s *shLiteralScanner) add(line int, rule, severity, msg string) {
	s.findings = append(s.findings, RuleFinding{
		File:     s.rel,
		Line:     line,
		Rule:     rule,
		Severity: severity,
		Message:  msg,
		Source:   "shcheck:" + rule,
		Value:    1,
	})
}

func (s *shLiteralScanner) inspectProdText(line int, text string, w *syntax.Word) {
	isDefault := s.defaultWs[w] || wordContainsDefaultExpansion(w)
	if !isDefault {
		if path, ok := endpointcheck.FindSystemPath(text); ok {
			s.add(line, "no-hardcoded-path", "error", endpointcheck.FormatHardcodedPathMessage(path))
			return
		}
	}
	if msg, ok := endpointcheck.CheckCredential(text); ok {
		s.add(line, "no-hardcoded-credential", "error", msg)
		return
	}
	allowAdv := s.inFunc && !isDefault && !wordHasInterpolation(w)
	if sev, msg, ok := endpointcheck.CheckEndpoint(text, allowAdv); ok {
		s.add(line, "no-hardcoded-endpoint", sev, msg)
		return
	}
	if !allowAdv {
		return
	}
	if msg, ok := endpointcheck.CheckHardcodedPort(text); ok {
		s.add(line, "no-hardcoded-port", "advisory", msg)
	}
}

func (s *shLiteralScanner) inspectWord(w *syntax.Word) {
	pos := w.Pos().Offset()
	if s.seenPos[pos] {
		return
	}
	s.seenPos[pos] = true
	text := wordLiteralText(w)
	if text == "" {
		return
	}
	line := int(w.Pos().Line())
	if path, ok := endpointcheck.FindUserHomePath(text); ok {
		s.add(line, "no-hardcoded-path", "error", endpointcheck.FormatHardcodedPathMessage(path))
		return
	}
	if !s.isTest {
		s.inspectProdText(line, text, w)
	}
}

func (s *shLiteralScanner) walkNode(node syntax.Node) {
	if node == nil {
		return
	}
	syntax.Walk(node, func(n syntax.Node) bool {
		switch x := n.(type) {
		case *syntax.FuncDecl:
			if !s.inFunc {
				s.inFunc = true
				s.walkNode(x.Body)
				s.inFunc = false
				return false
			}
		case *syntax.Word:
			s.inspectWord(x)
			return false
		case *syntax.Redirect:
			if x.Hdoc != nil {
				s.inspectWord(x.Hdoc)
			}
		}
		return true
	})
}

func scanEndpointAndPathRules(sc *parsedScript) []RuleFinding {
	scanner := shLiteralScanner{
		rel:       sc.rel,
		isTest:    sc.isTest,
		seenPos:   make(map[uint]bool),
		defaultWs: collectDefaultAssignWords(sc.file),
	}
	scanner.walkNode(sc.file)
	return scanner.findings
}

func isZeroSleepArg(arg string) bool {
	trimmed := strings.TrimSpace(arg)
	return trimmed == "0" || trimmed == "0.0" || trimmed == "0s"
}

func scanTestSleeps(sc *parsedScript) []RuleFinding {
	out := make([]RuleFinding, 0)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		call, ok := n.(*syntax.CallExpr)
		if !ok || len(call.Args) < 2 || callCmdName(call) != "sleep" {
			return true
		}
		if isZeroSleepArg(wordLiteralText(call.Args[1])) {
			return true
		}
		out = append(out, RuleFinding{
			File:     sc.rel,
			Line:     int(call.Pos().Line()),
			Rule:     "no-test-sleep",
			Severity: "advisory",
			Message:  "wall-clock sleep in test; synchronize concurrent or async phases with a channel, sync.WaitGroup, Event, promise barrier, wait, or fake clock instead of sleeping",
			Source:   "shcheck:no-test-sleep",
			Value:    1,
		})
		return true
	})
	return out
}
