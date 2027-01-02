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
	"slices"
	"sort"
	"strconv"
	"strings"
)

type callKind uint8

const (
	callFunc callKind = iota
	callMethod
)

type callRef struct {
	kind callKind
	name string
}

type FuncMetric struct {
	File        string          `json:"file"`
	Name        string          `json:"name"`
	Line        int             `json:"line"`
	Lines       int             `json:"lines"`
	Cyclomatic  int             `json:"cyclomatic"`
	Cognitive   int             `json:"cognitive"`
	MaxDepth    int             `json:"max_depth"`
	Callees     int             `json:"callees"`
	CallDepth   int             `json:"call_depth"`
	ParamCount  int             `json:"param_count"`
	FuncParams  int             `json:"func_params"`
	Closures    int             `json:"closures"`
	PassThrough bool            `json:"pass_through"`
	Exported    bool            `json:"exported"`
	DelegatesTo *DelegateTarget `json:"delegates_to,omitempty"`
	singleCall  bool
}

type SpacedSubtest struct {
	File string `json:"file"`
	Line int    `json:"line"`
	Name string `json:"name"`
}

type SingleUseStruct struct {
	File    string `json:"file"`
	Line    int    `json:"line"`
	Name    string `json:"name"`
	SigRefs int    `json:"sig_refs"`
}

type FileStat struct {
	Lines     int `json:"lines"`
	Cognitive int `json:"cognitive"`
}

type ProdType struct {
	File         string   `json:"file"`
	Line         int      `json:"line"`
	Name         string   `json:"name"`
	Exported     bool     `json:"exported"`
	Fields       int      `json:"fields"`
	Methods      []string `json:"methods,omitempty"`
	StatusFields []string `json:"status_fields,omitempty"`
	Bases        []string `json:"bases,omitempty"`
}

type Report struct {
	RootDir              string              `json:"root_dir"`
	ProductionFiles      int                 `json:"production_files"`
	TestFiles            int                 `json:"test_files"`
	ProductionLines      int                 `json:"production_lines"`
	TestLines            int                 `json:"test_lines"`
	FuncCount            int                 `json:"func_count"`
	MaxCyclomatic        int                 `json:"max_cyclomatic"`
	TotalCyclomatic      int                 `json:"total_cyclomatic"`
	MaxCognitive         int                 `json:"max_cognitive"`
	TotalCognitive       int                 `json:"total_cognitive"`
	MaxNestingDepth      int                 `json:"max_nesting_depth"`
	MaxEntryCallDepth    int                 `json:"max_entry_call_depth"`
	MaxParams            int                 `json:"max_params"`
	FuncParamCount       int                 `json:"func_param_count"`
	FuncFieldCount       int                 `json:"func_field_count"`
	ClosureCount         int                 `json:"closure_count"`
	PassThroughCount     int                 `json:"pass_through_count"`
	SingleUseStructCount int                 `json:"single_use_struct_count"`
	NolintCount          int                 `json:"nolint_count"`
	TestSkipCount        int                 `json:"test_skip_count"`
	DeadUnexportedCount  int                 `json:"dead_unexported_count"`
	HotspotCount         int                 `json:"hotspot_count"`
	Hotspots             []FuncMetric        `json:"hotspots,omitempty"`
	SingleUseStructs     []SingleUseStruct   `json:"single_use_structs,omitempty"`
	SpacedSubtests       []SpacedSubtest     `json:"spaced_subtests,omitempty"`
	Nolints              []DirectiveHit      `json:"nolints,omitempty"`
	TestSkips            []DirectiveHit      `json:"test_skips,omitempty"`
	DeadUnexported       []DeadSymbol        `json:"dead_unexported,omitempty"`
	TestFunctions        []DeadSymbol        `json:"test_functions,omitempty"`
	RuleFindings         []RuleFinding       `json:"rule_findings,omitempty"`
	PackageImports       map[string][]string `json:"package_imports,omitempty"`
	FileStats            map[string]FileStat `json:"file_stats,omitempty"`
	ProdTypes            []ProdType          `json:"prod_types,omitempty"`
	SymbolRefs           []SymbolRefItem     `json:"symbol_refs,omitempty"`
	Functions            []FuncMetric        `json:"functions"`
}

type walkState struct {
	root      string
	shallow   bool
	fset      *token.FileSet
	report    Report
	packages  map[string]*packageData
	seenFiles map[string]struct{}
}

type structDecl struct {
	file   string
	line   int
	name   string
	hasTag bool
}

type packageTypeRefs struct {
	methodReceivers     map[string]int
	paramTypeRefs       map[string]int
	resultTypeRefs      map[string]int
	bodyTypeUsers       map[string]int
	varTypeRefs         map[string]int
	fieldTypeRefs       map[string]int
	directParamTypeRefs map[string]int
}

type packageData struct {
	packageTypeRefs
	funcs     []*funcInfo
	structs   []structDecl
	imports   map[string]struct{}
	identRefs map[string]bool
	prodFiles []parsedFile
	testFiles []parsedFile
}

type packageIndex struct {
	topLevel map[string]int
	methods  map[string][]int
}

type funcInfo struct {
	metric     FuncMetric
	method     bool
	bareName   string
	calls      []callRef
	entryCalls []callRef
}

