package main

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

const (
	hotspotCognitive  = 15
	hotspotCyclomatic = 15
)

type ReportSummary struct {
	ProductionFiles      int `json:"production_files"`
	TestFiles            int `json:"test_files"`
	ProductionLines      int `json:"production_lines"`
	TestLines            int `json:"test_lines"`
	FuncCount            int `json:"func_count"`
	MaxCyclomatic        int `json:"max_cyclomatic"`
	TotalCyclomatic      int `json:"total_cyclomatic"`
	MaxCognitive         int `json:"max_cognitive"`
	TotalCognitive       int `json:"total_cognitive"`
	MaxNestingDepth      int `json:"max_nesting_depth"`
	MaxEntryCallDepth    int `json:"max_entry_call_depth"`
	MaxParams            int `json:"max_params"`
	PassThroughCount     int `json:"pass_through_count"`
	SingleUseStructCount int `json:"single_use_struct_count"`
	SpacedSubtestCount   int `json:"spaced_subtest_count"`
	NolintCount          int `json:"nolint_count"`
	TestSkipCount        int `json:"test_skip_count"`
	DeadUnexportedCount  int `json:"dead_unexported_count"`
	HotspotCount         int `json:"hotspot_count"`
}

type FuncChange struct {
	Key    string         `json:"key"`
	Before FuncMetric     `json:"before"`
	After  FuncMetric     `json:"after"`
	Deltas map[string]int `json:"deltas"`
}

type FuncDiff struct {
	Added   []FuncMetric `json:"added"`
	Removed []FuncMetric `json:"removed"`
	Changed []FuncChange `json:"changed"`
}

type DiffReport struct {
	BaseRev             string              `json:"base_rev"`
	RootDir             string              `json:"root_dir"`
	Before              ReportSummary       `json:"before"`
	After               ReportSummary       `json:"after"`
	Delta               ReportSummary       `json:"delta"`
	Functions           FuncDiff            `json:"functions"`
	AddedImports        map[string][]string `json:"added_imports,omitempty"`
	AddedNolints        []DirectiveHit      `json:"added_nolints,omitempty"`
	AddedTestSkips      []DirectiveHit      `json:"added_test_skips,omitempty"`
	AddedDeadUnexported []DeadSymbol        `json:"added_dead_unexported,omitempty"`
	BeforeRuleFindings  []RuleFinding       `json:"before_rule_findings,omitempty"`
	AfterRuleFindings   []RuleFinding       `json:"after_rule_findings,omitempty"`
}

func analyzeWorktreeDiff(root, baseRev, fileFilter, rootFunc string, shallow bool) (DiffReport, error) {
	before, err := analyzeGitBase(root, baseRev, fileFilter, rootFunc, shallow)
	if err != nil {
		return DiffReport{}, err
	}
	after, err := analyzeDirWithBase(root, fileFilter, rootFunc, shallow, before.FileStats)
	if err != nil {
		return DiffReport{}, err
	}
	return buildDiffReport(baseRev, root, before, after), nil
}

func analyzeStagedDiff(root, baseRev, fileFilter, rootFunc string, shallow bool) (DiffReport, error) {
	stagedDir, cleanupStaged, err := exportGitIndex(root, shallow)
	if err != nil {
		return DiffReport{}, err
	}
	defer cleanupStaged()
	before, err := analyzeGitBase(root, baseRev, fileFilter, rootFunc, shallow)
	if err != nil {
		return DiffReport{}, err
	}
	after, err := analyzeDirWithBase(stagedDir, fileFilter, rootFunc, shallow, before.FileStats)
	if err != nil {
		return DiffReport{}, err
	}
	return buildDiffReport(baseRev, root, before, after), nil
}

func analyzeGitBase(repoRoot, baseRev, fileFilter, rootFunc string, shallow bool) (Report, error) {
	baseDir, cleanup, err := exportGitBase(repoRoot, baseRev, shallow)
	if err != nil {
		return Report{}, err
	}
	defer cleanup()
	return analyzeBaseDir(baseDir, fileFilter, rootFunc, shallow)
}

func analyzeDirWithBase(root, fileFilter, rootFunc string, shallow bool, baseStats map[string]FileStat) (Report, error) {
	prevBase := activeDupOptions.baseFileStats
	activeDupOptions.baseFileStats = baseStats
	defer func() { activeDupOptions.baseFileStats = prevBase }()
	return analyzeDir(root, fileFilter, rootFunc, shallow)
}

func exportGitIndex(root string, shallow bool) (string, func(), error) {
	repoTop, relDir, err := resolveGitRepoDir(root)
	if err != nil {
		return "", nil, err
	}
	tmpDir, err := os.MkdirTemp("", "astcheck-index-*")
	if err != nil {
		return "", nil, err
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }
	if err := copyGitIndexFiles(repoTop, relDir, tmpDir, shallow); err != nil {
		cleanup()
		return "", nil, err
	}
	return tmpDir, cleanup, nil
}

