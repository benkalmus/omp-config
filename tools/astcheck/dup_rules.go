package main

import (
	"bytes"
	"fmt"
	"go/ast"
	"go/printer"
	"go/token"
	"go/types"
	"math"
	"path/filepath"
	"sort"
	"strings"
)

type dupOptions struct {
	checkInterfaces  bool
	checkConfigs     bool
	ifaceExcludeDirs []string
	minFileCog       int
	splitFileCog     int
	baseFileStats    map[string]FileStat
}

var dupStdlibNoise = map[string]bool{
	"len": true, "cap": true, "append": true, "make": true, "new": true, "delete": true,
	"copy": true, "close": true, "panic": true, "recover": true, "min": true, "max": true,
	"fmt.Errorf": true, "fmt.Sprintf": true, "errors.New": true, "errors.Join": true,
	"errors.Is": true, "errors.As": true, "strings.TrimSpace": true, "strings.Join": true,
	"strings.HasPrefix": true, "strings.HasSuffix": true, "strings.Contains": true,
	"strings.ToLower": true, "strings.ToUpper": true, "strings.Split": true, "strings.Cut": true,
}

var genericMetaFields = map[string]bool{
	"name": true, "file": true, "line": true, "id": true,
	"Name": true, "File": true, "Line": true, "ID": true,
}

var stdInterfaceMethods = map[string]bool{
	"UnmarshalJSON": true, "MarshalJSON": true, "UnmarshalYAML": true, "MarshalYAML": true,
	"UnmarshalText": true, "MarshalText": true, "String": true, "Error": true,
	"Close": true, "Reset": true, "Scan": true, "Value": true, "ServeHTTP": true,
	"Len": true, "Less": true, "Swap": true, "Read": true, "Write": true,
}

type dupSpan struct {
	pos, end token.Pos
	tokens   []string
	ngrams   map[string]bool
	callees  map[string]bool
}

type dupFuncSig struct {
	tokens      []string
	callees     map[string]bool
	selectors   map[string]bool
	typeAsserts map[string]bool
	guardPreds  map[string]bool
	spans       []dupSpan
	paramNames  map[string]bool
	exactBody   string
	dupSwitch   bool
	dupCompLit  string
}

type dupFunc struct {
	qual    string
	bare    string
	recv    string
	file    string
	line    int
	endLine int
	stmts   int
	cyc     int
	ngrams  map[string]bool
	sig     dupFuncSig
}

type dupStruct struct {
	name        string
	file        string
	line        int
	endLine     int
	fnames      map[string]bool
	typedFields map[string]bool
	ftypes      map[string]bool
	embeds      map[string]bool
	methods     map[string]bool
	kind        string // "struct" | "config" | "error" | "mock"
}

type dupIface struct {
	name    string
	file    string
	line    int
	endLine int
	methods map[string]bool
}

type dupEnum struct {
	typeName string
	file     string
	line     int
	endLine  int
	values   map[string]bool
}

type dupCorpus struct {
	fset    *token.FileSet
	opts    dupOptions
	funcs   []dupFunc
	structs []dupStruct
	ifaces  []dupIface
	enums   map[string]*dupEnum
	methods map[string]map[string]bool
}

func collectDupRuleFindings(fset *token.FileSet, packages map[string]*packageData, opts dupOptions) []RuleFinding {
	corpus := &dupCorpus{
		fset:    fset,
		opts:    opts,
		enums:   map[string]*dupEnum{},
		methods: map[string]map[string]bool{},
	}
	dirs := sortedPackageDirs(packages)
	for _, dir := range dirs {
		pkg := packages[dir]
		for _, pf := range pkg.prodFiles {
			corpus.indexFile(pf, false)
		}
		for _, pf := range pkg.testFiles {
			corpus.indexFile(pf, true)
		}
	}
	corpus.finalizeStructs()
	var findings []RuleFinding
	findings = append(findings, corpus.findFuncDuplicates()...)
	findings = append(findings, corpus.findGuardPredicateClusters()...)
	findings = append(findings, corpus.findStructDuplicates()...)
	findings = append(findings, corpus.findInterfaceDuplicates()...)
	findings = append(findings, corpus.findEnumDuplicates()...)
	return findings
}

func sortedPackageDirs(packages map[string]*packageData) []string {
	dirs := make([]string, 0, len(packages))
	for d := range packages {
		dirs = append(dirs, d)
	}
	sort.Strings(dirs)
	return dirs
}

func (c *dupCorpus) indexFile(pf parsedFile, isTest bool) {
	if ast.IsGenerated(pf.file) {
		return
	}
	isTestDoublePath := isTest || strings.Contains(pf.rel, "testutils") || strings.Contains(pf.rel, "testhelpers")
	for _, decl := range pf.file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			c.indexFuncDecl(pf.rel, d, isTest)
		case *ast.GenDecl:
			c.indexGenDecl(pf.rel, d, isTest, isTestDoublePath)
		}
	}
}

func (c *dupCorpus) indexFuncDecl(rel string, d *ast.FuncDecl, isTest bool) {
	if d.Body == nil {
		return
	}
	recv := ""
	if d.Recv != nil && len(d.Recv.List) > 0 {
		recv = dupTypeName(d.Recv.List[0].Type)
		key := dupTypeKey(rel, recv)
		if c.methods[key] == nil {
			c.methods[key] = map[string]bool{}
		}
		c.methods[key][d.Name.Name] = true
	}
	if isTest {
		return
	}
	qual := d.Name.Name
	if recv != "" {
		qual = recv + "." + d.Name.Name
	}
	toks, callees, sels, asserts := dupTokenize(d.Body)
	pnames := map[string]bool{}
	if d.Type.Params != nil {
		for _, fl := range d.Type.Params.List {
			for _, nm := range fl.Names {
				pnames[nm.Name] = true
			}
		}
	}
	c.funcs = append(c.funcs, dupFunc{
		qual:    qual,
		bare:    d.Name.Name,
		recv:    recv,
		file:    rel,
		line:    c.fset.Position(d.Pos()).Line,
		endLine: c.fset.Position(d.End()).Line,
		stmts:   len(d.Body.List),
		cyc:     calcCyclomatic(d.Body),
		ngrams:  dupNgrams(toks, 3),
		sig: dupFuncSig{
			tokens:      toks,
			callees:     callees,
			selectors:   sels,
			typeAsserts: asserts,
			guardPreds:  dupExtractGuardPreds(d.Body),
			spans:       dupExtractSpans(d.Body),
			paramNames:  pnames,
			exactBody:   dupExactBody(d.Body),
			dupSwitch:   dupHasRepeatedSwitchCases(d.Body),
			dupCompLit:  dupRepeatedCompositeLit(d.Body),
		},
	})
}