func main() {
	dir := flag.String("dir", ".", "directory to analyze recursively")
	fileFilter := flag.String("file", "", "optional file basename or relative path to report while keeping package-wide call depth")
	rootFunc := flag.String("root", "", "optional function name to root max_entry_call_depth calculation")
	shallow := flag.Bool("shallow", false, "analyze only Go files directly in -dir without recursing into subdirectories")
	diffBase := flag.String("diff", "", "optional git revision (e.g. HEAD) to diff current metrics against")
	staged := flag.Bool("staged", false, "when used with -diff, compare the git index (staged tree) instead of the working tree")
	dupInterfaces := flag.Bool("dup-interfaces", true, "detect overlapping interfaces across analyzed packages")
	dupConfigs := flag.Bool("dup-configs", false, "detect overlapping *Config/*Options/*Request/*Response structs")
	dupIfaceExclude := flag.String("dup-iface-exclude", "", "comma-separated relative path prefixes excluded from interface duplication checks")
	minFileCog := flag.Int("min-file-cog", defaultMinFileCog, "minimum total cognitive complexity for a private-only file with no types/exports")
	splitFileCog := flag.Int("split-file-cog", defaultSplitFileCog, "minimum caller-file cognitive complexity before splitting out a private-only helper file")
	baseDir := flag.String("base-dir", "", "optional baseline directory for caller file stats in premature-file-split")
	flag.Parse()
	activeDupOptions = dupOptions{
		checkInterfaces:  *dupInterfaces,
		checkConfigs:     *dupConfigs,
		ifaceExcludeDirs: splitNonEmpty(*dupIfaceExclude),
		minFileCog:       *minFileCog,
		splitFileCog:     *splitFileCog,
	}

	var payload any
	var err error
	if *diffBase != "" {
		if *staged {
			payload, err = analyzeStagedDiff(*dir, *diffBase, *fileFilter, *rootFunc, *shallow)
		} else {
			payload, err = analyzeWorktreeDiff(*dir, *diffBase, *fileFilter, *rootFunc, *shallow)
		}
	} else {
		if *baseDir != "" {
			if baseRep, berr := analyzeDir(*baseDir, "", "", *shallow); berr == nil {
				activeDupOptions.baseFileStats = baseRep.FileStats
			}
		}
		payload, err = analyzeDir(*dir, *fileFilter, *rootFunc, *shallow)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "astcheck: %v\n", err)
		os.Exit(1)
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(payload); err != nil {
		fmt.Fprintf(os.Stderr, "astcheck encode: %v\n", err)
		os.Exit(1)
	}
}

func analyzeDir(root, fileFilter, rootFunc string, shallow bool) (Report, error) {
	st := &walkState{
		root:      root,
		shallow:   shallow,
		fset:      token.NewFileSet(),
		report:    Report{RootDir: root},
		packages:  make(map[string]*packageData),
		seenFiles: make(map[string]struct{}),
	}

	if err := filepath.WalkDir(root, st.visitEntry); err != nil {
		return st.report, err
	}

	normFilter := normalizeFileFilter(root, fileFilter)
	if normFilter != "" && !hasMatchingFile(st.seenFiles, normFilter) {
		return st.report, fmt.Errorf("file filter %q matched no Go files", fileFilter)
	}

	functions, singleUse, deadSyms, ruleFindings, rootMatches := st.collectPackages(rootFunc)
	if rootFunc != "" && rootMatches == 0 {
		return st.report, fmt.Errorf("root function %q not found", rootFunc)
	}
	st.finalizeReport(functions, singleUse, deadSyms, ruleFindings, normFilter)
	return st.report, nil
}

func (st *walkState) collectPackages(rootFunc string) ([]FuncMetric, []SingleUseStruct, []DeadSymbol, []RuleFinding, int) {
	functions := make([]FuncMetric, 0)
	singleUse := make([]SingleUseStruct, 0)
	deadSyms := make([]DeadSymbol, 0)
	testFuncs := make([]DeadSymbol, 0)
	ruleFindings := make([]RuleFinding, 0)
	pkgImports := make(map[string][]string)
	fileStats := make(map[string]FileStat)
	prodTypes := make([]ProdType, 0)
	symbolRefs := make([]SymbolRefItem, 0)
	rootMatches := 0
	for dir, pkg := range st.packages {
		metrics, dead, depth, matched := analyzePackage(pkg, rootFunc)
		pkgSingleUse := findSingleUseStructs(pkg)
		functions = append(functions, metrics...)
		singleUse = append(singleUse, pkgSingleUse...)
		deadSyms = append(deadSyms, dead...)
		testFuncs = append(testFuncs, collectPackageTestFunctions(st.fset, pkg)...)
		prodTypes = append(prodTypes, collectPackageProdTypes(st.fset, pkg)...)
		symbolRefs = append(symbolRefs, collectPackageSymbolRefs(st.fset, pkg)...)
		recordPackageFileStats(pkg, fileStats)
		ruleFindings = append(ruleFindings, collectDesignRuleFindings(st.fset, pkg, pkgSingleUse)...)
		ruleFindings = append(ruleFindings, collectFileAndTestRuleFindings(st.fset, pkg, activeDupOptions)...)
		rootMatches += matched
		if depth > st.report.MaxEntryCallDepth {
			st.report.MaxEntryCallDepth = depth
		}
		if imps := sortedKeys(pkg.imports); len(imps) > 0 {
			pkgImports[dir] = imps
		}
	}
	ruleFindings = append(ruleFindings, collectDupRuleFindings(st.fset, st.packages, activeDupOptions)...)
	if len(pkgImports) > 0 {
		st.report.PackageImports = pkgImports
	}
	if len(fileStats) > 0 {
		st.report.FileStats = fileStats
	}
	if len(prodTypes) > 0 {
		slices.SortFunc(prodTypes, compareProdTypes)
		st.report.ProdTypes = prodTypes
	}
	st.report.TestFunctions = testFuncs
	st.report.SymbolRefs = symbolRefs
	return functions, singleUse, deadSyms, ruleFindings, rootMatches
}

func recordPackageFileStats(pkg *packageData, out map[string]FileStat) {
	for _, pf := range pkg.prodFiles {
		out[pf.rel] = FileStat{Lines: pf.lines}
	}
	for _, info := range pkg.funcs {
		st := out[info.metric.File]
		st.Cognitive += info.metric.Cognitive
		out[info.metric.File] = st
	}
}

