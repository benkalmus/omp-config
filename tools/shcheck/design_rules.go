package main

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

var (
	tildePathRe        = regexp.MustCompile(`~/([^\s"'` + "`" + `]+)`)
	macHomePathRe      = regexp.MustCompile(`/Users/[A-Za-z0-9._-]+/`)
	linuxHomePathRe    = regexp.MustCompile(`/home/([A-Za-z0-9._-]+)/`)
	winHomePathRe      = regexp.MustCompile(`(?i)C:\\Users\\[^\s"']+`)
	privateTmpRe       = regexp.MustCompile(`/private/(?:var/folders|tmp)/`)
	fixedTmpPathRe     = regexp.MustCompile(`^/tmp/[A-Za-z0-9._-]+`)
	inlineInterpreters = map[string]string{
		"python":  "-c",
		"python3": "-c",
		"node":    "-e",
		"bun":     "-e",
		"ruby":    "-e",
		"perl":    "-e",
	}
	curlPipeSinks = map[string]bool{
		"tar": true, "jq": true, "gunzip": true, "sh": true,
		"bash": true, "python3": true, "python": true,
	}
	externalPollProbes = map[string]bool{
		"curl": true, "wget": true, "nc": true, "ncat": true, "netcat": true,
		"kubectl": true, "docker": true, "helm": true, "pg_isready": true,
		"redis-cli": true, "mysqladmin": true, "aws": true, "gcloud": true,
		"az": true, "ssh": true, "ping": true, "psql": true,
	}
	boolLiteralArgs = map[string]bool{
		"true": true, "false": true, "0": true, "1": true, "yes": true, "no": true,
	}
	unscopedExemptFuncs = map[string]bool{
		"setup": true, "teardown": true, "setup_file": true,
		"teardown_file": true, "parse_args": true,
	}
)

func scanTestDesignRules(sc *parsedScript) []RuleFinding {
	findings := make([]RuleFinding, 0)
	findings = append(findings, scanHardcodedPaths(sc)...)
	findings = append(findings, scanLargeStrings(sc)...)
	if sc.dialect == syntax.LangBash || sc.dialect == syntax.LangBats {
		findings = append(findings, scanUnscopedFuncVars(sc)...)
	}
	return findings
}

func scanProdDesignRules(sc *parsedScript) []RuleFinding {
	findings := make([]RuleFinding, 0)
	findings = append(findings, scanHardcodedPaths(sc)...)
	findings = append(findings, scanLargeStrings(sc)...)
	findings = append(findings, scanModeParams(sc)...)
	findings = append(findings, scanWideReturnTuples(sc)...)
	findings = append(findings, scanSingleCallerLeaves(sc)...)
	findings = append(findings, scanMissingStrictShell(sc)...)
	findings = append(findings, scanInlineScriptBlobs(sc)...)
	findings = append(findings, scanUnsafeRmOrEval(sc)...)
	if sc.dialect == syntax.LangBash || sc.dialect == syntax.LangBats {
		findings = append(findings, scanUnscopedFuncVars(sc)...)
	}
	findings = append(findings, scanCurlWithoutFail(sc)...)
	findings = append(findings, scanInfinitePollLoops(sc)...)
	findings = append(findings, scanRelativeSourcePaths(sc)...)
	findings = append(findings, scanUnguardedXtrace(sc)...)
	findings = append(findings, scanUntrackedTempPaths(sc)...)
	findings = append(findings, scanSwallowedErrors(sc)...)
	return findings
}

// --- 1. no-hardcoded-path ---

func scanHardcodedPaths(sc *parsedScript) []RuleFinding {
	out := make([]RuleFinding, 0)
	seenPos := make(map[uint]bool)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		line, text, ok := extractPathCandidateText(n)
		if !ok {
			return true
		}
		pos := n.Pos().Offset()
		matched, hit := findHardcodedPath(text)
		if seenPos[pos] || !hit {
			return true
		}
		seenPos[pos] = true
		out = append(out, RuleFinding{
			File:     sc.rel,
			Line:     line,
			Rule:     "no-hardcoded-path",
			Severity: "error",
			Message:  fmt.Sprintf("hardcoded non-portable path %q; use $HOME, config/env vars, or a relative path", matched),
			Source:   "shcheck:no-hardcoded-path",
		})
		return true
	})
	return out
}

func extractPathCandidateText(n syntax.Node) (int, string, bool) {
	switch x := n.(type) {
	case *syntax.Word:
		return int(x.Pos().Line()), wordLiteralText(x), true
	case *syntax.Redirect:
		if x.Hdoc != nil {
			return int(x.Hdoc.Pos().Line()), wordLiteralText(x.Hdoc), true
		}
	}
	return 0, "", false
}

func findHardcodedPath(text string) (string, bool) {
	if hit, ok := findHardcodedTildePath(text); ok {
		return hit, true
	}
	for _, re := range []*regexp.Regexp{macHomePathRe, winHomePathRe, privateTmpRe} {
		if m := re.FindString(text); m != "" {
			return m, true
		}
	}
	if m := linuxHomePathRe.FindStringSubmatch(text); len(m) >= 2 && m[1] != "linuxbrew" {
		return m[0], true
	}
	return "", false
}

func findHardcodedTildePath(text string) (string, bool) {
	for _, m := range tildePathRe.FindAllStringSubmatch(text, -1) {
		if len(m) < 2 {
			continue
		}
		rest := m[1]
		if rest == "..." || strings.HasPrefix(rest, "$") || strings.HasPrefix(rest, "<") || strings.HasPrefix(rest, "{") {
			continue
		}
		return m[0], true
	}
	return "", false
}

// --- 2. large-string-literal ---

func scanLargeStrings(sc *parsedScript) []RuleFinding {
	maxLines := 50
	if sc.isTest {
		maxLines = 63
	}
	out := make([]RuleFinding, 0)
	seenLine := make(map[int]bool)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		line, spanLines, ok := extractStringSpanLines(n)
		if !ok || spanLines < maxLines || seenLine[line] {
			return true
		}
		seenLine[line] = true
		out = append(out, RuleFinding{
			File:     sc.rel,
			Line:     line,
			Rule:     "large-string-literal",
			Severity: "error",
			Value:    spanLines,
			Message:  fmt.Sprintf("multiline string or heredoc spans %d lines (limit %d)", spanLines, maxLines),
			Source:   "shcheck:large-string-literal",
		})
		return true
	})
	return out
}