func (c *dupCorpus) indexGenDecl(rel string, d *ast.GenDecl, isTest bool, isTestDoublePath bool) {
	for _, sp := range d.Specs {
		if vs, ok := sp.(*ast.ValueSpec); ok && d.Tok == token.CONST && !isTest {
			c.indexEnumSpec(rel, vs)
			continue
		}
		ts, ok := sp.(*ast.TypeSpec)
		if !ok {
			continue
		}
		if it, ok := ts.Type.(*ast.InterfaceType); ok && !isTest {
			c.indexIfaceSpec(rel, ts, it)
			continue
		}
		if st, ok := ts.Type.(*ast.StructType); ok {
			c.indexStructSpec(rel, ts, st, isTest, isTestDoublePath)
		}
	}
}

func (c *dupCorpus) indexEnumSpec(rel string, vs *ast.ValueSpec) {
	if vs.Type == nil {
		return
	}
	tn := dupTypeName(vs.Type)
	if tn == "" || tn == "string" || tn == "int" {
		return
	}
	key := dupTypeKey(rel, tn)
	endLine := c.fset.Position(vs.End()).Line
	ep := c.enums[key]
	if ep == nil {
		ep = &dupEnum{typeName: tn, file: rel, line: c.fset.Position(vs.Pos()).Line, endLine: endLine, values: map[string]bool{}}
		c.enums[key] = ep
	} else if endLine > ep.endLine {
		ep.endLine = endLine
	}
	for i, val := range vs.Values {
		if bl, ok := val.(*ast.BasicLit); ok {
			ep.values[strings.ToLower(strings.Trim(bl.Value, `"`))] = true
		} else if i < len(vs.Names) {
			ep.values[strings.ToLower(vs.Names[i].Name)] = true
		}
	}
}

func formatFieldTypeList(fl *ast.FieldList) string {
	if fl == nil || len(fl.List) == 0 {
		return ""
	}
	parts := make([]string, 0, len(fl.List))
	for _, f := range fl.List {
		tstr := types.ExprString(f.Type)
		n := max(len(f.Names), 1)
		for range n {
			parts = append(parts, tstr)
		}
	}
	return strings.Join(parts, ",")
}

func ifaceMethodSig(name string, expr ast.Expr) string {
	ft, ok := expr.(*ast.FuncType)
	if !ok {
		return name
	}
	params := formatFieldTypeList(ft.Params)
	results := formatFieldTypeList(ft.Results)
	if results == "" {
		return name + "(" + params + ")"
	}
	return name + "(" + params + ")" + results
}

func (c *dupCorpus) indexIfaceSpec(rel string, ts *ast.TypeSpec, it *ast.InterfaceType) {
	if it.Methods == nil || c.isIfaceExcluded(rel) {
		return
	}
	meths := map[string]bool{}
	for _, fl := range it.Methods.List {
		for _, nm := range fl.Names {
			meths[ifaceMethodSig(nm.Name, fl.Type)] = true
		}
	}
	if len(meths) >= 2 {
		c.ifaces = append(c.ifaces, dupIface{
			name:    ts.Name.Name,
			file:    rel,
			line:    c.fset.Position(ts.Pos()).Line,
			endLine: c.fset.Position(ts.End()).Line,
			methods: meths,
		})
	}
}

func (c *dupCorpus) isIfaceExcluded(rel string) bool {
	for _, prefix := range c.opts.ifaceExcludeDirs {
		if prefix != "" && strings.HasPrefix(rel, prefix) {
			return true
		}
	}
	return false
}

func hasAnySuffix(s string, suffixes []string) bool {
	for _, suf := range suffixes {
		if strings.HasSuffix(s, suf) {
			return true
		}
	}
	return false
}

func hasAnySubstr(s string, parts []string) bool {
	for _, p := range parts {
		if strings.Contains(s, p) {
			return true
		}
	}
	return false
}

func classifyStructKind(nm string, isTestDoublePath bool) string {
	if isTestDoublePath && hasAnySubstr(strings.ToLower(nm), []string{"mock", "fake", "stub"}) {
		return "mock"
	}
	if hasAnySuffix(nm, []string{"Error", "Err"}) {
		return "error"
	}
	if hasAnySuffix(nm, []string{"Config", "Options", "Request", "Response"}) {
		return "config"
	}
	return "struct"
}

func collectStructFields(fields []*ast.Field) (map[string]bool, map[string]bool, map[string]bool, map[string]bool) {
	fnames := map[string]bool{}
	typedFields := map[string]bool{}
	ftypes := map[string]bool{}
	embeds := map[string]bool{}
	for _, fl := range fields {
		tn := dupTypeName(fl.Type)
		normType := strings.ToLower(strings.ReplaceAll(types.ExprString(fl.Type), " ", ""))
		if tn != "" && tn != "string" && tn != "int" && tn != "bool" {
			ftypes[tn] = true
		}
		if len(fl.Names) == 0 && tn != "" {
			fnames[tn] = true
			embeds[tn] = true
			typedFields[strings.ToLower(tn)+":"+normType] = true
		}
		for _, id := range fl.Names {
			fnames[id.Name] = true
			typedFields[strings.ToLower(id.Name)+":"+normType] = true
		}
	}
	return fnames, typedFields, ftypes, embeds
}

