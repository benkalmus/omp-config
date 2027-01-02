package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"mvdan.cc/sh/v3/syntax"
)

type cliOptions struct {
	dir              string
	unit             string
	reference        string
	shallow          bool
	fileFilter       string
	timeoutMs        int
	dupInterfaces    bool
	dupConfigs       bool
	minFileCog       int
	splitFileCog     int
	testSkipWrappers []string
}

type Summary struct {
	ProductionLines    int `json:"productionLines"`
	TotalCognitive     int `json:"totalCognitive"`
	TotalCyclomatic    int `json:"totalCyclomatic"`
	FuncCount          int `json:"funcCount"`
	MaxCyclomatic      int `json:"maxCyclomatic"`
	MaxCognitive       int `json:"maxCognitive"`
	PassThroughCount   int `json:"passThroughCount"`
	SingleUseCount     int `json:"singleUseCount"`
	SpacedSubtestCount int `json:"spacedSubtestCount"`
	SuppressionCount   int `json:"suppressionCount"`
	TestSkipCount      int `json:"testSkipCount"`
	DeadPrivateCount   int `json:"deadPrivateCount"`
	HotspotCount       int `json:"hotspotCount"`
	ElapsedMs          int `json:"elapsedMs"`
	FilesLoaded        int `json:"filesLoaded"`
}

type TestFunction struct {
	File string `json:"file"`
	Name string `json:"name"`
	Line int    `json:"line"`
}

type SpacedSubtest struct {
	File string `json:"file"`
	Line int    `json:"line"`
	Name string `json:"name"`
}

type FindingSpan struct {
	File      string `json:"file"`
	StartLine int    `json:"startLine"`
	EndLine   int    `json:"endLine"`
}

type RuleFinding struct {
	File     string       `json:"file"`
	Line     int          `json:"line"`
	Rule     string       `json:"rule"`
	Severity string       `json:"severity"`
	Symbol   string       `json:"symbol,omitempty"`
	Message  string       `json:"message"`
	Source   string       `json:"source"`
	Value    int          `json:"value,omitempty"`
	SpanA    *FindingSpan `json:"spanA,omitempty"`
	SpanB    *FindingSpan `json:"spanB,omitempty"`
}

type Report struct {
	Summary        Summary          `json:"summary"`
	Functions      []FunctionMetric `json:"functions"`
	TestFunctions  []TestFunction   `json:"testFunctions"`
	SingleUse      []struct{}       `json:"singleUse"`
	SpacedSubtests []SpacedSubtest  `json:"spacedSubtests"`
	Suppressions   []DirectiveMatch `json:"suppressions"`
	TestSkips      []DirectiveMatch `json:"testSkips"`
	DeadPrivate    []DeadPrivate    `json:"deadPrivate"`
	RuleFindings   []RuleFinding    `json:"ruleFindings"`
}

type parsedScript struct {
	rel         string
	src         []byte
	lines       []string
	shebang     string
	dialect     syntax.LangVariant
	file        *syntax.File
	isTest      bool
	isSourced   bool
	syntaxError *RuleFinding
}

var (
	skipDirNames = map[string]bool{
		".git":          true,
		"node_modules":  true,
		"vendor":        true,
		"third_party":   true,
		"site-packages": true,
		"dist":          true,
		"build":         true,
		"out":           true,
		".venv":         true,
		"venv":          true,
		".eggs":         true,
		"testdata":      true,
	}
	shellExts = map[string]bool{
		".sh":   true,
		".bash": true,
		".bats": true,
	}
	shebangShellRe = regexp.MustCompile(`^#!\s*(?:\S*/)?(?:env\s+(?:-S\s+)?)?(bash|dash|ksh|sh|bats)\b`)
	shebangZshRe   = regexp.MustCompile(`^#!\s*(?:\S*/)?(?:env\s+(?:-S\s+)?)?zsh\b`)
)