func extractStringSpanLines(n syntax.Node) (int, int, bool) {
	switch x := n.(type) {
	case *syntax.Redirect:
		if x.Hdoc != nil {
			start := int(x.Hdoc.Pos().Line())
			end := int(x.Hdoc.End().Line())
			return start, end - start + 1, true
		}
	case *syntax.SglQuoted:
		start := int(x.Pos().Line())
		end := int(x.End().Line())
		return start, end - start + 1, true
	case *syntax.DblQuoted:
		start := int(x.Pos().Line())
		end := int(x.End().Line())
		return start, end - start + 1, true
	}
	return 0, 0, false
}

// --- 3. mode-param ---

func scanModeParams(sc *parsedScript) []RuleFinding {
	funcs, _ := collectFileFuncs(sc.file)
	if len(funcs) == 0 {
		return nil
	}
	boolCallCounts := collectBoolLiteralCallCounts(sc.file)
	out := make([]RuleFinding, 0)
	for _, fd := range funcs {
		branched := findBranchedPositionalParams(fd.Body)
		for idx := range branched {
			count := boolCallCounts[fd.Name.Value][idx]
			if count == 0 {
				continue
			}
			sev := "advisory"
			if count >= 2 {
				sev = "error"
			}
			out = append(out, RuleFinding{
				File:     sc.rel,
				Line:     int(fd.Pos().Line()),
				Rule:     "mode-param",
				Severity: sev,
				Symbol:   fd.Name.Value,
				Value:    count,
				Message:  fmt.Sprintf("function %s branches on mode parameter $%d with %d literal boolean call site(s)", fd.Name.Value, idx, count),
				Source:   "shcheck:mode-param",
			})
		}
	}
	return out
}

func collectBoolLiteralCallCounts(file *syntax.File) map[string]map[int]int {
	counts := make(map[string]map[int]int)
	syntax.Walk(file, func(n syntax.Node) bool {
		call, ok := n.(*syntax.CallExpr)
		if !ok || len(call.Args) < 2 {
			return true
		}
		name := callCmdName(call)
		if name == "" {
			return true
		}
		for i := 1; i < len(call.Args); i++ {
			argVal := strings.ToLower(strings.TrimSpace(wordLiteralText(call.Args[i])))
			if !boolLiteralArgs[argVal] {
				continue
			}
			if counts[name] == nil {
				counts[name] = make(map[int]int)
			}
			counts[name][i]++
		}
		return true
	})
	return counts
}

func findBranchedPositionalParams(body syntax.Node) map[int]bool {
	out := make(map[int]bool)
	if body == nil {
		return out
	}
	syntax.Walk(body, func(n syntax.Node) bool {
		switch x := n.(type) {
		case *syntax.IfClause:
			for _, st := range x.Cond {
				collectPositionalRefs(st, out)
			}
		case *syntax.CaseClause:
			collectPositionalRefs(x.Word, out)
		}
		return true
	})
	return out
}

func collectPositionalRefs(node syntax.Node, out map[int]bool) {
	if node == nil {
		return
	}
	syntax.Walk(node, func(n syntax.Node) bool {
		pe, ok := n.(*syntax.ParamExp)
		if !ok || pe.Param == nil {
			return true
		}
		if idx, err := strconv.Atoi(pe.Param.Value); err == nil && idx > 0 {
			out[idx] = true
		}
		return true
	})
}

var readArgValueFlags = map[string]bool{
	"-d": true, "-i": true, "-n": true, "-N": true, "-p": true, "-t": true, "-u": true,
}

func countReadTargetVars(call *syntax.CallExpr) int {
	vars := 0
	skipNext := false
	for i := 1; i < len(call.Args); i++ {
		if skipNext {
			skipNext = false
			continue
		}
		tok := strings.TrimSpace(wordLiteralText(call.Args[i]))
		if tok == "--" {
			vars += len(call.Args) - i - 1
			break
		}
		if strings.HasPrefix(tok, "-") {
			if tok == "-a" || strings.HasPrefix(tok, "-a") {
				return 0
			}
			skipNext = readArgValueFlags[tok]
			continue
		}
		if tok != "" {
			vars++
		}
	}
	return vars
}

func findPrivateSubstCallee(redirs []*syntax.Redirect, privateFuncs map[string]bool) string {
	var found string
	for _, r := range redirs {
		if r == nil || (r.Op.String() != "<<<" && r.Op != syntax.RdrIn) {
			continue
		}
		syntax.Walk(r, func(n syntax.Node) bool {
			if found != "" || n == nil {
				return false
			}
			call, ok := n.(*syntax.CallExpr)
			if !ok {
				return true
			}
			name := callCmdName(call)
			if privateFuncs[name] {
				found = name
				return false
			}
			return true
		})
	}
	return found
}

func scanWideReturnTuples(sc *parsedScript) []RuleFinding {
	decls, _ := collectFileFuncs(sc.file)
	privateFuncs := make(map[string]bool)
	for _, fd := range decls {
		if strings.HasPrefix(fd.Name.Value, "_") {
			privateFuncs[fd.Name.Value] = true
		}
	}
	if len(privateFuncs) == 0 {
		return nil
	}
	out := make([]RuleFinding, 0)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		st, ok := n.(*syntax.Stmt)
		if !ok || len(st.Redirs) == 0 {
			return true
		}
		call, isCall := st.Cmd.(*syntax.CallExpr)
		if !isCall || callCmdName(call) != "read" {
			return true
		}
		vars := countReadTargetVars(call)
		if vars < 4 {
			return true
		}
		if callee := findPrivateSubstCallee(st.Redirs, privateFuncs); callee != "" {
			out = append(out, RuleFinding{
				File:     sc.rel,
				Line:     int(st.Pos().Line()),
				Rule:     "wide-return-tuple",
				Severity: "advisory",
				Symbol:   callee,
				Value:    vars,
				Message:  fmt.Sprintf("read unpacks %d positional fields from private helper %s (max 3); split into focused helpers or use scoped variables", vars, callee),
				Source:   "shcheck:wide-return-tuple",
			})
		}
		return true
	})
	return out
}

// --- 4. single-caller-leaf ---