func (c *dupCorpus) indexStructSpec(rel string, ts *ast.TypeSpec, st *ast.StructType, isTest bool, isTestDoublePath bool) {
	if st.Fields == nil {
		return
	}
	kind := classifyStructKind(ts.Name.Name, isTestDoublePath)
	if isTest && kind != "mock" {
		return
	}
	fnames, typedFields, ftypes, embeds := collectStructFields(st.Fields.List)
	c.structs = append(c.structs, dupStruct{
		name:        ts.Name.Name,
		file:        rel,
		line:        c.fset.Position(ts.Pos()).Line,
		endLine:     c.fset.Position(ts.End()).Line,
		fnames:      fnames,
		typedFields: typedFields,
		ftypes:      ftypes,
		embeds:      embeds,
		kind:        kind,
	})
}

func mergeEmbeddedStructFields(dst *dupStruct, emb dupStruct) {
	for ef := range emb.fnames {
		dst.fnames[ef] = true
	}
	for tf := range emb.typedFields {
		dst.typedFields[tf] = true
	}
}

func (c *dupCorpus) finalizeStructs() {
	byKey := make(map[string]dupStruct, len(c.structs))
	for i := range c.structs {
		key := dupTypeKey(c.structs[i].file, c.structs[i].name)
		c.structs[i].methods = c.methods[key]
		if c.structs[i].methods["Error"] && c.structs[i].kind != "mock" {
			c.structs[i].kind = "error"
		}
		byKey[key] = c.structs[i]
	}
	for i := range c.structs {
		pkgDir := filepath.Dir(c.structs[i].file)
		for embName := range c.structs[i].embeds {
			if emb, ok := byKey[pkgDir+":"+embName]; ok {
				mergeEmbeddedStructFields(&c.structs[i], emb)
			}
		}
	}
}

func (c *dupCorpus) findFuncDuplicates() []RuleFinding {
	var out []RuleFinding
	for i := 0; i < len(c.funcs); i++ {
		for j := i + 1; j < len(c.funcs); j++ {
			if f, ok := evalFuncPairDup(c.funcs[i], c.funcs[j]); ok {
				out = append(out, f)
			}
		}
		if f, ok := evalIntraFuncDup(c.funcs[i]); ok {
			out = append(out, f)
		}
	}
	return out
}

func isParallelMethodCandidate(a, b dupFunc) bool {
	if a.bare != b.bare || a.recv == "" || b.recv == "" || a.recv == b.recv || stdInterfaceMethods[a.bare] {
		return false
	}
	return len(a.sig.tokens) >= 2 && len(b.sig.tokens) >= 2
}

func isHighParallelOverlap(ov2, ovSel float64, interCall, interSel int) bool {
	return (ov2 >= 0.60 && (interCall >= 1 || interSel >= 2)) || (ovSel >= 0.65 && interSel >= 3)
}

func evalParallelMethodDup(a, b dupFunc) (RuleFinding, bool) {
	if !isParallelMethodCandidate(a, b) || areSiblingDelegatingWrappers(a, b) {
		return RuleFinding{}, false
	}
	ov2, _ := dupOverlap(dupBigrams(a.sig.tokens), dupBigrams(b.sig.tokens))
	_, interCall := dupOverlap(a.sig.callees, b.sig.callees)
	ovSel, interSel := dupOverlap(a.sig.selectors, b.sig.selectors)
	ov := max(ov2, ovSel)
	spanA := dupFindingSpan(a.file, a.line, a.endLine)
	spanB := dupFindingSpan(b.file, b.line, b.endLine)
	if isHighParallelOverlap(ov2, ovSel, interCall, interSel) {
		msg := fmt.Sprintf("parallel receiver methods %s (%s) and %s (%s) duplicate logic (overlap=%.2f); double-check whether shared logic can be extracted without changing error contracts or log levels", a.qual, a.file, b.qual, b.file, ov)
		return makeDupFinding(spanA, spanB, "advisory:parallel-method", a.qual, b.qual, msg), true
	}
	if ov2 >= 0.40 || (ovSel >= 0.50 && interSel >= 2) {
		msg := fmt.Sprintf("parallel receiver methods %s (%s) and %s (%s) duplicate logic (overlap=%.2f); double-check whether shared setup can be extracted", a.qual, a.file, b.qual, b.file, ov)
		return makeDupFinding(spanA, spanB, "advisory:parallel-method", a.qual, b.qual, msg), true
	}
	return RuleFinding{}, false
}

func evalFuncAdvisoryDup(a, b dupFunc) (RuleFinding, bool) {
	ovCall, interCall := dupOverlap(a.sig.callees, b.sig.callees)
	jCall := dupJaccard(a.sig.callees, b.sig.callees)
	if interCall >= 3 && jCall >= 0.50 && ovCall >= 0.65 {
		msg := fmt.Sprintf("sibling helpers %s (%s) and %s (%s) share %d domain callees (jaccard=%.2f)", a.qual, a.file, b.qual, b.file, interCall, jCall)
		return makeDupFinding(dupFindingSpan(a.file, a.line, a.endLine), dupFindingSpan(b.file, b.line, b.endLine), "advisory:shared-callees", a.qual, b.qual, msg), true
	}
	return RuleFinding{}, false
}

func isThinDelegatingFunc(f dupFunc) bool {
	if f.cyc > 3 {
		return false
	}
	return f.stmts <= 6 || len(f.sig.tokens) <= 8
}

func areSiblingDelegatingWrappers(a, b dupFunc) bool {
	if !isThinDelegatingFunc(a) || !isThinDelegatingFunc(b) {
		return false
	}
	for c := range a.sig.callees {
		if b.sig.callees[c] && c != a.bare && c != b.bare {
			return true
		}
	}
	return false
}