func copyGitIndexFiles(repoTop, relDir, tmpDir string, shallow bool) error {
	args := []string{"ls-files", "--cached"}
	prefix := ""
	if relDir != "." {
		slashDir := filepath.ToSlash(relDir)
		args = append(args, "--", slashDir)
		prefix = slashDir + "/"
	}
	out, err := gitStdout(repoTop, args...)
	if err != nil {
		return fmt.Errorf("git ls-files: %w", err)
	}
	var entries []gitBatchEntry
	for _, line := range strings.Split(out, "\n") {
		repoRel := strings.TrimSpace(line)
		localRel, ok := indexLocalGoPath(repoRel, prefix, shallow)
		if ok {
			entries = append(entries, gitBatchEntry{spec: ":" + repoRel, dst: filepath.Join(tmpDir, filepath.FromSlash(localRel))})
		}
	}
	return writeGitFilesBatch(repoTop, entries)
}

func indexLocalGoPath(repoRel, prefix string, shallow bool) (string, bool) {
	if repoRel == "" || (prefix != "" && !strings.HasPrefix(repoRel, prefix)) {
		return "", false
	}
	localRel := strings.TrimPrefix(repoRel, prefix)
	if shallow && strings.Contains(localRel, "/") {
		return "", false
	}
	return localRel, isIncludedGoPath(localRel)
}

func resolveGitRepoDir(root string) (repoTop, relDir string, err error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", "", err
	}
	if resolved, err := filepath.EvalSymlinks(absRoot); err == nil {
		absRoot = resolved
	}
	repoTop, err = gitStdout(absRoot, "rev-parse", "--show-toplevel")
	if err != nil {
		return "", "", fmt.Errorf("git rev-parse --show-toplevel: %w", err)
	}
	if resolved, err := filepath.EvalSymlinks(repoTop); err == nil {
		repoTop = resolved
	}
	relDir, err = filepath.Rel(repoTop, absRoot)
	if err != nil || strings.HasPrefix(relDir, "..") {
		return "", "", fmt.Errorf("dir %q is outside git repo %q", absRoot, repoTop)
	}
	return repoTop, relDir, nil
}

func analyzeBaseDir(baseDir, fileFilter, rootFunc string, shallow bool) (Report, error) {
	before, err := analyzeDir(baseDir, fileFilter, rootFunc, shallow)
	if err == nil {
		return before, nil
	}
	// A newly added file or root function does not exist in baseRev; treat base as empty.
	if fileFilter != "" || rootFunc != "" {
		return Report{RootDir: baseDir}, nil
	}
	return before, err
}

func exportGitBase(root, baseRev string, shallow bool) (string, func(), error) {
	repoTop, relDir, err := resolveGitRepoDir(root)
	if err != nil {
		return "", nil, err
	}
	if _, err := gitStdout(repoTop, "rev-parse", "--verify", baseRev+"^{commit}"); err != nil {
		return "", nil, fmt.Errorf("invalid base revision %q: %w", baseRev, err)
	}
	tmpDir, err := os.MkdirTemp("", "astcheck-base-*")
	if err != nil {
		return "", nil, err
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }
	if err := copyGitGoFiles(repoTop, relDir, baseRev, tmpDir, shallow); err != nil {
		cleanup()
		return "", nil, err
	}
	return tmpDir, cleanup, nil
}

func copyGitGoFiles(repoTop, relDir, baseRev, tmpDir string, shallow bool) error {
	treeSpec, blobPrefix := gitTreeSpecs(baseRev, relDir)
	if relDir != "." {
		if _, err := gitStdout(repoTop, "cat-file", "-e", treeSpec); err != nil {
			// Directory does not exist in baseRev (newly added package).
			return nil
		}
	}
	args := []string{"ls-tree", "--name-only"}
	if !shallow {
		args = append(args, "-r")
	}
	args = append(args, treeSpec)
	out, err := gitStdout(repoTop, args...)
	if err != nil {
		return fmt.Errorf("git ls-tree %s: %w", treeSpec, err)
	}
	var entries []gitBatchEntry
	for _, line := range strings.Split(out, "\n") {
		relPath := strings.TrimSpace(line)
		if isIncludedGoPath(relPath) {
			entries = append(entries, gitBatchEntry{spec: blobPrefix + relPath, dst: filepath.Join(tmpDir, filepath.FromSlash(relPath))})
		}
	}
	return writeGitFilesBatch(repoTop, entries)
}

type gitBatchEntry struct {
	spec string
	dst  string
}