var activeDupOptions = dupOptions{
	checkInterfaces: true,
	minFileCog:      defaultMinFileCog,
	splitFileCog:    defaultSplitFileCog,
}

func splitNonEmpty(raw string) []string {
	if raw == "" {
		return nil
	}
	var out []string
	for _, part := range strings.Split(raw, ",") {
		if p := strings.TrimSpace(part); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func (st *walkState) finalizeReport(functions []FuncMetric, singleUse []SingleUseStruct, deadSyms []DeadSymbol, ruleFindings []RuleFinding, normFilter string) {
	targetFuncs := filterItemsByFile(functions, normFilter)
	targetSingleUse := filterSingleUseStructsByFile(singleUse, normFilter)
	targetDead := filterDeadSymbolsByFile(deadSyms, normFilter)
	targetRules := filterRuleFindingsByFile(ruleFindings, normFilter)
	aggregateReport(&st.report, targetFuncs)
	sort.Slice(targetFuncs, func(i, j int) bool {
		if targetFuncs[i].File != targetFuncs[j].File {
			return targetFuncs[i].File < targetFuncs[j].File
		}
		if targetFuncs[i].Line != targetFuncs[j].Line {
			return targetFuncs[i].Line < targetFuncs[j].Line
		}
		return targetFuncs[i].Name < targetFuncs[j].Name
	})
	st.report.Functions = targetFuncs
	st.report.Hotspots = collectHotspotFuncs(targetFuncs)
	st.report.HotspotCount = len(st.report.Hotspots)
	st.report.SingleUseStructs = targetSingleUse
	st.report.SingleUseStructCount = len(targetSingleUse)
	st.report.DeadUnexported = targetDead
	st.report.DeadUnexportedCount = len(targetDead)
	st.report.SpacedSubtests = filterItemsByFile(st.report.SpacedSubtests, normFilter)
	st.report.Nolints = filterDirectivesByFile(st.report.Nolints, normFilter)
	st.report.NolintCount = len(st.report.Nolints)
	st.report.TestSkips = filterDirectivesByFile(st.report.TestSkips, normFilter)
	st.report.TestSkipCount = len(st.report.TestSkips)
	targetTests := filterDeadSymbolsByFile(st.report.TestFunctions, normFilter)
	sort.Slice(targetTests, func(i, j int) bool {
		if targetTests[i].File != targetTests[j].File {
			return targetTests[i].File < targetTests[j].File
		}
		if targetTests[i].Line != targetTests[j].Line {
			return targetTests[i].Line < targetTests[j].Line
		}
		return targetTests[i].Name < targetTests[j].Name
	})
	st.report.TestFunctions = targetTests
	st.report.SymbolRefs = filterItemsByFile(st.report.SymbolRefs, normFilter)
	st.report.RuleFindings = targetRules
}

func normalizeFileFilter(root, filter string) string {
	if filter == "" {
		return ""
	}
	cleaned := filepath.Clean(filter)
	if filepath.IsAbs(cleaned) {
		if rel, err := filepath.Rel(root, cleaned); err == nil && !strings.HasPrefix(rel, "..") {
			return rel
		}
	}
	return cleaned
}

func hasMatchingFile(seen map[string]struct{}, filter string) bool {
	for rel := range seen {
		if matchesFileFilter(rel, filter) {
			return true
		}
	}
	return false
}

func matchesFileFilter(rel, filter string) bool {
	if filter == "" {
		return true
	}
	return rel == filter || filepath.Base(rel) == filter
}

type fileFilterable interface {
	filterFilePath() string
}

func (m FuncMetric) filterFilePath() string      { return m.File }
func (s SpacedSubtest) filterFilePath() string   { return s.File }
func (s SingleUseStruct) filterFilePath() string { return s.File }

func filterItemsByFile[T fileFilterable](items []T, filter string) []T {
	if filter == "" {
		return items
	}
	out := make([]T, 0, len(items))
	for _, item := range items {
		if matchesFileFilter(item.filterFilePath(), filter) {
			out = append(out, item)
		}
	}
	return out
}

func filterSingleUseStructsByFile(items []SingleUseStruct, filter string) []SingleUseStruct {
	out := filterItemsByFile(items, filter)
	sort.Slice(out, func(i, j int) bool {
		if out[i].File != out[j].File {
			return out[i].File < out[j].File
		}
		if out[i].Line != out[j].Line {
			return out[i].Line < out[j].Line
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func (st *walkState) visitEntry(path string, d fs.DirEntry, err error) error {
	if err != nil {
		return err
	}
	if d.IsDir() {
		return st.visitDir(path, d.Name())
	}
	if !strings.HasSuffix(path, ".go") {
		return nil
	}
	return st.parseGoFile(path)
}

var astcheckSkipDirs = map[string]bool{
	".git":          true,
	"vendor":        true,
	"node_modules":  true,
	"testdata":      true,
	"third_party":   true,
	"site-packages": true,
	".venv":         true,
	"venv":          true,
	"dist":          true,
	"build":         true,
	"out":           true,
}

func (st *walkState) visitDir(path, name string) error {
	if path == st.root {
		return nil
	}
	if st.shallow {
		return filepath.SkipDir
	}
	if astcheckSkipDirs[name] {
		return filepath.SkipDir
	}
	if _, err := os.Stat(filepath.Join(path, ".git")); err == nil {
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
	rel, err := filepath.Rel(st.root, path)
	if err != nil {
		return err
	}

	file, err := parser.ParseFile(st.fset, path, src, parser.ParseComments)
	if err != nil {
		return fmt.Errorf("parse %s: %w", rel, err)
	}
	st.seenFiles[rel] = struct{}{}
	st.report.Nolints = append(st.report.Nolints, findNolints(st.fset, rel, file)...)
	pkg := st.ensurePackage(filepath.Dir(rel))

	if strings.HasSuffix(path, "_test.go") {
		st.report.TestFiles++
		st.report.TestLines += lineCount
		pkg.testFiles = append(pkg.testFiles, parsedFile{rel: rel, file: file, lines: lineCount})
		st.report.SpacedSubtests = append(st.report.SpacedSubtests, findSpacedSubtests(st.fset, rel, file)...)
		st.report.TestSkips = append(st.report.TestSkips, findTestSkips(st.fset, rel, file)...)
		recordIdentRefs(file, "", pkg.identRefs)
		return nil
	}

	st.report.ProductionFiles++
	st.report.ProductionLines += lineCount
	pkg.prodFiles = append(pkg.prodFiles, parsedFile{rel: rel, file: file, lines: lineCount})
	collectPackageImports(file, pkg.imports)
	st.inspectDecls(pkg, rel, file)
	return nil
}

func (st *walkState) ensurePackage(pkgDir string) *packageData {
	if pkg := st.packages[pkgDir]; pkg != nil {
		return pkg
	}
	pkg := &packageData{
		packageTypeRefs: packageTypeRefs{
			methodReceivers:     make(map[string]int),
			paramTypeRefs:       make(map[string]int),
			resultTypeRefs:      make(map[string]int),
			bodyTypeUsers:       make(map[string]int),
			varTypeRefs:         make(map[string]int),
			fieldTypeRefs:       make(map[string]int),
			directParamTypeRefs: make(map[string]int),
		},
		imports:   make(map[string]struct{}),
		identRefs: make(map[string]bool),
	}
	st.packages[pkgDir] = pkg
	return pkg
}

func (st *walkState) inspectDecls(pkg *packageData, rel string, file *ast.File) {
	imports := importAliases(file)
	contextAliases := contextImportAliases(file)
	for _, decl := range file.Decls {
		switch d := decl.(type) {
		case *ast.GenDecl:
			st.report.FuncFieldCount += countFuncFields(d)
			recordStructDecls(st.fset, rel, d, pkg)
			recordValueDeclTypeRefs(d, pkg)
			if d.Tok == token.VAR || d.Tok == token.CONST {
				recordIdentRefs(d, "", pkg.identRefs)
			}
		case *ast.FuncDecl:
			pkg.funcs = append(pkg.funcs, inspectFuncDecl(st.fset, rel, d, imports, contextAliases))
			recordFuncTypeUsage(d, pkg)
			if d.Body != nil {
				exclude := ""
				if d.Recv == nil {
					exclude = d.Name.Name
				}
				recordIdentRefs(d.Body, exclude, pkg.identRefs)
			}
		}
	}
}

func analyzePackage(pkg *packageData, rootFunc string) ([]FuncMetric, []DeadSymbol, int, int) {
	idx := indexPackageFuncs(pkg.funcs)
	adjacency := make([][]int, len(pkg.funcs))
	entryTargets := make([][]int, len(pkg.funcs))
	matched := 0
	for i, info := range pkg.funcs {
		adjacency[i] = resolveCalls(info.calls, idx)
		if rootFunc == "" {
			entryTargets[i] = resolveCalls(info.entryCalls, idx)
			continue
		}
		if info.metric.Name == rootFunc {
			if len(info.entryCalls) > 0 {
				entryTargets[i] = resolveCalls(info.entryCalls, idx)
			} else {
				entryTargets[i] = adjacency[i]
			}
			matched++
		}
	}
	callers := countCallers(adjacency)
	metrics := make([]FuncMetric, len(pkg.funcs))
	for i, info := range pkg.funcs {
		m := info.metric
		m.Callees = len(adjacency[i])
		m.CallDepth = maxCallDepth(i, adjacency, map[int]bool{})
		m.PassThrough = m.singleCall && !m.Exported && callers[i] <= 1
		metrics[i] = m
	}
	return metrics, findDeadUnexported(pkg, callers), maxEntryDepth(entryTargets, adjacency), matched
}

func indexPackageFuncs(funcs []*funcInfo) packageIndex {
	idx := packageIndex{
		topLevel: make(map[string]int),
		methods:  make(map[string][]int),
	}
	for i, info := range funcs {
		if info.method {
			idx.methods[info.bareName] = append(idx.methods[info.bareName], i)
			continue
		}
		idx.topLevel[info.bareName] = i
	}
	return idx
}

func (idx packageIndex) resolve(ref callRef) (int, bool) {
	switch ref.kind {
	case callFunc:
		target, ok := idx.topLevel[ref.name]
		return target, ok
	case callMethod:
		targets := idx.methods[ref.name]
		if len(targets) == 1 {
			return targets[0], true
		}
	}
	return 0, false
}

func resolveCalls(refs []callRef, idx packageIndex) []int {
	targets := make([]int, 0, len(refs))
	for _, ref := range refs {
		target, ok := idx.resolve(ref)
		if !ok {
			continue
		}
		targets = appendUnique(targets, target)
	}
	return targets
}

func countCallers(adjacency [][]int) []int {
	callers := make([]int, len(adjacency))
	for caller, targets := range adjacency {
		for _, target := range targets {
			if target == caller {
				continue
			}
			callers[target]++
		}
	}
	return callers
}

func maxEntryDepth(entryTargets, adjacency [][]int) int {
	maxDepth := 0
	for _, targets := range entryTargets {
		for _, target := range targets {
			depth := 1 + maxCallDepth(target, adjacency, map[int]bool{})
			if depth > maxDepth {
				maxDepth = depth
			}
		}
	}
	return maxDepth
}

func appendUnique(list []int, value int) []int {
	for _, existing := range list {
		if existing == value {
			return list
		}
	}
	return append(list, value)
}

func collectHotspotFuncs(funcs []FuncMetric) []FuncMetric {
	var out []FuncMetric
	for _, fn := range funcs {
		if fn.Cyclomatic > 10 || fn.Cognitive > 15 {
			out = append(out, fn)
		}
	}
	return out
}

func aggregateReport(rep *Report, funcs []FuncMetric) {
	rep.FuncCount = len(funcs)
	for _, m := range funcs {
		rep.TotalCyclomatic += m.Cyclomatic
		rep.TotalCognitive += m.Cognitive
		rep.MaxCyclomatic = max(rep.MaxCyclomatic, m.Cyclomatic)
		rep.MaxCognitive = max(rep.MaxCognitive, m.Cognitive)
		rep.MaxNestingDepth = max(rep.MaxNestingDepth, m.MaxDepth)
		rep.MaxParams = max(rep.MaxParams, m.ParamCount)
		rep.FuncParamCount += m.FuncParams
		rep.ClosureCount += m.Closures
		if m.PassThrough {
			rep.PassThroughCount++
		}
	}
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
	found = append(found, findTableSpacedSubtestsInFile(fset, rel, file)...)
	return found
}

func spacedSubtestFromLit(fset *token.FileSet, rel string, expr ast.Expr) (SpacedSubtest, bool) {
	lit, ok := expr.(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return SpacedSubtest{}, false
	}
	val, err := strconv.Unquote(lit.Value)
	if err != nil || !strings.Contains(val, " ") {
		return SpacedSubtest{}, false
	}
	return SpacedSubtest{
		File: rel,
		Line: fset.Position(lit.Pos()).Line,
		Name: val,
	}, true
}

func isAnyTableLit(expr ast.Expr) (*ast.CompositeLit, bool) {
	cl, ok := expr.(*ast.CompositeLit)
	if !ok || len(cl.Elts) == 0 {
		return nil, false
	}
	switch cl.Type.(type) {
	case *ast.ArrayType, *ast.MapType:
		return cl, true
	}
	return nil, false
}

func recordTableAssigns(lhs, rhs []ast.Expr, out map[string]*ast.CompositeLit) {
	for i := 0; i < len(lhs) && i < len(rhs); i++ {
		id, ok := lhs[i].(*ast.Ident)
		if !ok {
			continue
		}
		if cl, ok := isAnyTableLit(rhs[i]); ok {
			out[id.Name] = cl
		}
	}
}

func recordTableSpec(vs *ast.ValueSpec, out map[string]*ast.CompositeLit) {
	for i := 0; i < len(vs.Names) && i < len(vs.Values); i++ {
		if cl, ok := isAnyTableLit(vs.Values[i]); ok {
			out[vs.Names[i].Name] = cl
		}
	}
}

func collectAnyTableLitsByVar(body *ast.BlockStmt) map[string]*ast.CompositeLit {
	out := make(map[string]*ast.CompositeLit)
	ast.Inspect(body, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.AssignStmt:
			recordTableAssigns(x.Lhs, x.Rhs, out)
		case *ast.ValueSpec:
			recordTableSpec(x, out)
		}
		return true
	})
	return out
}

func resolveRangeTableLit(expr ast.Expr, byVar map[string]*ast.CompositeLit) *ast.CompositeLit {
	if cl, ok := isAnyTableLit(expr); ok {
		return cl
	}
	if id, ok := expr.(*ast.Ident); ok {
		return byVar[id.Name]
	}
	return nil
}

func extractMapKeySpacedSubtests(fset *token.FileSet, rel string, cl *ast.CompositeLit) []SpacedSubtest {
	var out []SpacedSubtest
	for _, elt := range cl.Elts {
		kv, ok := elt.(*ast.KeyValueExpr)
		if !ok {
			continue
		}
		if sub, ok := spacedSubtestFromLit(fset, rel, kv.Key); ok {
			out = append(out, sub)
		}
	}
	return out
}

func extractRowFieldSpacedSubtest(fset *token.FileSet, rel string, row *ast.CompositeLit, field string) (SpacedSubtest, bool) {
	for _, elt := range row.Elts {
		kv, ok := elt.(*ast.KeyValueExpr)
		if !ok {
			continue
		}
		if keyID, ok := kv.Key.(*ast.Ident); ok && keyID.Name == field {
			return spacedSubtestFromLit(fset, rel, kv.Value)
		}
	}
	return SpacedSubtest{}, false
}

func extractSliceFieldSpacedSubtests(fset *token.FileSet, rel string, cl *ast.CompositeLit, field string) []SpacedSubtest {
	var out []SpacedSubtest
	for _, row := range extractTableRows(cl) {
		if sub, ok := extractRowFieldSpacedSubtest(fset, rel, row, field); ok {
			out = append(out, sub)
		}
	}
	return out
}

func exprIdentName(expr ast.Expr) string {
	if id, ok := expr.(*ast.Ident); ok && id.Name != "_" {
		return id.Name
	}
	return ""
}

func spacedSubtestsForRunArg(fset *token.FileSet, rel string, arg ast.Expr, keyVar, valVar string, cl *ast.CompositeLit) []SpacedSubtest {
	if id, ok := arg.(*ast.Ident); ok && keyVar != "" && id.Name == keyVar {
		return extractMapKeySpacedSubtests(fset, rel, cl)
	}
	sel, ok := arg.(*ast.SelectorExpr)
	if ok && valVar != "" && exprIdentName(sel.X) == valVar {
		return extractSliceFieldSpacedSubtests(fset, rel, cl, sel.Sel.Name)
	}
	return nil
}

func findSpacedRunsInRange(fset *token.FileSet, rel string, rs *ast.RangeStmt, byVar map[string]*ast.CompositeLit) []SpacedSubtest {
	cl := resolveRangeTableLit(rs.X, byVar)
	if cl == nil || rs.Body == nil {
		return nil
	}
	keyVar := exprIdentName(rs.Key)
	valVar := exprIdentName(rs.Value)
	var out []SpacedSubtest
	ast.Inspect(rs.Body, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if ok && isTestingRunCall(call) {
			out = append(out, spacedSubtestsForRunArg(fset, rel, call.Args[0], keyVar, valVar, cl)...)
		}
		return true
	})
	return out
}

func findTableSpacedSubtestsInFile(fset *token.FileSet, rel string, file *ast.File) []SpacedSubtest {
	var out []SpacedSubtest
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil || !strings.HasPrefix(fn.Name.Name, "Test") {
			continue
		}
		byVar := collectAnyTableLitsByVar(fn.Body)
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			if rs, ok := n.(*ast.RangeStmt); ok {
				out = append(out, findSpacedRunsInRange(fset, rel, rs, byVar)...)
			}
			return true
		})
	}
	return out
}

func spacedSubtestFromNode(fset *token.FileSet, rel string, n ast.Node) (SpacedSubtest, bool) {
	call, ok := n.(*ast.CallExpr)
	if !ok || !isTestingRunCall(call) {
		return SpacedSubtest{}, false
	}
	sub, ok := spacedSubtestFromLit(fset, rel, call.Args[0])
	if !ok {
		return SpacedSubtest{}, false
	}
	sub.Line = fset.Position(call.Pos()).Line
	return sub, true
}

func isTestingRunCall(call *ast.CallExpr) bool {
	if len(call.Args) < 2 {
		return false
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Run" {
		return false
	}
	recv, ok := sel.X.(*ast.Ident)
	return ok && recv.Name == "t"
}

func maxCallDepth(fn int, adjacency [][]int, seen map[int]bool) int {
	if seen[fn] {
		return 0
	}
	seen[fn] = true
	defer delete(seen, fn)
	best := 0
	for _, callee := range adjacency[fn] {
		best = max(best, 1+maxCallDepth(callee, adjacency, seen))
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

func inspectFuncDecl(fset *token.FileSet, rel string, fd *ast.FuncDecl, imports map[string]bool, contextAliases map[string]bool) *funcInfo {
	start := fset.Position(fd.Pos()).Line
	end := fset.Position(fd.End()).Line
	m := FuncMetric{
		File:       rel,
		Name:       funcDeclName(fd),
		Line:       start,
		Lines:      end - start + 1,
		Cyclomatic: 1,
		ParamCount: countNonContextParams(fd.Type.Params, contextAliases),
		FuncParams: countFuncParams(fd.Type.Params),
		Exported:   fd.Name.IsExported(),
	}
	info := &funcInfo{
		metric:   m,
		method:   fd.Recv != nil,
		bareName: fd.Name.Name,
	}
	if fd.Body == nil {
		return info
	}

	m.Cyclomatic = calcCyclomatic(fd.Body)
	m.Cognitive = calcCognitive(fd.Body, 0)
	m.MaxDepth = calcMaxDepth(fd.Body, 0)
	m.DelegatesTo = detectGoDelegatesTo(fd, m.Cognitive)
	m.singleCall = isSingleCall(fd)

	calls, entryCalls, closures := scanFuncBody(fd.Body, imports)
	m.Closures = closures
	info.metric = m
	info.calls = calls
	info.entryCalls = entryCalls
	if len(entryCalls) == 0 && fd.Name.IsExported() {
		info.entryCalls = calls
	}
	return info
}

func funcDeclName(fd *ast.FuncDecl) string {
	name := fd.Name.Name
	if fd.Recv != nil && len(fd.Recv.List) > 0 {
		return recvTypeName(fd.Recv.List[0].Type) + "." + name
	}
	return name
}

func countNonContextParams(params *ast.FieldList, contextAliases map[string]bool) int {
	if params == nil {
		return 0
	}
	total := 0
	for _, field := range params.List {
		if isContextType(field.Type, contextAliases) {
			continue
		}
		total += max(len(field.Names), 1)
	}
	return total
}

func contextImportAliases(file *ast.File) map[string]bool {
	aliases := make(map[string]bool)
	for _, imp := range file.Imports {
		path, err := strconv.Unquote(imp.Path.Value)
		if err != nil || path != "context" {
			continue
		}
		if imp.Name == nil {
			aliases["context"] = true
			continue
		}
		if imp.Name.Name != "_" {
			aliases[imp.Name.Name] = true
		}
	}
	return aliases
}

func isContextType(expr ast.Expr, aliases map[string]bool) bool {
	switch e := expr.(type) {
	case *ast.ParenExpr:
		return isContextType(e.X, aliases)
	case *ast.SelectorExpr:
		pkg, ok := e.X.(*ast.Ident)
		return ok && e.Sel.Name == "Context" && aliases[pkg.Name]
	case *ast.Ident:
		return aliases["."] && e.Name == "Context"
	}
	return false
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

func recordStructDecls(fset *token.FileSet, rel string, gd *ast.GenDecl, pkg *packageData) {
	if gd.Tok != token.TYPE {
		return
	}
	for _, spec := range gd.Specs {
		ts, ok := spec.(*ast.TypeSpec)
		if !ok {
			continue
		}
		st, ok := ts.Type.(*ast.StructType)
		if !ok {
			continue
		}
		recordFieldListTypeRefs(st.Fields, pkg.fieldTypeRefs)
		if ts.Name.IsExported() {
			continue
		}
		pkg.structs = append(pkg.structs, structDecl{
			file:   rel,
			line:   fset.Position(ts.Pos()).Line,
			name:   ts.Name.Name,
			hasTag: hasSerializationTag(st.Fields),
		})
	}
}

func hasSerializationTag(fields *ast.FieldList) bool {
	if fields == nil {
		return false
	}
	for _, f := range fields.List {
		if f.Tag == nil {
			continue
		}
		v := f.Tag.Value
		if strings.Contains(v, "json:") || strings.Contains(v, "yaml:") ||
			strings.Contains(v, "mapstructure:") || strings.Contains(v, "db:") ||
			strings.Contains(v, "toml:") || strings.Contains(v, "xml:") {
			return true
		}
	}
	return false
}

func recordValueDeclTypeRefs(gd *ast.GenDecl, pkg *packageData) {
	if gd.Tok != token.VAR && gd.Tok != token.CONST {
		return
	}
	seen := make(map[string]bool)
	for _, spec := range gd.Specs {
		vs, ok := spec.(*ast.ValueSpec)
		if !ok {
			continue
		}
		collectExprTypeNames(vs.Type, seen)
		for _, val := range vs.Values {
			collectBodyTypeRefs(val, seen)
		}
	}
	for name := range seen {
		pkg.varTypeRefs[name]++
	}
}

func recordFuncTypeUsage(fd *ast.FuncDecl, pkg *packageData) {
	if fd.Recv != nil && len(fd.Recv.List) > 0 {
		recv := recvTypeName(fd.Recv.List[0].Type)
		if recv != "" {
			pkg.methodReceivers[recv]++
		}
	}
	paramSeen := make(map[string]bool)
	collectFieldListTypes(fd.Type.Params, paramSeen)
	for name := range paramSeen {
		pkg.paramTypeRefs[name]++
	}
	directParamSeen := make(map[string]bool)
	collectDirectFieldListTypes(fd.Type.Params, directParamSeen)
	for name := range directParamSeen {
		pkg.directParamTypeRefs[name]++
	}
	resSeen := make(map[string]bool)
	collectFieldListTypes(fd.Type.Results, resSeen)
	for name := range resSeen {
		pkg.resultTypeRefs[name]++
	}
	if fd.Body == nil {
		return
	}
	bodySeen := make(map[string]bool)
	collectBodyTypeRefs(fd.Body, bodySeen)
	for name := range bodySeen {
		pkg.bodyTypeUsers[name]++
	}
}

func collectBodyTypeRefs(node ast.Node, seen map[string]bool) {
	if node == nil {
		return
	}
	ast.Inspect(node, func(n ast.Node) bool {
		collectBodyTypeNode(n, seen)
		return true
	})
}

func collectBodyTypeNode(n ast.Node, seen map[string]bool) {
	switch x := n.(type) {
	case *ast.CompositeLit:
		collectExprTypeNames(x.Type, seen)
	case *ast.ValueSpec:
		collectExprTypeNames(x.Type, seen)
	case *ast.TypeAssertExpr:
		collectExprTypeNames(x.Type, seen)
	case *ast.CallExpr:
		collectCallTypeRefs(x, seen)
	case *ast.FuncType:
		collectFieldListTypes(x.Params, seen)
		collectFieldListTypes(x.Results, seen)
	case *ast.TypeSwitchStmt:
		collectTypeSwitchRefs(x, seen)
	case *ast.TypeSpec:
		collectExprTypeNames(x.Type, seen)
	}
}

func collectCallTypeRefs(call *ast.CallExpr, seen map[string]bool) {
	if id, ok := call.Fun.(*ast.Ident); ok && (id.Name == "new" || id.Name == "make") {
		if len(call.Args) > 0 {
			collectExprTypeNames(call.Args[0], seen)
		}
		return
	}
	if name := directTypeName(call.Fun); name != "" {
		seen[name] = true
	}
}

func collectTypeSwitchRefs(sw *ast.TypeSwitchStmt, seen map[string]bool) {
	for _, stmt := range sw.Body.List {
		clause, ok := stmt.(*ast.CaseClause)
		if !ok {
			continue
		}
		for _, expr := range clause.List {
			collectExprTypeNames(expr, seen)
		}
	}
}

func recordFieldListTypeRefs(fields *ast.FieldList, counts map[string]int) {
	seen := make(map[string]bool)
	collectFieldListTypes(fields, seen)
	for name := range seen {
		counts[name]++
	}
}

func collectFieldListTypes(fields *ast.FieldList, seen map[string]bool) {
	if fields == nil {
		return
	}
	for _, f := range fields.List {
		collectExprTypeNames(f.Type, seen)
	}
}

func collectDirectFieldListTypes(fields *ast.FieldList, seen map[string]bool) {
	if fields == nil {
		return
	}
	for _, f := range fields.List {
		if name := directTypeName(f.Type); name != "" {
			seen[name] = true
		}
	}
}

func directTypeName(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.Ident:
		return e.Name
	case *ast.ParenExpr:
		return directTypeName(e.X)
	case *ast.StarExpr:
		return directTypeName(e.X)
	case *ast.IndexExpr:
		return directTypeName(e.X)
	case *ast.IndexListExpr:
		return directTypeName(e.X)
	}
	return ""
}

func collectExprTypeNames(expr ast.Expr, seen map[string]bool) {
	if expr == nil {
		return
	}
	ast.Inspect(expr, func(n ast.Node) bool {
		if _, isSel := n.(*ast.SelectorExpr); isSel {
			return false
		}
		if id, ok := n.(*ast.Ident); ok {
			seen[id.Name] = true
		}
		return true
	})
}

func findSingleUseStructs(pkg *packageData) []SingleUseStruct {
	out := make([]SingleUseStruct, 0)
	for _, s := range pkg.structs {
		if !isOneShotParamBag(s, pkg) {
			continue
		}
		out = append(out, SingleUseStruct{
			File:    s.file,
			Line:    s.line,
			Name:    s.name,
			SigRefs: pkg.paramTypeRefs[s.name],
		})
	}
	return out
}

func isOneShotParamBag(s structDecl, pkg *packageData) bool {
	if s.hasTag || pkg.methodReceivers[s.name] > 0 || pkg.fieldTypeRefs[s.name] > 0 || pkg.varTypeRefs[s.name] > 0 {
		return false
	}
	if pkg.paramTypeRefs[s.name] != 1 || pkg.directParamTypeRefs[s.name] == 0 || pkg.resultTypeRefs[s.name] > 0 {
		return false
	}
	return pkg.bodyTypeUsers[s.name] <= 1
}

func importAliases(file *ast.File) map[string]bool {
	aliases := make(map[string]bool, len(file.Imports))
	for _, imp := range file.Imports {
		if imp.Name != nil {
			if imp.Name.Name == "_" || imp.Name.Name == "." {
				continue
			}
			aliases[imp.Name.Name] = true
			continue
		}
		path, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			continue
		}
		aliases[importBase(path)] = true
	}
	return aliases
}

func importBase(importPath string) string {
	if i := strings.LastIndexByte(importPath, '/'); i >= 0 {
		return importPath[i+1:]
	}
	return importPath
}

func scanFuncBody(body *ast.BlockStmt, imports map[string]bool) ([]callRef, []callRef, int) {
	var entryCalls []callRef
	calleeSet := map[callRef]bool{}
	closures := 0

	ast.Inspect(body, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.FuncLit:
			closures++
		case *ast.KeyValueExpr:
			if ident, ok := x.Key.(*ast.Ident); ok && (ident.Name == "RunE" || ident.Name == "Run") {
				entryCalls = append(entryCalls, extractCallRefs(x.Value, imports)...)
			}
		case *ast.CallExpr:
			if ref, ok := callRefFor(x.Fun, imports); ok {
				calleeSet[ref] = true
			}
		}
		return true
	})

	calls := make([]callRef, 0, len(calleeSet))
	for ref := range calleeSet {
		calls = append(calls, ref)
	}
	return calls, entryCalls, closures
}