func evalFuncTokenDup(a, b dupFunc) (RuleFinding, bool) {
	if areSiblingDelegatingWrappers(a, b) {
		return RuleFinding{}, false
	}
	ga, gb := a.ngrams, b.ngrams
	spanA := dupFindingSpan(a.file, a.line, a.endLine)
	spanB := dupFindingSpan(b.file, b.line, b.endLine)
	if jTok := dupJaccard(ga, gb); jTok >= 0.42 {
		msg := fmt.Sprintf("duplicated function logic: %s (%s) and %s (%s) share 3-gram jaccard=%.2f", a.qual, a.file, b.qual, b.file, jTok)
		return makeDupFinding(spanA, spanB, "advisory:similar-function", a.qual, b.qual, msg), true
	}
	if ovTok, interTok := dupOverlap(ga, gb); ovTok >= 0.55 && interTok >= 4 {
		msg := fmt.Sprintf("duplicated branch skeleton: %s (%s) and %s (%s) share 3-gram overlap=%.2f", a.qual, a.file, b.qual, b.file, ovTok)
		return makeDupFinding(spanA, spanB, "advisory:shared-skeleton", a.qual, b.qual, msg), true
	}
	return RuleFinding{}, false
}

func evalFuncPairDup(a, b dupFunc) (RuleFinding, bool) {
	spanA := dupFindingSpan(a.file, a.line, a.endLine)
	spanB := dupFindingSpan(b.file, b.line, b.endLine)
	if a.sig.exactBody != "" && a.sig.exactBody == b.sig.exactBody {
		msg := fmt.Sprintf("exact duplicate function body: %s (%s) and %s (%s)", a.qual, a.file, b.qual, b.file)
		return makeDupFinding(spanA, spanB, "error:exact-body", a.qual, b.qual, msg), true
	}
	if f, ok := evalParallelMethodDup(a, b); ok {
		return f, true
	}
	if len(a.sig.tokens) < 4 || len(b.sig.tokens) < 4 {
		return RuleFinding{}, false
	}
	if _, interCall := dupOverlap(a.sig.callees, b.sig.callees); interCall < 1 {
		return RuleFinding{}, false
	}
	if f, ok := evalFuncTokenDup(a, b); ok {
		return f, true
	}
	if subOv, ok := bestSubSpanOverlap(a.sig.spans, b.sig.spans); ok {
		msg := fmt.Sprintf("duplicated loop/guard block: %s (%s) and %s (%s) share subblock overlap=%.2f", a.qual, a.file, b.qual, b.file, subOv)
		return makeDupFinding(spanA, spanB, "advisory:shared-block", a.qual, b.qual, msg), true
	}
	return evalFuncAdvisoryDup(a, b)
}

func subSpanMatches(ov float64, inter, sc int) bool {
	return (sc >= 2 && ov >= 0.65 && inter >= 3) || (sc >= 1 && ov >= 0.80 && inter >= 5)
}

func evalSubSpanPair(sa, sb dupSpan) float64 {
	if len(sb.ngrams) < 2 || len(sb.callees) == 0 {
		return 0
	}
	_, sc := dupOverlap(sa.callees, sb.callees)
	if sc < 1 {
		return 0
	}
	ov, inter := dupOverlap(sa.ngrams, sb.ngrams)
	if subSpanMatches(ov, inter, sc) {
		return ov
	}
	return 0
}

func bestSubSpanOverlap(saList, sbList []dupSpan) (float64, bool) {
	best := 0.0
	for _, sa := range saList {
		if len(sa.ngrams) < 2 || len(sa.callees) == 0 {
			continue
		}
		for _, sb := range sbList {
			if ov := evalSubSpanPair(sa, sb); ov > best {
				best = ov
			}
		}
	}
	return best, best > 0
}

func matchDisjointSpan(a dupSpan, sga map[string]bool, rest []dupSpan) float64 {
	for _, b := range rest {
		if !dupDisjoint(a, b) || len(b.tokens) < 5 {
			continue
		}
		_, sc := dupOverlap(a.callees, b.callees)
		if sc < 1 {
			continue
		}
		sgb := dupNgrams(b.tokens, 3)
		if jc := dupJaccard(sga, sgb); jc >= 0.75 {
			return jc
		}
		if sc >= 2 && dupSubseqRatio(a.tokens, b.tokens) >= 0.80 {
			return dupSubseqRatio(a.tokens, b.tokens)
		}
	}
	return 0
}

func findDisjointSiblingJaccard(spans []dupSpan) float64 {
	for x := 0; x < len(spans); x++ {
		if len(spans[x].tokens) < 5 || len(spans[x].callees) < 1 {
			continue
		}
		if jc := matchDisjointSpan(spans[x], dupNgrams(spans[x].tokens, 3), spans[x+1:]); jc > 0 {
			return jc
		}
	}
	return 0
}

func makeIntraDupFinding(a dupFunc, signal, kind, msg string) RuleFinding {
	return RuleFinding{
		File:     a.file,
		Line:     a.line,
		Rule:     "dup-code",
		Message:  msg,
		Source:   "astcheck:dup-code:" + signal,
		Severity: "advisory",
		Symbol:   kind + ":" + a.qual,
		Value:    1,
	}
}

func evalIntraFuncDup(a dupFunc) (RuleFinding, bool) {
	if a.sig.dupSwitch {
		msg := fmt.Sprintf("%s repeats the same control-flow skeleton across 3+ switch cases; unify into a helper or table", a.qual)
		return makeIntraDupFinding(a, "repeated-case", "intra-switch", msg), true
	}
	if a.sig.dupCompLit != "" {
		msg := fmt.Sprintf("%s repeats composite literal %s 3+ times; extract a constructor or helper", a.qual, a.sig.dupCompLit)
		return makeIntraDupFinding(a, "repeated-literal", "intra-complit", msg), true
	}
	if jc := findDisjointSiblingJaccard(a.sig.spans); jc > 0 {
		msg := fmt.Sprintf("%s repeats a sibling block (jaccard=%.2f); extract or unify", a.qual, jc)
		return makeIntraDupFinding(a, "repeated-block", "intra-block", msg), true
	}
	return RuleFinding{}, false
}