func scanSingleCallerLeaves(sc *parsedScript) []RuleFinding {
	if sc.isSourced || isLibraryScript(sc) {
		return nil
	}
	funcs, _ := collectFileFuncs(sc.file)
	nameIdx := make(map[string]int, len(funcs))
	for i, fd := range funcs {
		nameIdx[fd.Name.Value] = i
	}
	callCounts := collectAllCalledFuncNames(sc.file, nameIdx)
	out := make([]RuleFinding, 0)
	for _, fd := range funcs {
		name := fd.Name.Value
		if isDeadPrivateExempt(name) || callCounts[name] != 1 {
			continue
		}
		lines := int(fd.End().Line()) - int(fd.Pos().Line()) + 1
		if lines <= 12 && calcNodeCyclomatic(fd.Body) <= 2 {
			out = append(out, RuleFinding{
				File:     sc.rel,
				Line:     int(fd.Pos().Line()),
				Rule:     "single-caller-leaf",
				Severity: "commit-hint",
				Symbol:   name,
				Value:    lines,
				Message:  fmt.Sprintf("private helper %s (%d lines) has only 1 caller; consider inlining", name, lines),
				Source:   "shcheck:single-caller-leaf",
			})
		}
	}
	return out
}

// --- 5. fragment-file & premature-file-split ---

func findFragmentAndSplitFindings(scripts []*parsedScript, opts cliOptions) []RuleFinding {
	cogByRel := make(map[string]int, len(scripts))
	callersByRel := make(map[string][]string)
	for _, sc := range scripts {
		if sc.file == nil || sc.isTest {
			continue
		}
		cogByRel[sc.rel] = calcScriptTotalCognitive(sc)
		recordScriptSourceCallers(sc, scripts, callersByRel)
	}
	out := make([]RuleFinding, 0)
	for _, sc := range scripts {
		if isSourcedHelper(sc) {
			out = append(out, evalHelperFileBudget(sc, cogByRel, callersByRel[sc.rel], opts)...)
		}
	}
	return out
}

func isSourcedHelper(sc *parsedScript) bool {
	return sc.file != nil && !sc.isTest && sc.isSourced && isLibraryScript(sc)
}

func evalHelperFileBudget(sc *parsedScript, cogByRel map[string]int, callers []string, opts cliOptions) []RuleFinding {
	out := make([]RuleFinding, 0, 2)
	cog := cogByRel[sc.rel]
	if cog < opts.minFileCog {
		out = append(out, RuleFinding{
			File:     sc.rel,
			Line:     1,
			Rule:     "fragment-file",
			Severity: "error",
			Value:    cog,
			Message:  fmt.Sprintf("sourced helper file %s has cognitive complexity %d (min %d)", sc.rel, cog, opts.minFileCog),
			Source:   "shcheck:fragment-file",
		})
	}
	if hasLowCogCallersOnly(callers, cogByRel, opts.splitFileCog) {
		out = append(out, RuleFinding{
			File:     sc.rel,
			Line:     1,
			Rule:     "premature-file-split",
			Severity: "error",
			Value:    cog,
			Message:  fmt.Sprintf("sourced helper file %s split while all callers are below cognitive budget %d", sc.rel, opts.splitFileCog),
			Source:   "shcheck:premature-file-split",
		})
	}
	return out
}

func calcScriptTotalCognitive(sc *parsedScript) int {
	total := 0
	for _, st := range sc.file.Stmts {
		if fd, ok := st.Cmd.(*syntax.FuncDecl); ok {
			total += calcNodeCognitive(fd.Body)
			continue
		}
		total += calcNodeCognitive(st)
	}
	return total
}

func recordScriptSourceCallers(caller *parsedScript, scripts []*parsedScript, out map[string][]string) {
	for _, st := range caller.file.Stmts {
		syntax.Walk(st, func(n syntax.Node) bool {
			raw, ok := extractSourceArg(n)
			if ok {
				matchSourceTargets(caller.rel, raw, scripts, out)
			}
			return true
		})
	}
}

func matchSourceTargets(callerRel, raw string, scripts []*parsedScript, out map[string][]string) {
	for _, target := range scripts {
		if target.rel == callerRel {
			continue
		}
		if sourcePathMatchesRel(raw, target.rel) {
			out[target.rel] = append(out[target.rel], callerRel)
		}
	}
}

func sourcePathMatchesRel(raw, rel string) bool {
	if raw == rel || strings.HasSuffix(raw, "/"+rel) {
		return true
	}
	parts := strings.Split(rel, "/")
	base := parts[len(parts)-1]
	return raw == base || strings.HasSuffix(raw, "/"+base)
}

func hasLowCogCallersOnly(callers []string, cogByRel map[string]int, limit int) bool {
	if len(callers) == 0 {
		return false
	}
	for _, c := range callers {
		if cogByRel[c] >= limit {
			return false
		}
	}
	return true
}

// --- 6. missing-strict-shell ---

func scanMissingStrictShell(sc *parsedScript) []RuleFinding {
	if sc.isSourced || isLibraryScript(sc) || countProductionLines(sc.src) <= 10 {
		return nil
	}
	hasE, hasU, hasPipefail := detectStrictSetFlags(sc.file)
	if sc.dialect == syntax.LangPOSIX {
		if hasE && hasU {
			return nil
		}
		return []RuleFinding{{
			File:     sc.rel,
			Line:     1,
			Rule:     "missing-strict-shell",
			Severity: "error",
			Message:  "POSIX script missing strict flags (set -eu)",
			Source:   "shcheck:missing-strict-shell",
		}}
	}
	if hasE && hasU && hasPipefail {
		return nil
	}
	return []RuleFinding{{
		File:     sc.rel,
		Line:     1,
		Rule:     "missing-strict-shell",
		Severity: "error",
		Message:  "shell script missing strict error flags (set -euo pipefail)",
		Source:   "shcheck:missing-strict-shell",
	}}
}

func detectStrictSetFlags(file *syntax.File) (bool, bool, bool) {
	hasE, hasU, hasPipefail := false, false, false
	for _, st := range file.Stmts {
		call, ok := st.Cmd.(*syntax.CallExpr)
		if !ok || callCmdName(call) != "set" {
			continue
		}
		e, u, pf := parseSetStrictArgs(call.Args[1:])
		hasE = hasE || e
		hasU = hasU || u
		hasPipefail = hasPipefail || pf
	}
	return hasE, hasU, hasPipefail
}

func parseSetStrictArgs(args []*syntax.Word) (bool, bool, bool) {
	hasE, hasU, hasPipefail := false, false, false
	for i := 0; i < len(args); i++ {
		tok := wordLiteralText(args[i])
		next := ""
		if i+1 < len(args) {
			next = wordLiteralText(args[i+1])
		}
		e, u, pf, consumedNext := evalSetFlagToken(tok, next)
		hasE = hasE || e
		hasU = hasU || u
		hasPipefail = hasPipefail || pf
		if consumedNext {
			i++
		}
	}
	return hasE, hasU, hasPipefail
}