func main() {
	opts := parseFlags(os.Args[1:])
	rep, err := runAnalysis(opts)
	if err != nil {
		fmt.Fprintf(os.Stderr, "shcheck: %v\n", err)
		os.Exit(1)
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(rep); err != nil {
		fmt.Fprintf(os.Stderr, "shcheck: encode report: %v\n", err)
		os.Exit(1)
	}
}

func parseFlags(args []string) cliOptions {
	fs := flag.NewFlagSet("shcheck", flag.ExitOnError)
	opts := cliOptions{}
	var skipWrappers string
	fs.StringVar(&opts.dir, "dir", ".", "root directory to scan")
	fs.StringVar(&opts.unit, "unit", ".", "relative unit directory inside -dir")
	fs.StringVar(&opts.reference, "reference", "unit", "reference scope: unit|package|repo")
	fs.BoolVar(&opts.shallow, "shallow", false, "only scan direct files in -dir when reference is unit")
	fs.StringVar(&opts.fileFilter, "file", "", "optional basename or unit-relative path filter")
	fs.IntVar(&opts.timeoutMs, "timeout-ms", 15000, "analysis timeout in milliseconds")
	fs.BoolVar(&opts.dupInterfaces, "dup-interfaces", false, "accepted no-op for CLI parity")
	fs.BoolVar(&opts.dupConfigs, "dup-configs", true, "accepted for CLI parity")
	fs.IntVar(&opts.minFileCog, "min-file-cog", 12, "minimum cognitive complexity for sourced helper files")
	fs.IntVar(&opts.splitFileCog, "split-file-cog", 60, "minimum caller cognitive complexity before helper file split")
	fs.StringVar(&skipWrappers, "test-skip-wrappers", "", "comma-separated custom test skip wrapper commands")
	_ = fs.Parse(args)
	opts.testSkipWrappers = splitCSV(skipWrappers)
	return opts
}

func splitCSV(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func newEmptyReport() Report {
	return Report{
		Functions:      make([]FunctionMetric, 0),
		TestFunctions:  make([]TestFunction, 0),
		SingleUse:      make([]struct{}, 0),
		SpacedSubtests: make([]SpacedSubtest, 0),
		Suppressions:   make([]DirectiveMatch, 0),
		TestSkips:      make([]DirectiveMatch, 0),
		DeadPrivate:    make([]DeadPrivate, 0),
		RuleFindings:   make([]RuleFinding, 0),
	}
}

func runAnalysis(opts cliOptions) (Report, error) {
	started := time.Now()
	root, err := filepath.Abs(opts.dir)
	if err != nil {
		return Report{}, err
	}
	scripts, err := discoverAndParse(root, opts, started)
	if err != nil {
		return Report{}, err
	}
	markSourcedFiles(scripts)
	rep := newEmptyReport()
	rep.Summary.FilesLoaded = len(scripts)
	collectAllMetricsAndRules(scripts, opts, &rep)
	filterAndSortReport(&rep, scripts, opts)
	computeSummary(&rep, scripts, opts, started)
	return rep, nil
}

func discoverAndParse(root string, opts cliOptions, started time.Time) ([]*parsedScript, error) {
	if opts.shallow && opts.reference == "unit" {
		return discoverShallowScripts(root)
	}
	deadline := time.Time{}
	if opts.timeoutMs > 0 {
		deadline = started.Add(time.Duration(opts.timeoutMs) * time.Millisecond)
	}
	scripts := make([]*parsedScript, 0)
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		return walkRecursiveScript(root, path, d, walkErr, deadline, &scripts)
	})
	if err != nil {
		return nil, err
	}
	sort.Slice(scripts, func(i, j int) bool {
		return scripts[i].rel < scripts[j].rel
	})
	return scripts, nil
}

func discoverShallowScripts(root string) ([]*parsedScript, error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	scripts := make([]*parsedScript, 0, len(entries))
	for _, entry := range entries {
		if !entry.Type().IsRegular() {
			continue
		}
		if sc, ok := loadShellScript(root, filepath.Join(root, entry.Name())); ok {
			scripts = append(scripts, sc)
		}
	}
	sort.Slice(scripts, func(i, j int) bool {
		return scripts[i].rel < scripts[j].rel
	})
	return scripts, nil
}

func shouldSkipShellDir(root, path, name string) bool {
	if path == root {
		return false
	}
	if skipDirNames[name] {
		return true
	}
	_, err := os.Stat(filepath.Join(path, ".git"))
	return err == nil
}

func walkRecursiveScript(root, path string, d fs.DirEntry, walkErr error, deadline time.Time, scripts *[]*parsedScript) error {
	if walkErr != nil {
		return walkErr
	}
	if !deadline.IsZero() && time.Now().After(deadline) {
		return fs.SkipAll
	}
	if d.IsDir() {
		if shouldSkipShellDir(root, path, d.Name()) {
			return fs.SkipDir
		}
		return nil
	}
	if d.Type().IsRegular() {
		if sc, ok := loadShellScript(root, path); ok {
			*scripts = append(*scripts, sc)
		}
	}
	return nil
}