func (c *dupCorpus) findGuardPredicateClusters() []RuleFinding {
	byPred := map[string][]dupFunc{}
	for _, fn := range c.funcs {
		for pred := range fn.sig.guardPreds {
			byPred[pred] = append(byPred[pred], fn)
		}
	}
	preds := make([]string, 0, len(byPred))
	for p := range byPred {
		preds = append(preds, p)
	}
	sort.Strings(preds)
	var out []RuleFinding
	for _, pred := range preds {
		sites := byPred[pred]
		if !isSignificantGuardCluster(pred, len(sites)) {
			continue
		}
		names := make([]string, 0, len(sites))
		for _, s := range sites {
			names = append(names, fmt.Sprintf("%s(%s)", s.qual, s.file))
		}
		sort.Strings(names)
		out = append(out, RuleFinding{
			File:     sites[0].file,
			Line:     sites[0].line,
			Rule:     "dup-code",
			Message:  fmt.Sprintf("guard predicate %q repeated across %d functions (%s); centralize in one validator", pred, len(sites), strings.Join(names, ", ")),
			Source:   "astcheck:dup-code:repeated-guard",
			Severity: "advisory",
			Symbol:   "guard:" + pred,
			Value:    len(sites),
		})
	}
	return out
}

func isSignificantGuardCluster(pred string, count int) bool {
	if count < 2 {
		return false
	}
	isCompound := strings.Contains(pred, "&&") || strings.Contains(pred, "||")
	if isCompound || strings.Contains(pred, `==""`) {
		return true
	}
	if strings.HasSuffix(pred, "==nil") || strings.HasSuffix(pred, "!=nil") {
		return false
	}
	return count >= 3
}

func (c *dupCorpus) findStructDuplicates() []RuleFinding {
	var out []RuleFinding
	for i := 0; i < len(c.structs); i++ {
		for j := i + 1; j < len(c.structs); j++ {
			if f, ok := c.evalStructPairDup(c.structs[i], c.structs[j]); ok {
				out = append(out, f)
			}
		}
		if f, ok := c.evalParamBagDup(c.structs[i]); ok {
			out = append(out, f)
		}
	}
	return out
}

func evalSpecialStructDup(a, b dupStruct) (RuleFinding, bool) {
	spanA := dupFindingSpan(a.file, a.line, a.endLine)
	spanB := dupFindingSpan(b.file, b.line, b.endLine)
	if a.kind == "mock" && b.kind == "mock" {
		if ov, inter := dupOverlap(a.methods, b.methods); ov >= 0.70 && inter >= 2 {
			msg := fmt.Sprintf("duplicate test double: %s (%s) and %s (%s) share %d methods; reuse shared testutils/testhelpers", a.name, a.file, b.name, b.file, inter)
			return makeDupFinding(spanA, spanB, "error:duplicate-mock", a.name, b.name, msg), true
		}
	}
	if a.kind == "error" && b.kind == "error" && len(a.fnames) >= 2 && len(b.fnames) >= 2 {
		if jF := dupJaccard(a.fnames, b.fnames); jF >= 0.60 {
			msg := fmt.Sprintf("duplicate custom error struct: %s (%s) and %s (%s) share field jaccard=%.2f", a.name, a.file, b.name, b.file, jF)
			return makeDupFinding(spanA, spanB, "error:duplicate-error", a.name, b.name, msg), true
		}
	}
	return RuleFinding{}, false
}

func countNonMetaTypedShared(a, b map[string]bool) int {
	n := 0
	for k := range a {
		if !b[k] {
			continue
		}
		fname, _, _ := strings.Cut(k, ":")
		if !genericMetaFields[fname] {
			n++
		}
	}
	return n
}

func isNameBoostedStructMatch(a, b dupStruct, nonMeta int, ovF, jT float64) bool {
	return nonMeta >= 3 && dupJaroWinkler(a.name, b.name) >= 0.82 && (ovF >= 0.45 || jT >= 0.50)
}

func evalStructShapeDup(a, b dupStruct) (RuleFinding, bool) {
	jTyped := dupJaccard(a.typedFields, b.typedFields)
	ovTyped, interTyped := dupOverlap(a.typedFields, b.typedFields)
	nonMetaTyped := countNonMetaTypedShared(a.typedFields, b.typedFields)
	jT := dupJaccard(a.ftypes, b.ftypes)
	spanA := dupFindingSpan(a.file, a.line, a.endLine)
	spanB := dupFindingSpan(b.file, b.line, b.endLine)
	if nonMetaTyped >= 3 && jTyped >= 0.65 {
		msg := fmt.Sprintf("duplicated struct shape: %s (%s) and %s (%s) share %d fields (jaccard=%.2f); double-check whether they share one domain lifecycle before unifying", a.name, a.file, b.name, b.file, interTyped, jTyped)
		return makeDupFinding(spanA, spanB, "advisory:duplicate-struct", a.name, b.name, msg), true
	}
	if nonMetaTyped >= 6 || (nonMetaTyped >= 3 && ovTyped >= 0.60 && interTyped >= 4) || isNameBoostedStructMatch(a, b, nonMetaTyped, ovTyped, jT) {
		msg := fmt.Sprintf("similar structs %s (%s) and %s (%s) share %d fields; verify whether one can be unified", a.name, a.file, b.name, b.file, interTyped)
		return makeDupFinding(spanA, spanB, "advisory:similar-struct", a.name, b.name, msg), true
	}
	return RuleFinding{}, false
}

func (c *dupCorpus) evalStructPairDup(a, b dupStruct) (RuleFinding, bool) {
	if a.embeds[b.name] || b.embeds[a.name] {
		return RuleFinding{}, false
	}
	if !c.opts.checkConfigs && a.kind == "config" && b.kind == "config" {
		return RuleFinding{}, false
	}
	if f, ok := evalSpecialStructDup(a, b); ok {
		return f, true
	}
	if min(len(a.typedFields), len(b.typedFields)) < 3 || a.kind == "mock" || b.kind == "mock" {
		return RuleFinding{}, false
	}
	return evalStructShapeDup(a, b)
}