func evalSetFlagToken(tok, next string) (bool, bool, bool, bool) {
	if tok == "-o" {
		return next == "errexit", next == "nounset", next == "pipefail", next != ""
	}
	if !strings.HasPrefix(tok, "-") || strings.HasPrefix(tok, "--") {
		return false, false, false, false
	}
	hasE := strings.ContainsRune(tok, 'e')
	hasU := strings.ContainsRune(tok, 'u')
	if strings.ContainsRune(tok, 'o') && next == "pipefail" {
		return hasE, hasU, true, true
	}
	return hasE, hasU, false, false
}

// --- 7. inline-script-blob ---

func scanInlineScriptBlobs(sc *parsedScript) []RuleFinding {
	out := make([]RuleFinding, 0)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		st, ok := n.(*syntax.Stmt)
		if !ok || st.Cmd == nil {
			return true
		}
		call, ok := st.Cmd.(*syntax.CallExpr)
		if !ok || len(call.Args) == 0 {
			return true
		}
		cmd := callCmdName(call)
		codeFlag, isInterp := inlineInterpreters[cmd]
		if !isInterp {
			return true
		}
		if lines := inlineCodeArgLines(call.Args[1:], codeFlag); lines >= 3 {
			out = append(out, RuleFinding{
				File:     sc.rel,
				Line:     int(call.Pos().Line()),
				Rule:     "inline-script-blob",
				Severity: "error",
				Symbol:   cmd,
				Value:    lines,
				Message:  fmt.Sprintf("inline %s %s script spans %d lines; extract to a dedicated file", cmd, codeFlag, lines),
				Source:   "shcheck:inline-script-blob",
			})
			return true
		}
		if lines := heredocMaxLines(st.Redirs); lines >= 10 {
			out = append(out, RuleFinding{
				File:     sc.rel,
				Line:     int(call.Pos().Line()),
				Rule:     "inline-script-blob",
				Severity: "error",
				Symbol:   cmd,
				Value:    lines,
				Message:  fmt.Sprintf("%s fed a %d-line inline heredoc; extract to a dedicated file", cmd, lines),
				Source:   "shcheck:inline-script-blob",
			})
		}
		return true
	})
	return out
}

func inlineCodeArgLines(args []*syntax.Word, flagName string) int {
	flagChar := strings.TrimPrefix(flagName, "-")
	for i := 0; i < len(args)-1; i++ {
		tok := wordLiteralText(args[i])
		if tok == flagName || (strings.HasPrefix(tok, "-") && !strings.HasPrefix(tok, "--") && strings.HasSuffix(tok, flagChar)) {
			code := wordLiteralText(args[i+1])
			return strings.Count(code, "\n") + 1
		}
	}
	return 0
}

func heredocMaxLines(redirs []*syntax.Redirect) int {
	best := 0
	for _, r := range redirs {
		if r.Hdoc == nil {
			continue
		}
		lines := int(r.Hdoc.End().Line()) - int(r.Hdoc.Pos().Line()) + 1
		if lines > best {
			best = lines
		}
	}
	return best
}

// --- 8. unsafe-rm-or-eval ---

func scanUnsafeRmOrEval(sc *parsedScript) []RuleFinding {
	out := make([]RuleFinding, 0)
	guardedVars := collectNonEmptyGuardedVars(sc.file)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		if f, hit := evalUnsafeNode(sc.rel, n, guardedVars); hit {
			out = append(out, f)
		}
		return true
	})
	return out
}

func evalUnsafeNode(rel string, n syntax.Node, guardedVars map[string]bool) (RuleFinding, bool) {
	if bc, ok := n.(*syntax.BinaryCmd); ok {
		return checkCurlPipeToShell(rel, bc)
	}
	call, ok := n.(*syntax.CallExpr)
	if !ok || len(call.Args) == 0 {
		return RuleFinding{}, false
	}
	switch callCmdName(call) {
	case "eval":
		return checkUnsafeEval(rel, call)
	case "rm":
		return checkUnsafeRm(rel, call, guardedVars)
	}
	return RuleFinding{}, false
}

func checkCurlPipeToShell(rel string, bc *syntax.BinaryCmd) (RuleFinding, bool) {
	if bc.Op != syntax.Pipe && bc.Op != syntax.PipeAll {
		return RuleFinding{}, false
	}
	leftCmd := rightmostPipeCmd(bc.X)
	rightCmd := leftmostPipeCmd(bc.Y)
	if (leftCmd == "curl" || leftCmd == "wget") && (rightCmd == "sh" || rightCmd == "bash") {
		return RuleFinding{
			File:     rel,
			Line:     int(bc.OpPos.Line()),
			Rule:     "unsafe-rm-or-eval",
			Severity: "error",
			Symbol:   leftCmd + "|" + rightCmd,
			Message:  fmt.Sprintf("piping %s output directly into %s executes unverified remote code", leftCmd, rightCmd),
			Source:   "shcheck:unsafe-rm-or-eval",
		}, true
	}
	return RuleFinding{}, false
}

func rightmostPipeCmd(st *syntax.Stmt) string {
	if st == nil || st.Cmd == nil {
		return ""
	}
	if bc, ok := st.Cmd.(*syntax.BinaryCmd); ok && (bc.Op == syntax.Pipe || bc.Op == syntax.PipeAll) {
		return rightmostPipeCmd(bc.Y)
	}
	if call, ok := st.Cmd.(*syntax.CallExpr); ok {
		return callCmdName(call)
	}
	return ""
}

func leftmostPipeCmd(st *syntax.Stmt) string {
	if st == nil || st.Cmd == nil {
		return ""
	}
	if bc, ok := st.Cmd.(*syntax.BinaryCmd); ok && (bc.Op == syntax.Pipe || bc.Op == syntax.PipeAll) {
		return leftmostPipeCmd(bc.X)
	}
	if call, ok := st.Cmd.(*syntax.CallExpr); ok {
		cmd := callCmdName(call)
		if cmd == "env" && len(call.Args) >= 2 {
			return wordLiteralText(call.Args[1])
		}
		return cmd
	}
	return ""
}

func checkUnsafeEval(rel string, call *syntax.CallExpr) (RuleFinding, bool) {
	if len(call.Args) < 2 {
		return RuleFinding{}, false
	}
	full := printNode(call)
	if isExemptEvalCall(full) {
		return RuleFinding{}, false
	}
	hasDynamic := false
	for _, arg := range call.Args[1:] {
		syntax.Walk(arg, func(n syntax.Node) bool {
			switch n.(type) {
			case *syntax.ParamExp, *syntax.CmdSubst:
				hasDynamic = true
				return false
			}
			return true
		})
	}
	if !hasDynamic {
		return RuleFinding{}, false
	}
	return RuleFinding{
		File:     rel,
		Line:     int(call.Pos().Line()),
		Rule:     "unsafe-rm-or-eval",
		Severity: "error",
		Symbol:   "eval",
		Message:  "eval called with dynamic variable or command expansion",
		Source:   "shcheck:unsafe-rm-or-eval",
	}, true
}