func extractCallRefs(node ast.Node, imports map[string]bool) []callRef {
	var refs []callRef
	ast.Inspect(node, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if ref, ok := callRefFor(call.Fun, imports); ok {
			refs = append(refs, ref)
		}
		return true
	})
	return refs
}

func callRefFor(expr ast.Expr, imports map[string]bool) (callRef, bool) {
	switch e := expr.(type) {
	case *ast.Ident:
		return callRef{kind: callFunc, name: e.Name}, true
	case *ast.SelectorExpr:
		if id, ok := e.X.(*ast.Ident); ok && imports[id.Name] {
			return callRef{}, false
		}
		return callRef{kind: callMethod, name: e.Sel.Name}, true
	case *ast.IndexExpr:
		return callRefFor(e.X, imports)
	case *ast.IndexListExpr:
		return callRefFor(e.X, imports)
	}
	return callRef{}, false
}

func recvTypeName(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.StarExpr:
		return recvTypeName(e.X)
	case *ast.Ident:
		return e.Name
	case *ast.IndexExpr:
		return recvTypeName(e.X)
	case *ast.IndexListExpr:
		return recvTypeName(e.X)
	}
	return ""
}

func isSingleCall(fd *ast.FuncDecl) bool {
	if fd.Body == nil || len(fd.Body.List) != 1 {
		return false
	}
	switch stmt := fd.Body.List[0].(type) {
	case *ast.ReturnStmt:
		if len(stmt.Results) != 1 {
			return false
		}
		_, ok := stmt.Results[0].(*ast.CallExpr)
		return ok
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
		return 1 + nesting + countBoolOps(n.Cond) + cognitiveFuncLits(n.Cond, nesting) + calcCognitive(n.Body, nesting+1)
	case *ast.LabeledStmt:
		return calcCognitive(n.Stmt, nesting)
	case *ast.ReturnStmt:
		return cognitiveExprs(n.Results, nesting)
	case *ast.DeferStmt:
		return cognitiveFuncLits(n.Call, nesting)
	case *ast.GoStmt:
		return cognitiveFuncLits(n.Call, nesting)
	default:
		return calcCognitiveBranchOrLeaf(node, nesting)
	}
}