func writeGitFilesBatch(repoTop string, entries []gitBatchEntry) error {
	if len(entries) == 0 {
		return nil
	}
	var stdinBuf bytes.Buffer
	for _, e := range entries {
		stdinBuf.WriteString(e.spec)
		stdinBuf.WriteByte('\n')
	}
	cmd := exec.Command("git", "-C", repoTop, "cat-file", "--batch")
	cmd.Stdin = &stdinBuf
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	readErr := drainGitBatch(bufio.NewReader(stdout), entries)
	if readErr != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return readErr
	}
	return cmd.Wait()
}

func readGitBatchBlob(r *bufio.Reader, spec string) ([]byte, error) {
	header, err := r.ReadString('\n')
	if err != nil {
		return nil, fmt.Errorf("git cat-file --batch header %s: %w", spec, err)
	}
	fields := strings.Fields(header)
	if len(fields) < 3 || fields[1] == "missing" {
		return nil, fmt.Errorf("git cat-file --batch missing %s", spec)
	}
	size, err := strconv.Atoi(fields[2])
	if err != nil {
		return nil, err
	}
	data := make([]byte, size)
	if _, err := io.ReadFull(r, data); err != nil {
		return nil, err
	}
	_, err = r.ReadByte()
	return data, err
}

func drainGitBatch(r *bufio.Reader, entries []gitBatchEntry) error {
	for _, e := range entries {
		data, err := readGitBatchBlob(r, e.spec)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(e.dst), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(e.dst, data, 0o644); err != nil {
			return err
		}
	}
	return nil
}

func gitTreeSpecs(baseRev, relDir string) (treeSpec, blobPrefix string) {
	if relDir == "." {
		return baseRev, baseRev + ":"
	}
	slashDir := filepath.ToSlash(relDir)
	return baseRev + ":" + slashDir, baseRev + ":" + slashDir + "/"
}

func isIncludedGoPath(relPath string) bool {
	if !strings.HasSuffix(relPath, ".go") {
		return false
	}
	for _, seg := range strings.Split(filepath.ToSlash(relPath), "/") {
		if seg == ".git" || seg == "vendor" || seg == "node_modules" || seg == "testdata" {
			return false
		}
	}
	return true
}