func isExemptEvalCall(text string) bool {
	return strings.Contains(text, "ssh-agent") ||
		strings.Contains(text, "brew shellenv") ||
		strings.Contains(text, "direnv")
}

func isSafeConstantAssign(as *syntax.Assign) bool {
	if as.Name == nil || as.Value == nil || wordHasExpansion(as.Value) {
		return false
	}
	lit := strings.TrimSpace(wordLiteralText(as.Value))
	return lit != "" && lit != "/"
}

func wordHasExpansion(w *syntax.Word) bool {
	found := false
	syntax.Walk(w, func(n syntax.Node) bool {
		switch n.(type) {
		case *syntax.ParamExp, *syntax.CmdSubst, *syntax.ArithmExp:
			found = true
			return false
		}
		return true
	})
	return found
}

func recordAssignSafety(as *syntax.Assign, safeConst, unsafeAssign map[string]bool) {
	if as.Name == nil {
		return
	}
	if isSafeConstantAssign(as) {
		safeConst[as.Name.Value] = true
	} else {
		unsafeAssign[as.Name.Value] = true
	}
}

func collectNonEmptyGuardedVars(file *syntax.File) map[string]bool {
	out := make(map[string]bool)
	safeConst := make(map[string]bool)
	unsafeAssign := make(map[string]bool)
	syntax.Walk(file, func(n syntax.Node) bool {
		if as, ok := n.(*syntax.Assign); ok {
			recordAssignSafety(as, safeConst, unsafeAssign)
		}
		if ut, ok := n.(*syntax.UnaryTest); ok && ut.Op == syntax.TsNempStr {
			collectParamNamesInNode(ut.X, out)
		}
		if call, ok := n.(*syntax.CallExpr); ok && (callCmdName(call) == "[" || callCmdName(call) == "test") {
			collectBracketNonEmptyVars(call.Args, out)
		}
		return true
	})
	for name := range safeConst {
		if !unsafeAssign[name] {
			out[name] = true
		}
	}
	return out
}

func collectBracketNonEmptyVars(args []*syntax.Word, out map[string]bool) {
	for i := 1; i+1 < len(args); i++ {
		if wordLiteralText(args[i]) == "-n" {
			collectParamNamesInNode(args[i+1], out)
		}
	}
}

func collectParamNamesInNode(node syntax.Node, out map[string]bool) {
	syntax.Walk(node, func(n syntax.Node) bool {
		if pe, ok := n.(*syntax.ParamExp); ok && pe.Param != nil {
			out[pe.Param.Value] = true
		}
		return true
	})
}

func checkUnsafeRm(rel string, call *syntax.CallExpr, guarded map[string]bool) (RuleFinding, bool) {
	hasR, hasF, targets := parseRmArgs(call.Args[1:])
	if !hasR || !hasF {
		return RuleFinding{}, false
	}
	for _, target := range targets {
		if isDangerousRmTarget(target, guarded) {
			return RuleFinding{
				File:     rel,
				Line:     int(call.Pos().Line()),
				Rule:     "unsafe-rm-or-eval",
				Severity: "error",
				Symbol:   "rm",
				Message:  fmt.Sprintf("unsafe rm -rf target %s without :? guard or -n check", printNode(target)),
				Source:   "shcheck:unsafe-rm-or-eval",
			}, true
		}
	}
	return RuleFinding{}, false
}

func parseRmArgs(args []*syntax.Word) (bool, bool, []*syntax.Word) {
	hasR, hasF := false, false
	targets := make([]*syntax.Word, 0)
	endFlags := false
	for _, arg := range args {
		txt := wordLiteralText(arg)
		if !endFlags && txt == "--" {
			endFlags = true
			continue
		}
		if !endFlags && strings.HasPrefix(txt, "-") && len(txt) > 1 {
			r, f := parseRmFlag(txt)
			hasR = hasR || r
			hasF = hasF || f
			continue
		}
		targets = append(targets, arg)
	}
	return hasR, hasF, targets
}

func parseRmFlag(txt string) (bool, bool) {
	if txt == "--recursive" {
		return true, false
	}
	if txt == "--force" {
		return false, true
	}
	if strings.HasPrefix(txt, "--") {
		return false, false
	}
	return strings.ContainsAny(txt[1:], "rR"), strings.ContainsRune(txt[1:], 'f')
}

func isDangerousRmTarget(w *syntax.Word, guarded map[string]bool) bool {
	raw := strings.TrimSpace(printNode(w))
	if raw == "/" || raw == `"/"` || raw == `'/'` {
		return true
	}
	pe, ok := extractBareVarTarget(w)
	if !ok || pe.Param == nil {
		return false
	}
	if pe.Exp != nil && (pe.Exp.Op == syntax.ErrorUnset || pe.Exp.Op == syntax.ErrorUnsetOrNull) {
		return false
	}
	return !guarded[pe.Param.Value]
}

func isRootWipeSuffix(val string) bool {
	return val == "/" || val == "/*"
}

func unwrapSingleParamExp(part syntax.WordPart) (*syntax.ParamExp, bool) {
	if pe, ok := part.(*syntax.ParamExp); ok {
		return pe, true
	}
	if dq, ok := part.(*syntax.DblQuoted); ok && len(dq.Parts) == 1 {
		pe, isPe := dq.Parts[0].(*syntax.ParamExp)
		return pe, isPe
	}
	return nil, false
}

func extractBareVarTarget(w *syntax.Word) (*syntax.ParamExp, bool) {
	parts := w.Parts
	if len(parts) == 1 {
		if dq, ok := parts[0].(*syntax.DblQuoted); ok {
			parts = dq.Parts
		}
	}
	if len(parts) == 1 {
		return unwrapSingleParamExp(parts[0])
	}
	if len(parts) == 2 {
		pe, ok := unwrapSingleParamExp(parts[0])
		lit, isLit := parts[1].(*syntax.Lit)
		if ok && isLit && isRootWipeSuffix(lit.Value) {
			return pe, true
		}
	}
	return nil, false
}

// --- 9. unscoped-func-var ---