func (c *dupCorpus) evalParamBagDup(st dupStruct) (RuleFinding, bool) {
	if len(st.fnames) < 4 || st.kind == "mock" || st.kind == "config" {
		return RuleFinding{}, false
	}
	for _, fn := range c.funcs {
		if len(fn.sig.paramNames) < 4 {
			continue
		}
		if ov, inter := dupOverlap(st.fnames, fn.sig.paramNames); inter >= 4 && ov >= 0.75 {
			msg := fmt.Sprintf("struct %s mirrors %d/%d parameters of %s", st.name, inter, len(fn.sig.paramNames), fn.qual)
			return makeDupFinding(dupFindingSpan(st.file, st.line, st.endLine), dupFindingSpan(fn.file, fn.line, fn.endLine), "advisory:param-bag-mirror", st.name, fn.qual, msg), true
		}
	}
	return RuleFinding{}, false
}

type dupNamedSet struct {
	name    string
	file    string
	line    int
	endLine int
	items   map[string]bool
}

func findNamedSetDuplicates(list []dupNamedSet, signal, exactMsgFmt, partialMsgFmt string) []RuleFinding {
	var out []RuleFinding
	for i := range list {
		for j := i + 1; j < len(list); j++ {
			a, b := list[i], list[j]
			ov, inter := dupOverlap(a.items, b.items)
			spanA := dupFindingSpan(a.file, a.line, a.endLine)
			spanB := dupFindingSpan(b.file, b.line, b.endLine)
			if len(a.items) == len(b.items) && inter == len(a.items) && inter >= 2 {
				msg := fmt.Sprintf(exactMsgFmt, a.name, a.file, b.name, b.file, inter)
				out = append(out, makeDupFinding(spanA, spanB, "error:"+signal, a.name, b.name, msg))
				continue
			}
			if ov >= 0.70 && inter >= 2 {
				msg := fmt.Sprintf(partialMsgFmt, a.name, a.file, b.name, b.file, inter, ov)
				out = append(out, makeDupFinding(spanA, spanB, "advisory:"+signal, a.name, b.name, msg))
			}
		}
	}
	return out
}

func (c *dupCorpus) findInterfaceDuplicates() []RuleFinding {
	if !c.opts.checkInterfaces {
		return nil
	}
	sets := make([]dupNamedSet, 0, len(c.ifaces))
	for _, it := range c.ifaces {
		sets = append(sets, dupNamedSet{name: it.name, file: it.file, line: it.line, endLine: it.endLine, items: it.methods})
	}
	return findNamedSetDuplicates(
		sets,
		"duplicate-interface",
		"overlapping interfaces %s (%s) and %s (%s) share %d methods (jaccard=1.00); consolidate in a shared interfaces package",
		"overlapping interfaces %s (%s) and %s (%s) share %d methods (overlap=%.2f); double-check whether these belong in a shared definition",
	)
}

func (c *dupCorpus) findEnumDuplicates() []RuleFinding {
	var sets []dupNamedSet
	for _, ep := range c.enums {
		if len(ep.values) >= 2 {
			sets = append(sets, dupNamedSet{name: ep.typeName, file: ep.file, line: ep.line, endLine: ep.endLine, items: ep.values})
		}
	}
	sort.Slice(sets, func(i, j int) bool {
		if sets[i].name != sets[j].name {
			return sets[i].name < sets[j].name
		}
		return sets[i].file < sets[j].file
	})
	return findNamedSetDuplicates(
		sets,
		"duplicate-enum",
		"duplicate enum constant sets %s (%s) and %s (%s) share %d values (jaccard=1.00)",
		"duplicate enum constant sets %s (%s) and %s (%s) share %d values (overlap=%.2f); double-check whether these belong in a shared definition",
	)
}

func dupTypeKey(rel, name string) string {
	return filepath.Dir(rel) + ":" + name
}

func dupFindingSpan(file string, startLine, endLine int) FindingSpan {
	if endLine < startLine {
		endLine = startLine
	}
	return FindingSpan{
		File:      file,
		StartLine: startLine,
		EndLine:   endLine,
	}
}

func makeDupFinding(spanA, spanB FindingSpan, sevSignal, symA, symB, msg string) RuleFinding {
	sev, signal, _ := strings.Cut(sevSignal, ":")
	pair := []string{symA, symB}
	sort.Strings(pair)
	return RuleFinding{
		File:     spanA.File,
		Line:     spanA.StartLine,
		Rule:     "dup-code",
		Message:  msg,
		Source:   "astcheck:dup-code:" + signal,
		Severity: sev,
		Symbol:   "pair:" + pair[0] + "|" + pair[1],
		Value:    1,
		SpanA:    &spanA,
		SpanB:    &spanB,
	}
}

func dupExactBody(body *ast.BlockStmt) string {
	if body == nil || len(body.List) == 0 {
		return ""
	}
	var buf bytes.Buffer
	if err := printer.Fprint(&buf, token.NewFileSet(), body); err != nil {
		return ""
	}
	norm := strings.Join(strings.Fields(buf.String()), " ")
	nonWS := len(strings.ReplaceAll(norm, " ", ""))
	if len(body.List) < 2 && nonWS < 40 {
		return ""
	}
	return norm
}

func dupCompositeLitShape(cl *ast.CompositeLit) string {
	if cl.Type == nil || len(cl.Elts) < 2 {
		return ""
	}
	tn := dupTypeName(cl.Type)
	if tn == "" {
		return ""
	}
	fields := make([]string, 0, len(cl.Elts))
	for _, elt := range cl.Elts {
		kv, ok := elt.(*ast.KeyValueExpr)
		if !ok {
			return ""
		}
		id, ok := kv.Key.(*ast.Ident)
		if !ok {
			return ""
		}
		fields = append(fields, id.Name)
	}
	sort.Strings(fields)
	return tn + "{" + strings.Join(fields, ",") + "}"
}