func cleanRelUnit(unit string) string {
	cleaned := filepath.ToSlash(filepath.Clean(unit))
	if cleaned == "." || cleaned == "" {
		return ""
	}
	return strings.TrimPrefix(cleaned, "./")
}

func loadShellScript(root, absPath string) (*parsedScript, bool) {
	ext := strings.ToLower(filepath.Ext(absPath))
	firstLine, ok := readFirstLine(absPath)
	if !ok || shebangZshRe.MatchString(firstLine) {
		return nil, false
	}
	shebangLang := extractShebangShell(firstLine)
	if !shellExts[ext] && (ext != "" || shebangLang == "") {
		return nil, false
	}
	src, err := os.ReadFile(absPath)
	if err != nil {
		return nil, false
	}
	relPath, err := filepath.Rel(root, absPath)
	if err != nil {
		relPath = filepath.Base(absPath)
	}
	rel := filepath.ToSlash(relPath)
	sc := &parsedScript{
		rel:     rel,
		src:     src,
		lines:   strings.Split(string(src), "\n"),
		shebang: shebangLang,
		dialect: chooseLangVariant(ext, shebangLang),
		isTest:  isTestShellFile(filepath.Base(rel)),
	}
	parseScriptFile(sc)
	return sc, true
}

func readFirstLine(path string) (string, bool) {
	f, err := os.Open(path)
	if err != nil {
		return "", false
	}
	defer f.Close()
	buf := make([]byte, 256)
	n, err := f.Read(buf)
	if n == 0 && err != nil {
		return "", false
	}
	chunk := buf[:n]
	if bytes.IndexByte(chunk, 0) >= 0 {
		return "", false
	}
	if idx := bytes.IndexByte(chunk, '\n'); idx >= 0 {
		chunk = chunk[:idx]
	}
	return strings.TrimRight(string(chunk), "\r"), true
}

func extractShebangShell(firstLine string) string {
	m := shebangShellRe.FindStringSubmatch(firstLine)
	if len(m) < 2 {
		return ""
	}
	return m[1]
}

func chooseLangVariant(ext, shebangLang string) syntax.LangVariant {
	if ext == ".bats" || shebangLang == "bats" {
		return syntax.LangBats
	}
	if shebangLang == "sh" || shebangLang == "dash" {
		return syntax.LangPOSIX
	}
	if shebangLang == "ksh" {
		return syntax.LangMirBSDKorn
	}
	return syntax.LangBash
}

func isTestShellFile(base string) bool {
	lower := strings.ToLower(base)
	if strings.HasSuffix(lower, ".bats") {
		return true
	}
	if strings.HasPrefix(lower, "test_") && (strings.HasSuffix(lower, ".sh") || strings.HasSuffix(lower, ".bash")) {
		return true
	}
	return strings.HasSuffix(lower, "_test.sh") || strings.HasSuffix(lower, "_test.bash")
}

func isLibraryScript(sc *parsedScript) bool {
	if sc.isTest {
		return false
	}
	base := strings.ToLower(filepath.Base(sc.rel))
	if strings.Contains(base, "lib") || strings.HasSuffix(base, ".env.sh") || strings.Contains(base, "completion") {
		return true
	}
	return sc.shebang == ""
}

func parseScriptFile(sc *parsedScript) {
	parser := syntax.NewParser(syntax.Variant(sc.dialect), syntax.KeepComments(true))
	f, err := parser.Parse(bytes.NewReader(sc.src), sc.rel)
	if err != nil {
		line := 1
		var pe syntax.ParseError
		if errors.As(err, &pe) && pe.Pos.Line() > 0 {
			line = int(pe.Pos.Line())
		}
		sc.syntaxError = &RuleFinding{
			File:     sc.rel,
			Line:     line,
			Rule:     "sh-syntax",
			Severity: "error",
			Message:  err.Error(),
			Source:   "shcheck:syntax",
		}
		return
	}
	sc.file = f
}

func isInUnit(rel, unitPrefix string) bool {
	if unitPrefix == "" {
		return true
	}
	return rel == unitPrefix || strings.HasPrefix(rel, unitPrefix+"/")
}

func matchesFilter(rel, unitPrefix, filter string) bool {
	if !isInUnit(rel, unitPrefix) {
		return false
	}
	if filter == "" {
		return true
	}
	norm := filepath.ToSlash(filepath.Clean(filter))
	if rel == norm || filepath.Base(rel) == norm {
		return true
	}
	if unitPrefix != "" && rel == unitPrefix+"/"+norm {
		return true
	}
	return false
}