func collectFuncReadsAndWrites(body syntax.Node) (map[string]bool, map[string]bool) {
	reads := make(map[string]bool)
	writes := make(map[string]bool)
	syntax.Walk(body, func(n syntax.Node) bool {
		if wName, _ := extractFuncVarWrite(n); wName != "" {
			writes[wName] = true
		}
		if pe, ok := n.(*syntax.ParamExp); ok && pe.Param != nil {
			reads[pe.Param.Value] = true
		}
		return true
	})
	return reads, writes
}

func collectCrossFuncSharedVars(funcs []*syntax.FuncDecl) map[string]bool {
	shared := make(map[string]bool)
	for _, fd := range funcs {
		locals := collectFuncLocalDecls(fd.Body)
		reads, writes := collectFuncReadsAndWrites(fd.Body)
		for v := range reads {
			if !locals[v] && !writes[v] {
				shared[v] = true
			}
		}
	}
	return shared
}

func scanUnscopedFuncVars(sc *parsedScript) []RuleFinding {
	funcs, topStmts := collectFileFuncs(sc.file)
	if len(funcs) == 0 {
		return nil
	}
	exemptVars := collectTopLevelVarRefs(topStmts)
	for v := range collectCrossFuncSharedVars(funcs) {
		exemptVars[v] = true
	}
	out := make([]RuleFinding, 0)
	for _, fd := range funcs {
		name := fd.Name.Value
		if unscopedExemptFuncs[name] || strings.HasPrefix(name, "init") {
			continue
		}
		out = append(out, checkFuncUnscopedVars(sc.rel, fd, exemptVars)...)
	}
	return out
}

func collectTopLevelVarRefs(topStmts []*syntax.Stmt) map[string]bool {
	vars := make(map[string]bool)
	for _, st := range topStmts {
		syntax.Walk(st, func(n syntax.Node) bool {
			switch x := n.(type) {
			case *syntax.Assign:
				if x.Name != nil {
					vars[x.Name.Value] = true
				}
			case *syntax.ParamExp:
				if x.Param != nil {
					vars[x.Param.Value] = true
				}
			}
			return true
		})
	}
	return vars
}

func collectReadBeforeWriteVars(body syntax.Node) map[string]bool {
	firstRead := make(map[string]uint)
	firstWrite := make(map[string]uint)
	syntax.Walk(body, func(n syntax.Node) bool {
		if n == nil {
			return true
		}
		if _, isDecl := n.(*syntax.DeclClause); isDecl {
			return true
		}
		if wName, _ := extractFuncVarWrite(n); wName != "" {
			recordFirstOffset(firstWrite, wName, n.Pos().Offset())
		}
		if pe, ok := n.(*syntax.ParamExp); ok && pe.Param != nil {
			recordFirstOffset(firstRead, pe.Param.Value, pe.Pos().Offset())
		}
		return true
	})
	out := make(map[string]bool)
	for v, rOff := range firstRead {
		if wOff, hasW := firstWrite[v]; hasW && rOff < wOff {
			out[v] = true
		}
	}
	return out
}

func recordFirstOffset(table map[string]uint, key string, off uint) {
	if _, exists := table[key]; !exists {
		table[key] = off
	}
}

func checkFuncUnscopedVars(rel string, fd *syntax.FuncDecl, topVars map[string]bool) []RuleFinding {
	locals := collectFuncLocalDecls(fd.Body)
	readFirst := collectReadBeforeWriteVars(fd.Body)
	reported := make(map[string]bool)
	out := make([]RuleFinding, 0)
	syntax.Walk(fd.Body, func(n syntax.Node) bool {
		if _, isDecl := n.(*syntax.DeclClause); isDecl {
			return false
		}
		varName, line := extractFuncVarWrite(n)
		if varName == "" || !isLowerVarName(varName) || locals[varName] || topVars[varName] || readFirst[varName] || reported[varName] {
			return true
		}
		reported[varName] = true
		out = append(out, RuleFinding{
			File:     rel,
			Line:     line,
			Rule:     "unscoped-func-var",
			Severity: "error",
			Symbol:   fd.Name.Value + ":" + varName,
			Message:  fmt.Sprintf("variable %q assigned in function %s without local declaration", varName, fd.Name.Value),
			Source:   "shcheck:unscoped-func-var",
		})
		return true
	})
	return out
}

func collectFuncLocalDecls(body syntax.Node) map[string]bool {
	locals := make(map[string]bool)
	syntax.Walk(body, func(n syntax.Node) bool {
		dc, ok := n.(*syntax.DeclClause)
		if !ok || dc.Variant == nil {
			return true
		}
		v := dc.Variant.Value
		if v != "local" && v != "declare" && v != "typeset" && v != "readonly" {
			return true
		}
		for _, a := range dc.Args {
			if a.Name != nil {
				locals[a.Name.Value] = true
			}
		}
		return true
	})
	return locals
}

func extractFuncVarWrite(n syntax.Node) (string, int) {
	switch x := n.(type) {
	case *syntax.Assign:
		if x.Name != nil && !x.Naked {
			return x.Name.Value, int(x.Pos().Line())
		}
	case *syntax.WordIter:
		if x.Name != nil {
			return x.Name.Value, int(x.Pos().Line())
		}
	}
	return "", 0
}

func isLowerVarName(name string) bool {
	if name == "" || name == "_" {
		return false
	}
	hasLower := false
	for _, r := range name {
		if r >= 'A' && r <= 'Z' {
			return false
		}
		if r >= 'a' && r <= 'z' {
			hasLower = true
		}
	}
	return hasLower
}

// --- 10. curl-without-fail ---

func scanCurlWithoutFail(sc *parsedScript) []RuleFinding {
	out := make([]RuleFinding, 0)
	seenLine := make(map[int]bool)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		if bc, ok := n.(*syntax.BinaryCmd); ok && (bc.Op == syntax.Pipe || bc.Op == syntax.PipeAll) {
			checkCurlPipe(sc.rel, bc, seenLine, &out)
			return true
		}
		call, ok := n.(*syntax.CallExpr)
		if !ok || callCmdName(call) != "curl" {
			return true
		}
		line := int(call.Pos().Line())
		if seenLine[line] {
			return true
		}
		if curlWritesOutput(call.Args[1:]) && !curlHasFailOrStatusCheck(call.Args[1:]) {
			seenLine[line] = true
			out = append(out, RuleFinding{
				File:     sc.rel,
				Line:     line,
				Rule:     "curl-without-fail",
				Severity: "error",
				Symbol:   "curl",
				Message:  "curl writes output without -f/--fail/--fail-with-body or http_code check",
				Source:   "shcheck:curl-without-fail",
			})
		}
		return true
	})
	return out
}

