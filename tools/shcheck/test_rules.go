package main

import (
	"fmt"
	"sort"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

var testNoiseCmds = map[string]bool{
	"echo": true, "printf": true, "local": true, "declare": true, "export": true,
	"unset": true, "return": true, "exit": true, "true": true, "false": true,
	"test": true, "[": true, "source": true, ".": true, "load": true,
	"skip": true, "cd": true, "mkdir": true, "rm": true, "cp": true, "mv": true,
	"cat": true, "grep": true, "sed": true, "awk": true, "touch": true,
	"chmod": true, "sleep": true, "env": true, "set": true, "shopt": true,
	"mktemp": true, "head": true, "tail": true, "wc": true, "cut": true,
	"tr": true, "sort": true, "uniq": true, "diff": true, "tee": true,
	"bash": true, "sh": true, "dash": true, "ksh": true, "zsh": true,
	"bats": true, "jq": true, "curl": true,
}

func collectTestScriptData(sc *parsedScript, skipWrappers []string, rep *Report) {
	skipSet := buildSkipSet(skipWrappers)
	targetTests := make(map[string][]int)
	for _, st := range sc.file.Stmts {
		name, line, body, ok := extractTestUnit(st)
		if !ok {
			continue
		}
		rep.TestFunctions = append(rep.TestFunctions, TestFunction{
			File: sc.rel,
			Name: name,
			Line: line,
		})
		collectTestBodyChecks(sc.rel, body, skipSet, rep)
		if target, ok := singleUnloopedTarget(body); ok {
			targetTests[target] = append(targetTests[target], line)
		}
	}
	rep.RuleFindings = append(rep.RuleFindings, buildUnmergedTestFindings(sc.rel, targetTests)...)
}

func buildSkipSet(wrappers []string) map[string]bool {
	set := map[string]bool{"skip": true}
	for _, w := range wrappers {
		if w != "" {
			set[w] = true
		}
	}
	return set
}

func extractTestUnit(st *syntax.Stmt) (string, int, syntax.Node, bool) {
	if st == nil || st.Cmd == nil {
		return "", 0, nil, false
	}
	if td, ok := st.Cmd.(*syntax.TestDecl); ok {
		desc := strings.TrimSpace(wordLiteralText(td.Description))
		if desc == "" {
			desc = "@test"
		}
		return desc, int(td.Pos().Line()), td.Body, true
	}
	if fd, ok := st.Cmd.(*syntax.FuncDecl); ok && fd.Name != nil {
		if strings.HasPrefix(fd.Name.Value, "test_") {
			return fd.Name.Value, int(fd.Pos().Line()), fd.Body, true
		}
	}
	return "", 0, nil, false
}

func collectTestBodyChecks(rel string, body syntax.Node, skipSet map[string]bool, rep *Report) {
	if body == nil {
		return
	}
	syntax.Walk(body, func(n syntax.Node) bool {
		call, ok := n.(*syntax.CallExpr)
		if !ok || len(call.Args) == 0 {
			return true
		}
		cmd := callCmdName(call)
		if skipSet[cmd] {
			rep.TestSkips = append(rep.TestSkips, DirectiveMatch{
				File:      rel,
				Line:      int(call.Pos().Line()),
				Directive: cmd,
				Source:    "shcheck:bats-skip",
			})
		}
		if (cmd == "subtest" || cmd == "t_run") && len(call.Args) >= 2 {
			subName := wordLiteralText(call.Args[1])
			if strings.Contains(subName, " ") {
				rep.SpacedSubtests = append(rep.SpacedSubtests, SpacedSubtest{
					File: rel,
					Line: int(call.Pos().Line()),
					Name: subName,
				})
			}
		}
		return true
	})
}

func singleUnloopedTarget(body syntax.Node) (string, bool) {
	if body == nil {
		return "", false
	}
	hasLoop := false
	targets := make(map[string]bool)
	syntax.Walk(body, func(n syntax.Node) bool {
		switch x := n.(type) {
		case *syntax.ForClause, *syntax.WhileClause:
			hasLoop = true
			return false
		case *syntax.CallExpr:
			if t := extractTestTargetCmd(x); t != "" {
				targets[t] = true
			}
		}
		return true
	})
	if hasLoop || len(targets) != 1 {
		return "", false
	}
	for t := range targets {
		return t, true
	}
	return "", false
}

func extractTestTargetCmd(call *syntax.CallExpr) string {
	if len(call.Args) == 0 {
		return ""
	}
	cmd := callCmdName(call)
	if cmd == "run" {
		cmd = nextNonFlagArg(call.Args[1:])
	}
	if cmd == "" || testNoiseCmds[cmd] || isTestAssertHelper(cmd) {
		return ""
	}
	return cmd
}

func nextNonFlagArg(args []*syntax.Word) string {
	for _, a := range args {
		txt := wordLiteralText(a)
		if txt == "" || strings.HasPrefix(txt, "-") {
			continue
		}
		return txt
	}
	return ""
}

func isTestAssertHelper(cmd string) bool {
	return strings.HasPrefix(cmd, "assert") || strings.HasPrefix(cmd, "refute")
}

func buildUnmergedTestFindings(rel string, targetTests map[string][]int) []RuleFinding {
	keys := make([]string, 0, len(targetTests))
	for k := range targetTests {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]RuleFinding, 0)
	for _, target := range keys {
		lines := targetTests[target]
		if len(lines) < 3 {
			continue
		}
		sort.Ints(lines)
		out = append(out, RuleFinding{
			File:     rel,
			Line:     lines[0],
			Rule:     "unmerged-target-tests",
			Severity: "advisory",
			Symbol:   rel + ":" + target,
			Value:    len(lines),
			Message:  fmt.Sprintf("%d standalone tests in %s call %s without a loop; consider consolidating", len(lines), rel, target),
			Source:   "shcheck:unmerged-target-tests",
		})
	}
	return out
}