func collectAllMetricsAndRules(scripts []*parsedScript, opts cliOptions, rep *Report) {
	for _, sc := range scripts {
		if sc.syntaxError != nil {
			rep.RuleFindings = append(rep.RuleFindings, *sc.syntaxError)
			continue
		}
		if sc.file == nil {
			continue
		}
		rep.Suppressions = append(rep.Suppressions, extractSuppressions(sc)...)
		if sc.isTest {
			collectTestScriptData(sc, opts.testSkipWrappers, rep)
			rep.RuleFindings = append(rep.RuleFindings, scanTestDesignRules(sc)...)
			continue
		}
		collectProdScriptData(sc, rep)
		rep.RuleFindings = append(rep.RuleFindings, scanProdDesignRules(sc)...)
	}
	rep.RuleFindings = append(rep.RuleFindings, findFragmentAndSplitFindings(scripts, opts)...)
	rep.RuleFindings = append(rep.RuleFindings, findDupCodeFindings(scripts)...)
}

func filterAndSortReport(rep *Report, scripts []*parsedScript, opts cliOptions) {
	unitPrefix := cleanRelUnit(opts.unit)
	keep := func(rel string) bool {
		return matchesFilter(rel, unitPrefix, opts.fileFilter)
	}
	rep.Functions = filterSlice(rep.Functions, func(x FunctionMetric) bool { return keep(x.File) })
	rep.TestFunctions = filterSlice(rep.TestFunctions, func(x TestFunction) bool { return keep(x.File) })
	rep.SpacedSubtests = filterSlice(rep.SpacedSubtests, func(x SpacedSubtest) bool { return keep(x.File) })
	rep.Suppressions = filterSlice(rep.Suppressions, func(x DirectiveMatch) bool { return keep(x.File) })
	rep.TestSkips = filterSlice(rep.TestSkips, func(x DirectiveMatch) bool { return keep(x.File) })
	rep.DeadPrivate = filterSlice(rep.DeadPrivate, func(x DeadPrivate) bool { return keep(x.File) })
	rep.RuleFindings = filterSlice(rep.RuleFindings, func(x RuleFinding) bool { return keep(x.File) })
	sortReport(rep)
}

func filterSlice[T any](items []T, pred func(T) bool) []T {
	out := make([]T, 0, len(items))
	for _, it := range items {
		if pred(it) {
			out = append(out, it)
		}
	}
	return out
}

func sortReport(rep *Report) {
	sort.Slice(rep.Functions, func(i, j int) bool {
		if rep.Functions[i].File != rep.Functions[j].File {
			return rep.Functions[i].File < rep.Functions[j].File
		}
		return rep.Functions[i].Line < rep.Functions[j].Line
	})
	sort.Slice(rep.RuleFindings, func(i, j int) bool {
		a, b := rep.RuleFindings[i], rep.RuleFindings[j]
		if a.File != b.File {
			return a.File < b.File
		}
		if a.Line != b.Line {
			return a.Line < b.Line
		}
		return a.Rule < b.Rule
	})
}

func computeSummary(rep *Report, scripts []*parsedScript, opts cliOptions, started time.Time) {
	unitPrefix := cleanRelUnit(opts.unit)
	prodLines := 0
	for _, sc := range scripts {
		if !sc.isTest && matchesFilter(sc.rel, unitPrefix, opts.fileFilter) {
			prodLines += countProductionLines(sc.src)
		}
	}
	s := &rep.Summary
	s.ProductionLines = prodLines
	s.FuncCount = len(rep.Functions)
	s.SpacedSubtestCount = len(rep.SpacedSubtests)
	s.SuppressionCount = len(rep.Suppressions)
	s.TestSkipCount = len(rep.TestSkips)
	s.DeadPrivateCount = len(rep.DeadPrivate)
	for _, fn := range rep.Functions {
		s.TotalCognitive += fn.Cognitive
		s.TotalCyclomatic += fn.Cyclomatic
		if fn.Cyclomatic > s.MaxCyclomatic {
			s.MaxCyclomatic = fn.Cyclomatic
		}
		if fn.Cognitive > s.MaxCognitive {
			s.MaxCognitive = fn.Cognitive
		}
		if fn.PassThrough {
			s.PassThroughCount++
		}
		if fn.Cyclomatic > 10 || fn.Cognitive > 15 {
			s.HotspotCount++
		}
	}
	s.ElapsedMs = int(time.Since(started).Milliseconds())
}