func checkCurlPipe(rel string, bc *syntax.BinaryCmd, seenLine map[int]bool, out *[]RuleFinding) {
	sink := leftmostPipeCmd(bc.Y)
	if !curlPipeSinks[sink] {
		return
	}
	call := rightmostCallExpr(bc.X)
	if call == nil || callCmdName(call) != "curl" {
		return
	}
	line := int(call.Pos().Line())
	if seenLine[line] || curlHasFailOrStatusCheck(call.Args[1:]) {
		return
	}
	seenLine[line] = true
	*out = append(*out, RuleFinding{
		File:     rel,
		Line:     line,
		Rule:     "curl-without-fail",
		Severity: "error",
		Symbol:   "curl|" + sink,
		Message:  fmt.Sprintf("curl piped into %s without -f/--fail/--fail-with-body", sink),
		Source:   "shcheck:curl-without-fail",
	})
}

func rightmostCallExpr(st *syntax.Stmt) *syntax.CallExpr {
	if st == nil || st.Cmd == nil {
		return nil
	}
	if bc, ok := st.Cmd.(*syntax.BinaryCmd); ok && (bc.Op == syntax.Pipe || bc.Op == syntax.PipeAll) {
		return rightmostCallExpr(bc.Y)
	}
	if call, ok := st.Cmd.(*syntax.CallExpr); ok {
		return call
	}
	return nil
}

func curlWritesOutput(args []*syntax.Word) bool {
	for _, arg := range args {
		txt := wordLiteralText(arg)
		if txt == "-o" || txt == "--output" || txt == "-O" || txt == "--remote-name" {
			return true
		}
		if strings.HasPrefix(txt, "--output=") {
			return true
		}
		if strings.HasPrefix(txt, "-") && !strings.HasPrefix(txt, "--") && strings.ContainsAny(txt[1:], "oO") {
			return true
		}
	}
	return false
}

func curlHasFailOrStatusCheck(args []*syntax.Word) bool {
	for i, arg := range args {
		txt := wordLiteralText(arg)
		if isCurlFailFlag(txt) {
			return true
		}
		next := ""
		if i+1 < len(args) {
			next = wordLiteralText(args[i+1])
		}
		if isCurlStatusWriteOut(txt, next) {
			return true
		}
	}
	return false
}

func isCurlFailFlag(txt string) bool {
	if txt == "-f" || txt == "--fail" || txt == "--fail-with-body" {
		return true
	}
	return strings.HasPrefix(txt, "-") && !strings.HasPrefix(txt, "--") && strings.ContainsRune(txt[1:], 'f')
}

func isCurlStatusWriteOut(txt, next string) bool {
	if (txt == "-w" || txt == "--write-out") && strings.Contains(next, "http_code") {
		return true
	}
	return strings.HasPrefix(txt, "--write-out=") && strings.Contains(txt, "http_code")
}

// --- 11. infinite-poll-loop ---

func condHasExternalProbe(cond []*syntax.Stmt) bool {
	found := false
	for _, st := range cond {
		syntax.Walk(st, func(n syntax.Node) bool {
			if call, ok := n.(*syntax.CallExpr); ok && externalPollProbes[callCmdName(call)] {
				found = true
				return false
			}
			return true
		})
	}
	return found
}

func scanInfinitePollLoops(sc *parsedScript) []RuleFinding {
	out := make([]RuleFinding, 0)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		wc, ok := n.(*syntax.WhileClause)
		if !ok {
			return true
		}
		if !loopBodyHasSleep(wc.Do) || loopBodyHasExitOrUpdate(wc.Do) {
			return true
		}
		sev := "advisory"
		msg := "while/until loop with sleep has no break/return/exit or counter update"
		if !isAlwaysTrueCond(wc.Cond) && condHasExternalProbe(wc.Cond) {
			sev = "error"
			msg = "external probe polling loop with sleep has no timeout counter or exit condition"
		}
		out = append(out, RuleFinding{
			File:     sc.rel,
			Line:     int(wc.WhilePos.Line()),
			Rule:     "infinite-poll-loop",
			Severity: sev,
			Message:  msg,
			Source:   "shcheck:infinite-poll-loop",
		})
		return true
	})
	return out
}

func loopBodyHasSleep(stmts []*syntax.Stmt) bool {
	found := false
	for _, st := range stmts {
		syntax.Walk(st, func(n syntax.Node) bool {
			if call, ok := n.(*syntax.CallExpr); ok && callCmdName(call) == "sleep" {
				found = true
				return false
			}
			return true
		})
	}
	return found
}

func loopBodyHasExitOrUpdate(stmts []*syntax.Stmt) bool {
	found := false
	for _, st := range stmts {
		syntax.Walk(st, func(n syntax.Node) bool {
			switch x := n.(type) {
			case *syntax.CallExpr:
				cmd := callCmdName(x)
				if cmd == "break" || cmd == "return" || cmd == "exit" || cmd == "let" {
					found = true
					return false
				}
			case *syntax.Assign, *syntax.ArithmCmd:
				found = true
				return false
			}
			return true
		})
	}
	return found
}

func isAlwaysTrueCond(cond []*syntax.Stmt) bool {
	if len(cond) != 1 || cond[0].Negated {
		return false
	}
	call, ok := cond[0].Cmd.(*syntax.CallExpr)
	if !ok {
		return false
	}
	cmd := callCmdName(call)
	return cmd == "true" || cmd == ":"
}

// --- 12. relative-source-path ---

func scanRelativeSourcePaths(sc *parsedScript) []RuleFinding {
	out := make([]RuleFinding, 0)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		call, ok := n.(*syntax.CallExpr)
		if !ok || len(call.Args) < 2 {
			return true
		}
		cmd := callCmdName(call)
		if cmd != "source" && cmd != "." {
			return true
		}
		raw := strings.Trim(printNode(call.Args[1]), `"'`)
		if raw == "" || hasAnchoredSourcePrefix(raw) {
			return true
		}
		out = append(out, RuleFinding{
			File:     sc.rel,
			Line:     int(call.Pos().Line()),
			Rule:     "relative-source-path",
			Severity: "error",
			Symbol:   raw,
			Message:  fmt.Sprintf("relative source path %q depends on caller working directory; anchor with $SCRIPT_DIR or absolute path", raw),
			Source:   "shcheck:relative-source-path",
		})
		return true
	})
	return out
}

func hasAnchoredSourcePrefix(raw string) bool {
	if strings.HasPrefix(raw, "/") {
		return true
	}
	if strings.HasPrefix(raw, "$PWD") || strings.HasPrefix(raw, "${PWD") {
		return false
	}
	return strings.HasPrefix(raw, "$")
}

// --- 13. unguarded-xtrace ---