func dupRepeatedCompositeLit(body *ast.BlockStmt) string {
	counts := map[string]int{}
	found := ""
	ast.Inspect(body, func(n ast.Node) bool {
		if found != "" {
			return false
		}
		cl, ok := n.(*ast.CompositeLit)
		if !ok {
			return true
		}
		if shape := dupCompositeLitShape(cl); shape != "" {
			counts[shape]++
			if counts[shape] >= 3 {
				found = shape
				return false
			}
		}
		return true
	})
	return found
}

func dupExprCallee(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.Ident:
		return e.Name
	case *ast.SelectorExpr:
		if id, ok := e.X.(*ast.Ident); ok {
			return id.Name + "." + e.Sel.Name
		}
		return "." + e.Sel.Name
	}
	return ""
}

func dupShortSel(s string) string {
	if idx := strings.LastIndex(s, "."); idx >= 0 {
		return s[idx+1:]
	}
	return s
}

func dupTypeName(expr ast.Expr) string {
	switch t := expr.(type) {
	case *ast.Ident:
		return t.Name
	case *ast.SelectorExpr:
		return t.Sel.Name
	case *ast.StarExpr:
		return dupTypeName(t.X)
	case *ast.ArrayType:
		return "[]" + dupTypeName(t.Elt)
	case *ast.MapType:
		return "map:" + dupTypeName(t.Value)
	}
	return ""
}

func dupStmtToken(n ast.Node) string {
	switch n.(type) {
	case *ast.IfStmt:
		return "IF"
	case *ast.ForStmt, *ast.RangeStmt:
		return "LOOP"
	case *ast.SwitchStmt, *ast.TypeSwitchStmt:
		return "SWITCH"
	case *ast.CaseClause:
		return "CASE"
	case *ast.ReturnStmt:
		return "RET"
	}
	return ""
}

func dupTokenize(root ast.Node) ([]string, map[string]bool, map[string]bool, map[string]bool) {
	var toks []string
	callees, sels, asserts := map[string]bool{}, map[string]bool{}, map[string]bool{}
	ast.Inspect(root, func(n ast.Node) bool {
		if tk := dupStmtToken(n); tk != "" {
			toks = append(toks, tk)
			return true
		}
		switch x := n.(type) {
		case *ast.BinaryExpr:
			if tag := dupBinTag(x); tag != "" {
				toks = append(toks, tag)
			}
		case *ast.CallExpr:
			if c := dupExprCallee(x.Fun); c != "" && !dupStdlibNoise[c] {
				s := dupShortSel(c)
				toks = append(toks, "CALL:"+s)
				callees[s] = true
			}
		case *ast.SelectorExpr:
			sels[x.Sel.Name] = true
		case *ast.TypeAssertExpr:
			if tn := dupTypeName(x.Type); tn != "" {
				asserts[tn] = true
				toks = append(toks, "ASSERT:"+tn)
			}
		}
		return true
	})
	return toks, callees, sels, asserts
}

func dupBinTag(x *ast.BinaryExpr) string {
	if x.Op != token.EQL && x.Op != token.NEQ {
		return ""
	}
	if id, ok := x.Y.(*ast.Ident); ok && id.Name == "nil" {
		return x.Op.String() + "nil"
	}
	if bl, ok := x.Y.(*ast.BasicLit); ok && bl.Value == `""` {
		return x.Op.String() + "empty"
	}
	return x.Op.String()
}

func dupNormLeaf(expr ast.Expr, locals map[string]string) string {
	switch e := expr.(type) {
	case *ast.SelectorExpr:
		return "." + e.Sel.Name
	case *ast.CallExpr:
		return dupNormCall(e, locals)
	case *ast.Ident:
		if e.Name == "nil" || e.Name == "true" || e.Name == "false" {
			return e.Name
		}
		return locals[e.Name]
	case *ast.BasicLit:
		if e.Value == `""` {
			return `""`
		}
		return "LIT"
	}
	return ""
}

func dupNormExpr(expr ast.Expr, locals map[string]string) string {
	switch e := expr.(type) {
	case *ast.ParenExpr:
		return dupNormExpr(e.X, locals)
	case *ast.UnaryExpr:
		return e.Op.String() + dupNormExpr(e.X, locals)
	case *ast.BinaryExpr:
		l, r := dupNormExpr(e.X, locals), dupNormExpr(e.Y, locals)
		if l == "" || r == "" {
			return ""
		}
		return l + e.Op.String() + r
	}
	return dupNormLeaf(expr, locals)
}

func dupNormCall(e *ast.CallExpr, locals map[string]string) string {
	raw := dupExprCallee(e.Fun)
	if raw == "" {
		return ""
	}
	c := dupShortSel(raw)
	if (c == "TrimSpace" || c == "ToLower" || c == "ToUpper") && len(e.Args) == 1 {
		return dupNormExpr(e.Args[0], locals)
	}
	if c == "Contains" && len(e.Args) >= 2 {
		if arg := dupNormExpr(e.Args[1], locals); arg != "" {
			return "Contains(" + arg + ")"
		}
	}
	if dupStdlibNoise[raw] {
		return ""
	}
	return "." + c + "()"
}

func dupIsDomainGuardPred(sig string) bool {
	if sig == "" || !strings.Contains(sig, ".") || len(sig) < 8 {
		return false
	}
	for _, skip := range []string{".Len()", ".Type()==", ".Type()!=", ".Error()", ".Err()"} {
		if strings.Contains(sig, skip) {
			return false
		}
	}
	return true
}

func dupRecordAssign(s ast.Stmt, locals map[string]string) {
	as, ok := s.(*ast.AssignStmt)
	if !ok || len(as.Lhs) == 0 || len(as.Rhs) == 0 {
		return
	}
	if id, ok := as.Lhs[0].(*ast.Ident); ok {
		if sig := dupNormExpr(as.Rhs[0], locals); sig != "" {
			locals[id.Name] = sig
		}
	}
}