func gitStdout(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

func summarizeReport(r Report) ReportSummary {
	return ReportSummary{
		ProductionFiles:      r.ProductionFiles,
		TestFiles:            r.TestFiles,
		ProductionLines:      r.ProductionLines,
		TestLines:            r.TestLines,
		FuncCount:            r.FuncCount,
		MaxCyclomatic:        r.MaxCyclomatic,
		TotalCyclomatic:      r.TotalCyclomatic,
		MaxCognitive:         r.MaxCognitive,
		TotalCognitive:       r.TotalCognitive,
		MaxNestingDepth:      r.MaxNestingDepth,
		MaxEntryCallDepth:    r.MaxEntryCallDepth,
		MaxParams:            r.MaxParams,
		PassThroughCount:     r.PassThroughCount,
		SingleUseStructCount: r.SingleUseStructCount,
		SpacedSubtestCount:   len(r.SpacedSubtests),
		NolintCount:          r.NolintCount,
		TestSkipCount:        r.TestSkipCount,
		DeadUnexportedCount:  r.DeadUnexportedCount,
		HotspotCount:         countHotspots(r.Functions),
	}
}

func countHotspots(funcs []FuncMetric) int {
	count := 0
	for _, fn := range funcs {
		if fn.Cognitive >= hotspotCognitive || fn.Cyclomatic >= hotspotCyclomatic {
			count++
		}
	}
	return count
}

func diffSummaries(before, after ReportSummary) ReportSummary {
	return ReportSummary{
		ProductionFiles:      after.ProductionFiles - before.ProductionFiles,
		TestFiles:            after.TestFiles - before.TestFiles,
		ProductionLines:      after.ProductionLines - before.ProductionLines,
		TestLines:            after.TestLines - before.TestLines,
		FuncCount:            after.FuncCount - before.FuncCount,
		MaxCyclomatic:        after.MaxCyclomatic - before.MaxCyclomatic,
		TotalCyclomatic:      after.TotalCyclomatic - before.TotalCyclomatic,
		MaxCognitive:         after.MaxCognitive - before.MaxCognitive,
		TotalCognitive:       after.TotalCognitive - before.TotalCognitive,
		MaxNestingDepth:      after.MaxNestingDepth - before.MaxNestingDepth,
		MaxEntryCallDepth:    after.MaxEntryCallDepth - before.MaxEntryCallDepth,
		MaxParams:            after.MaxParams - before.MaxParams,
		PassThroughCount:     after.PassThroughCount - before.PassThroughCount,
		SingleUseStructCount: after.SingleUseStructCount - before.SingleUseStructCount,
		SpacedSubtestCount:   after.SpacedSubtestCount - before.SpacedSubtestCount,
		NolintCount:          after.NolintCount - before.NolintCount,
		TestSkipCount:        after.TestSkipCount - before.TestSkipCount,
		DeadUnexportedCount:  after.DeadUnexportedCount - before.DeadUnexportedCount,
		HotspotCount:         after.HotspotCount - before.HotspotCount,
	}
}

func buildDiffReport(baseRev, root string, before, after Report) DiffReport {
	bSum := summarizeReport(before)
	aSum := summarizeReport(after)
	return DiffReport{
		BaseRev:             baseRev,
		RootDir:             root,
		Before:              bSum,
		After:               aSum,
		Delta:               diffSummaries(bSum, aSum),
		Functions:           diffFunctions(before.Functions, after.Functions),
		AddedImports:        diffImports(before.PackageImports, after.PackageImports),
		AddedNolints:        diffDirectives(before.Nolints, after.Nolints),
		AddedTestSkips:      diffDirectives(before.TestSkips, after.TestSkips),
		AddedDeadUnexported: diffDeadSymbols(before.DeadUnexported, after.DeadUnexported),
		BeforeRuleFindings:  before.RuleFindings,
		AfterRuleFindings:   after.RuleFindings,
	}
}

func diffFunctions(before, after []FuncMetric) FuncDiff {
	bMap := indexFuncsByKey(before)
	aMap := indexFuncsByKey(after)
	out := FuncDiff{
		Added:   make([]FuncMetric, 0),
		Removed: make([]FuncMetric, 0),
		Changed: make([]FuncChange, 0),
	}
	for _, fn := range after {
		key := funcKey(fn)
		prev, ok := bMap[key]
		if !ok {
			out.Added = append(out.Added, fn)
			continue
		}
		if deltas := funcMetricDeltas(prev, fn); len(deltas) > 0 {
			out.Changed = append(out.Changed, FuncChange{Key: key, Before: prev, After: fn, Deltas: deltas})
		}
	}
	for _, fn := range before {
		if _, ok := aMap[funcKey(fn)]; !ok {
			out.Removed = append(out.Removed, fn)
		}
	}
	return out
}

func indexFuncsByKey(funcs []FuncMetric) map[string]FuncMetric {
	m := make(map[string]FuncMetric, len(funcs))
	for _, fn := range funcs {
		m[funcKey(fn)] = fn
	}
	return m
}

func funcKey(fn FuncMetric) string {
	return fn.File + ":" + fn.Name
}

func funcMetricDeltas(before, after FuncMetric) map[string]int {
	pairs := []struct {
		name  string
		delta int
	}{
		{"cyclomatic", after.Cyclomatic - before.Cyclomatic},
		{"cognitive", after.Cognitive - before.Cognitive},
		{"max_depth", after.MaxDepth - before.MaxDepth},
		{"lines", after.Lines - before.Lines},
		{"param_count", after.ParamCount - before.ParamCount},
		{"callees", after.Callees - before.Callees},
		{"call_depth", after.CallDepth - before.CallDepth},
	}
	out := make(map[string]int)
	for _, p := range pairs {
		if p.delta != 0 {
			out[p.name] = p.delta
		}
	}
	return out
}

func diffImports(before, after map[string][]string) map[string][]string {
	added := make(map[string][]string)
	for pkg, afterList := range after {
		prev := make(map[string]bool, len(before[pkg]))
		for _, imp := range before[pkg] {
			prev[imp] = true
		}
		var newly []string
		for _, imp := range afterList {
			if !prev[imp] {
				newly = append(newly, imp)
			}
		}
		if len(newly) > 0 {
			sort.Strings(newly)
			added[pkg] = newly
		}
	}
	if len(added) == 0 {
		return nil
	}
	return added
}

func diffDirectives(before, after []DirectiveHit) []DirectiveHit {
	counts := make(map[string]int, len(before))
	for _, item := range before {
		counts[item.File+"|"+item.Text]++
	}
	var added []DirectiveHit
	for _, item := range after {
		key := item.File + "|" + item.Text
		if counts[key] > 0 {
			counts[key]--
			continue
		}
		added = append(added, item)
	}
	return added
}

func diffDeadSymbols(before, after []DeadSymbol) []DeadSymbol {
	prev := make(map[string]bool, len(before))
	for _, item := range before {
		prev[item.File+":"+item.Name] = true
	}
	var added []DeadSymbol
	for _, item := range after {
		if !prev[item.File+":"+item.Name] {
			added = append(added, item)
		}
	}
	return added
}