func scanUnguardedXtrace(sc *parsedScript) []RuleFinding {
	out := make([]RuleFinding, 0)
	for _, st := range sc.file.Stmts {
		call, ok := st.Cmd.(*syntax.CallExpr)
		if !ok || callCmdName(call) != "set" {
			continue
		}
		if hasXtraceFlag(call.Args[1:]) {
			out = append(out, RuleFinding{
				File:     sc.rel,
				Line:     int(call.Pos().Line()),
				Rule:     "unguarded-xtrace",
				Severity: "advisory",
				Symbol:   "set -x",
				Message:  "unconditional top-level set -x / set -o xtrace leaks trace output",
				Source:   "shcheck:unguarded-xtrace",
			})
		}
	}
	return out
}

func hasXtraceFlag(args []*syntax.Word) bool {
	for i := 0; i < len(args); i++ {
		tok := wordLiteralText(args[i])
		if tok == "-o" && i+1 < len(args) && wordLiteralText(args[i+1]) == "xtrace" {
			return true
		}
		if strings.HasPrefix(tok, "-") && !strings.HasPrefix(tok, "--") && strings.ContainsRune(tok[1:], 'x') {
			return true
		}
	}
	return false
}

// --- 14. untracked-temp-path ---

func scanUntrackedTempPaths(sc *parsedScript) []RuleFinding {
	out := make([]RuleFinding, 0)
	hasExitTrap := scriptHasExitTrap(sc.file)
	seenLine := make(map[int]bool)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		if !hasExitTrap {
			if line, ok := checkUntrackedMktempAssign(n); ok && !seenLine[line] {
				seenLine[line] = true
				out = append(out, RuleFinding{
					File:     sc.rel,
					Line:     line,
					Rule:     "untracked-temp-path",
					Severity: "advisory",
					Symbol:   "mktemp",
					Message:  "mktemp created without a trap ... EXIT cleanup handler",
					Source:   "shcheck:untracked-temp-path",
				})
			}
		}
		if line, target, ok := checkFixedTmpWrite(n); ok && !seenLine[line] {
			seenLine[line] = true
			out = append(out, RuleFinding{
				File:     sc.rel,
				Line:     line,
				Rule:     "untracked-temp-path",
				Severity: "advisory",
				Symbol:   target,
				Message:  fmt.Sprintf("hardcoded temp path %q; use mktemp with trap EXIT", target),
				Source:   "shcheck:untracked-temp-path",
			})
		}
		return true
	})
	return out
}

func scriptHasExitTrap(file *syntax.File) bool {
	found := false
	syntax.Walk(file, func(n syntax.Node) bool {
		call, ok := n.(*syntax.CallExpr)
		if !ok || callCmdName(call) != "trap" {
			return true
		}
		for _, arg := range call.Args[2:] {
			sig := strings.ToUpper(wordLiteralText(arg))
			if sig == "EXIT" || sig == "0" {
				found = true
				return false
			}
		}
		return true
	})
	return found
}

func checkUntrackedMktempAssign(n syntax.Node) (int, bool) {
	a, ok := n.(*syntax.Assign)
	if !ok || a.Value == nil {
		return 0, false
	}
	found := false
	syntax.Walk(a.Value, func(sub syntax.Node) bool {
		if call, ok := sub.(*syntax.CallExpr); ok && callCmdName(call) == "mktemp" {
			found = true
			return false
		}
		return true
	})
	return int(a.Pos().Line()), found
}

func checkFixedTmpWrite(n syntax.Node) (int, string, bool) {
	if r, ok := n.(*syntax.Redirect); ok && r.Word != nil && isOutputRedir(r.Op) {
		txt := wordLiteralText(r.Word)
		if fixedTmpPathRe.MatchString(txt) {
			return int(r.OpPos.Line()), txt, true
		}
	}
	call, ok := n.(*syntax.CallExpr)
	if !ok || len(call.Args) < 2 {
		return 0, "", false
	}
	return checkFixedTmpCmdArgs(call)
}

func checkFixedTmpCmdArgs(call *syntax.CallExpr) (int, string, bool) {
	cmd := callCmdName(call)
	if cmd != "mkdir" && cmd != "touch" && cmd != "tee" {
		return 0, "", false
	}
	for _, arg := range call.Args[1:] {
		txt := wordLiteralText(arg)
		if fixedTmpPathRe.MatchString(txt) {
			return int(call.Pos().Line()), txt, true
		}
	}
	return 0, "", false
}

func isOutputRedir(op syntax.RedirOperator) bool {
	return op == syntax.RdrOut || op == syntax.AppOut || op == syntax.RdrAll || op == syntax.AppAll || op == syntax.RdrClob
}

// --- 15. swallowed-error ---

func scanSwallowedErrors(sc *parsedScript) []RuleFinding {
	out := make([]RuleFinding, 0)
	syntax.Walk(sc.file, func(n syntax.Node) bool {
		bc, ok := n.(*syntax.BinaryCmd)
		if !ok || bc.Op != syntax.OrStmt {
			return true
		}
		if !isPipeStmt(bc.X) || !isNoOpSuccessStmt(bc.Y) {
			return true
		}
		line := int(bc.OpPos.Line())
		if hasLineOrPrevComment(sc.lines, line) {
			return true
		}
		out = append(out, RuleFinding{
			File:     sc.rel,
			Line:     line,
			Rule:     "swallowed-error",
			Severity: "advisory",
			Message:  "multi-command pipeline swallows errors with || true / || : without explanatory comment",
			Source:   "shcheck:swallowed-error",
		})
		return true
	})
	return out
}

func isPipeStmt(st *syntax.Stmt) bool {
	if st == nil || st.Cmd == nil {
		return false
	}
	bc, ok := st.Cmd.(*syntax.BinaryCmd)
	return ok && (bc.Op == syntax.Pipe || bc.Op == syntax.PipeAll)
}

func isNoOpSuccessStmt(st *syntax.Stmt) bool {
	if st == nil || st.Cmd == nil {
		return false
	}
	call, ok := st.Cmd.(*syntax.CallExpr)
	if !ok {
		return false
	}
	cmd := callCmdName(call)
	return cmd == "true" || cmd == ":"
}

func hasLineOrPrevComment(lines []string, lineNum int) bool {
	idx := lineNum - 1
	if idx >= 0 && idx < len(lines) && strings.Contains(lines[idx], "#") {
		return true
	}
	if idx-1 >= 0 && idx-1 < len(lines) && strings.HasPrefix(strings.TrimSpace(lines[idx-1]), "#") {
		return true
	}
	return false
}