func dupExtractGuardPreds(body *ast.BlockStmt) map[string]bool {
	preds := map[string]bool{}
	locals := map[string]string{}
	ast.Inspect(body, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.AssignStmt:
			dupRecordAssign(x, locals)
		case *ast.IfStmt:
			dupRecordAssign(x.Init, locals)
			if sig := dupNormExpr(x.Cond, locals); dupIsDomainGuardPred(sig) {
				preds[sig] = true
			}
		case *ast.CaseClause:
			for _, cond := range x.List {
				if sig := dupNormExpr(cond, locals); dupIsDomainGuardPred(sig) {
					preds[sig] = true
				}
			}
		}
		return true
	})
	return preds
}

func switchHas3IdenticalCases(list []ast.Stmt) bool {
	counts := map[string]int{}
	for _, s := range list {
		cc, ok := s.(*ast.CaseClause)
		if !ok || len(cc.List) == 0 || len(cc.Body) == 0 {
			continue
		}
		toks, _, _, _ := dupTokenize(&ast.BlockStmt{List: cc.Body})
		if len(toks) < 2 {
			continue
		}
		sig := strings.Join(toks, "|")
		counts[sig]++
		if counts[sig] >= 3 {
			return true
		}
	}
	return false
}

func dupHasRepeatedSwitchCases(body *ast.BlockStmt) bool {
	found := false
	ast.Inspect(body, func(n ast.Node) bool {
		if sw, ok := n.(*ast.SwitchStmt); ok && sw.Body != nil && len(sw.Body.List) >= 3 && switchHas3IdenticalCases(sw.Body.List) {
			found = true
		}
		return !found
	})
	return found
}

func dupExtractSpans(body *ast.BlockStmt) []dupSpan {
	var spans []dupSpan
	add := func(pos, end token.Pos, node ast.Node) {
		t, c, _, _ := dupTokenize(node)
		if len(t) >= 4 {
			spans = append(spans, dupSpan{pos: pos, end: end, tokens: t, ngrams: dupNgrams(t, 3), callees: c})
		}
	}
	ast.Inspect(body, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.BlockStmt:
			for w := 2; w <= 4; w++ {
				for i := 0; i+w <= len(x.List); i++ {
					add(x.List[i].Pos(), x.List[i+w-1].End(), &ast.BlockStmt{List: x.List[i : i+w]})
				}
			}
		case *ast.RangeStmt, *ast.ForStmt, *ast.IfStmt:
			add(x.Pos(), x.End(), x)
		}
		return true
	})
	return spans
}

func dupDisjoint(a, b dupSpan) bool {
	return a.end < b.pos || b.end < a.pos
}

func dupBigrams(toks []string) map[string]bool {
	out := map[string]bool{}
	if len(toks) < 2 {
		if len(toks) > 0 {
			out[toks[0]] = true
		}
		return out
	}
	for i := 0; i <= len(toks)-2; i++ {
		out[toks[i]+"|"+toks[i+1]] = true
	}
	return out
}

func dupNgrams(toks []string, n int) map[string]bool {
	out := map[string]bool{}
	if len(toks) < n {
		if len(toks) > 0 {
			out[strings.Join(toks, "|")] = true
		}
		return out
	}
	for i := 0; i <= len(toks)-n; i++ {
		out[strings.Join(toks[i:i+n], "|")] = true
	}
	return out
}

func dupJaccard(a, b map[string]bool) float64 {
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

func dupSubseqRatio(a, b []string) float64 {
	m := min(len(a), len(b))
	if m == 0 {
		return 0
	}
	prev := make([]int, len(b)+1)
	curr := make([]int, len(b)+1)
	for _, x := range a {
		for j, y := range b {
			if x == y {
				curr[j+1] = prev[j] + 1
			} else {
				curr[j+1] = max(prev[j+1], curr[j])
			}
		}
		prev, curr = curr, prev
	}
	return float64(prev[len(b)]) / float64(m)
}

func dupOverlap(a, b map[string]bool) (float64, int) {
	if len(a) == 0 || len(b) == 0 {
		return 0, 0
	}
	inter := 0
	for k := range a {
		if b[k] {
			inter++
		}
	}
	denom := min(len(a), len(b))
	return float64(inter) / float64(denom), inter
}

func jaroMatches(a, b string, maxDist int) ([]bool, []bool, int) {
	ma, mb := make([]bool, len(a)), make([]bool, len(b))
	matches := 0
	for i := 0; i < len(a); i++ {
		for j := max(0, i-maxDist); j < min(len(b), i+maxDist+1); j++ {
			if !mb[j] && a[i] == b[j] {
				ma[i], mb[j] = true, true
				matches++
				break
			}
		}
	}
	return ma, mb, matches
}

func jaroTranspositions(a, b string, ma, mb []bool) int {
	t, k := 0, 0
	for i := 0; i < len(a); i++ {
		if !ma[i] {
			continue
		}
		for !mb[k] {
			k++
		}
		if a[i] != b[k] {
			t++
		}
		k++
	}
	return t
}

func dupJaroWinkler(s1, s2 string) float64 {
	a, b := strings.ToLower(s1), strings.ToLower(s2)
	if a == b {
		return 1.0
	}
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	maxDist := max(0, int(math.Floor(float64(max(len(a), len(b)))/2.0))-1)
	ma, mb, matches := jaroMatches(a, b, maxDist)
	if matches == 0 {
		return 0
	}
	t := jaroTranspositions(a, b, ma, mb)
	m := float64(matches)
	jaro := (m/float64(len(a)) + m/float64(len(b)) + (m-float64(t)/2.0)/m) / 3.0
	prefix := 0
	for i := 0; i < min(4, min(len(a), len(b))) && a[i] == b[i]; i++ {
		prefix++
	}
	return jaro + float64(prefix)*0.1*(1.0-jaro)
}