func calcCognitiveBranchOrLeaf(node ast.Node, nesting int) int {
	switch n := node.(type) {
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
		return cognitiveExprs(n.Rhs, nesting)
	case *ast.DeclStmt:
		return cognitiveDecl(n.Decl, nesting)
	case *ast.SendStmt:
		return cognitiveFuncLits(n.Chan, nesting) + cognitiveFuncLits(n.Value, nesting)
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
	score := 1 + nesting + countBoolOps(n.Cond) + cognitiveFuncLits(n.Cond, nesting) + calcCognitive(n.Body, nesting+1)
	if n.Else == nil {
		return score
	}
	if _, isElseIf := n.Else.(*ast.IfStmt); isElseIf {
		return score + calcCognitive(n.Else, nesting)
	}
	return score + 1 + calcCognitive(n.Else, nesting+1)
}

func cognitiveDecl(decl ast.Decl, nesting int) int {
	gd, ok := decl.(*ast.GenDecl)
	if !ok {
		return 0
	}
	score := 0
	for _, spec := range gd.Specs {
		vs, ok := spec.(*ast.ValueSpec)
		if !ok {
			continue
		}
		score += cognitiveExprs(vs.Values, nesting)
	}
	return score
}

func cognitiveExprs(exprs []ast.Expr, nesting int) int {
	score := 0
	for _, expr := range exprs {
		score += cognitiveFuncLits(expr, nesting)
	}
	return score
}

func cognitiveFuncLits(expr ast.Expr, nesting int) int {
	if expr == nil {
		return 0
	}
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
	return countBoolSequence(expr, token.ILLEGAL)
}

func countBoolSequence(expr ast.Expr, parent token.Token) int {
	switch e := expr.(type) {
	case *ast.ParenExpr:
		return countBoolSequence(e.X, parent)
	case *ast.UnaryExpr:
		return countBoolSequence(e.X, parent)
	}
	binary, ok := expr.(*ast.BinaryExpr)
	if !ok || (binary.Op != token.LAND && binary.Op != token.LOR) {
		return 0
	}
	score := 0
	if binary.Op != parent {
		score = 1
	}
	return score + countBoolSequence(binary.X, binary.Op) + countBoolSequence(binary.Y, binary.Op)
}
