import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	blockKey,
	countAddedTestLines,
	countIntersection,
	evaluateLowYieldTestBloat,
	evaluateRedundantHelperFanin,
	evaluateRedundantHelperTests,
	evaluateUnderTestedRefactor,
	evaluateZeroDiffCoverageTests,
	type CoverBlock,
	type HelperTestCandidate,
	type PrivateHelperSpan,
	type RootTestCoverage,
} from "./coverage-fanin.ts";
import { isExecTimeout, type IndexCompileScope } from "./index-compile.ts";
import type { FunctionMetric, GateFinding, QualityDelta, RuleFinding } from "./quality.ts";
import type { QualityReferenceConfig } from "./reference.ts";
import { extractTestCases } from "./test-cases.ts";

export type { CoverBlock } from "./coverage-fanin.ts";

const COVER_LINE_RE = /^(.+):(\d+)\.\d+,(\d+)\.\d+\s+(\d+)\s+(\d+)$/;
const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const GO_TEST_FUNC_RE = /^func\s+(Test\w+)\s*\(/;
const GO_EXPORTED_FUNC_RE = /^func\s+(?:\([^)]+\)\s+)?([A-Z]\w*)\s*(?:\[[^\]]+\])?\s*\(/;
const GO_LITERAL_OR_COMMENT_RE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|\/\/.*$/g;
const GO_TEST_FAIL_LINE_RE = /^---\s+FAIL:|^\S+\.go:\d+(?::\d+)?:\s|^FAIL\t/;
const MAX_SUBTEST_LEAVES = 4;
const MAX_FANIN_SUBTEST_LEAVES = 16;
const MAX_HELPER_TEST_ROOTS = 8;
const MIN_STRICT_COVERED_RATIO = 0.70;
const MIN_ADVISORY_COVERED_RATIO = 0.85;
const MIN_UNCOVERED_BLOCKS = 2;
const COVERAGE_WALL_BUDGET_MS = 21_000;
const MIN_DIFF_COV_REMAINING_MS = 4_000;
const MIN_SUBTEST_REMAINING_MS = 6_000;
const DIFF_COV_TIMEOUT_CAP_MS = 8_000;
const LEAF_TEST_TIMEOUT_CAP_MS = 5_000;

export interface CoverageGateScope extends IndexCompileScope {
	baseRev: string;
	startedAtMs?: number;
}

export interface CoverageGateResult {
	findings: GateFinding[];
	advisoryRules: RuleFinding[];
}

interface FnSpan {
	start: number;
	end: number;
	name: string;
}

interface DiffCoverageOutcome extends CoverageGateResult {
	allBlocks: CoverBlock[];
	diffBlocks: CoverBlock[];
	aborted: boolean;
}

interface SubtestCheckOutcome extends CoverageGateResult {
	rootTests: RootTestCoverage[];
}

export interface SubsumedSubtest {
	subtest: string;
	sibling: string;
	coveredCount: number;
	siblingCount: number;
}

export function parseCoverProfile(text: string, modPath: string): CoverBlock[] {
	const prefix = modPath ? `${modPath}/` : "";
	const merged = new Map<string, CoverBlock>();
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("mode:")) continue;
		const m = COVER_LINE_RE.exec(line);
		if (!m) continue;
		const file = prefix && m[1].startsWith(prefix) ? m[1].slice(prefix.length) : m[1];
		const startLine = Number(m[2]);
		const endLine = Number(m[3]);
		const count = Number(m[5]);
		const key = `${file}:${startLine}-${endLine}`;
		const prev = merged.get(key);
		if (prev) prev.count += count;
		else merged.set(key, { file, startLine, endLine, numStmt: Number(m[4]), count });
	}
	return [...merged.values()];
}

export function parseDiffLineRanges(diffText: string): Map<string, Array<[number, number]>> {
	const ranges = new Map<string, Array<[number, number]>>();
	let curFile: string | null = null;
	for (const line of diffText.split("\n")) {
		if (line.startsWith("+++ b/")) {
			curFile = line.slice(6).trim();
			continue;
		}
		if (!curFile || !line.startsWith("@@ ")) continue;
		const m = HUNK_HEADER_RE.exec(line);
		if (!m) continue;
		const start = Number(m[1]);
		const count = m[2] === undefined ? 1 : Number(m[2]);
		if (count <= 0) continue;
		const list = ranges.get(curFile) ?? [];
		list.push([start, start + count - 1]);
		ranges.set(curFile, list);
	}
	return ranges;
}

export function findGoFunctionEndLine(lines: string[], startLine: number): number {
	let depth = 0;
	let seenOpen = false;
	for (let idx = Math.max(0, startLine - 1); idx < lines.length; idx += 1) {
		const cleaned = lines[idx].replace(GO_LITERAL_OR_COMMENT_RE, "");
		for (const ch of cleaned) {
			if (ch === "{") {
				depth += 1;
				seenOpen = true;
			} else if (ch === "}") {
				depth -= 1;
				if (seenOpen && depth <= 0) return idx + 1;
			}
		}
	}
	return lines.length;
}

function isSubset(sub: Set<string>, sup: Set<string>): boolean {
	for (const item of sub) {
		if (!sup.has(item)) return false;
	}
	return true;
}

function findSubsumingSibling(
	subtest: string,
	cov: Set<string>,
	subIdx: number,
	leafOrder: string[],
	newLeaves: Set<string>,
	coveredByLeaf: Map<string, Set<string>>,
): SubsumedSubtest | null {
	for (let sibIdx = 0; sibIdx < leafOrder.length; sibIdx += 1) {
		const sibling = leafOrder[sibIdx];
		const sibCov = sibling === subtest ? undefined : coveredByLeaf.get(sibling);
		if (!sibCov || sibCov.size < cov.size) continue;
		const equalLaterNew = sibCov.size === cov.size && sibIdx > subIdx && newLeaves.has(sibling);
		if (!equalLaterNew && isSubset(cov, sibCov)) {
			return { subtest, sibling, coveredCount: cov.size, siblingCount: sibCov.size };
		}
	}
	return null;
}

export function findSubsumedSubtests(
	leafOrder: string[],
	newLeaves: Set<string>,
	coveredByLeaf: Map<string, Set<string>>,
): SubsumedSubtest[] {
	const out: SubsumedSubtest[] = [];
	for (let i = 0; i < leafOrder.length; i += 1) {
		const subtest = leafOrder[i];
		const cov = newLeaves.has(subtest) ? coveredByLeaf.get(subtest) : undefined;
		if (!cov || cov.size === 0) continue;
		const hit = findSubsumingSibling(subtest, cov, i, leafOrder, newLeaves, coveredByLeaf);
		if (hit) out.push(hit);
	}
	return out;
}

export function readGoModulePath(repoRoot: string): string | null {
	const goMod = join(repoRoot, "go.mod");
	if (!existsSync(goMod)) return null;
	const m = /^module\s+(\S+)/m.exec(readFileSync(goMod, "utf8"));
	return m ? m[1] : null;
}

function goPkgPattern(pkg: string): string {
	return pkg === "." ? "." : `./${pkg}`;
}

function hasExistingGoTests(workDir: string, pkg: string): boolean {
	const pkgDir = pkg === "." ? workDir : join(workDir, ...pkg.split("/"));
	if (!existsSync(pkgDir)) return false;
	return readdirSync(pkgDir).some(entry => entry.endsWith("_test.go"));
}

function cog2Functions(diff: QualityDelta): FunctionMetric[] {
	const fns: FunctionMetric[] = [];
	for (const fn of diff.functions.added) {
		if (fn.cognitive >= 2) fns.push(fn);
	}
	for (const ch of diff.functions.changed) {
		if (ch.after.cognitive >= 2) fns.push(ch.after);
	}
	return fns;
}

function overlapsAny(block: CoverBlock, intervals: Array<[number, number]>): boolean {
	for (const [start, end] of intervals) {
		if (block.endLine >= start && block.startLine <= end) return true;
	}
	return false;
}

function findEnclosingFnName(block: CoverBlock, spans: FnSpan[]): string | null {
	for (const span of spans) {
		if (block.endLine >= span.start && block.startLine <= span.end) return span.name;
	}
	return null;
}

function readCachedLines(workDir: string, rel: string, cache: Map<string, string[]>): string[] | null {
	const cached = cache.get(rel);
	if (cached) return cached;
	const abs = join(workDir, ...rel.split("/"));
	if (!existsSync(abs)) return null;
	const lines = readFileSync(abs, "utf8").split("\n");
	cache.set(rel, lines);
	return lines;
}

function fnIntervalsByFile(workDir: string, pkg: string, fns: FunctionMetric[]): Map<string, FnSpan[]> {
	const byFile = new Map<string, FnSpan[]>();
	const cache = new Map<string, string[]>();
	for (const fn of fns) {
		const rel = pkg === "." || fn.file.startsWith(`${pkg}/`) ? fn.file : `${pkg}/${fn.file}`;
		const lines = readCachedLines(workDir, rel, cache);
		if (!lines) continue;
		const end = findGoFunctionEndLine(lines, fn.line);
		const list = byFile.get(rel) ?? [];
		list.push({ start: fn.line, end, name: fn.name });
		byFile.set(rel, list);
	}
	return byFile;
}

function collectPrivateSpans(
	workDir: string,
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): PrivateHelperSpan[] {
	const helpers: PrivateHelperSpan[] = [];
	const cache = new Map<string, string[]>();
	for (const { pkg, diff } of reports) {
		const fns = [...diff.functions.added, ...diff.functions.changed.map(ch => ch.after)];
		for (const fn of fns) {
			if (fn.exported) continue;
			const rel = pkg === "." || fn.file.startsWith(`${pkg}/`) ? fn.file : `${pkg}/${fn.file}`;
			const lines = readCachedLines(workDir, rel, cache);
			if (!lines) continue;
			const endLine = findGoFunctionEndLine(lines, fn.line);
			helpers.push({
				id: `${pkg}:${rel}:${fn.name}:${fn.line}`,
				pkg,
				name: fn.name,
				file: rel,
				startLine: fn.line,
				endLine,
				cognitive: fn.cognitive,
			});
		}
	}
	return helpers;
}

function extractExportedSpans(lines: string[]): FnSpan[] {
	const spans: FnSpan[] = [];
	for (let i = 0; i < lines.length; i += 1) {
		const m = GO_EXPORTED_FUNC_RE.exec(lines[i]);
		if (!m) continue;
		spans.push({ start: i + 1, end: findGoFunctionEndLine(lines, i + 1), name: m[1] });
	}
	return spans;
}

function collectPkgExportedSpans(workDir: string, pkg: string, byFile: Map<string, FnSpan[]>): void {
	const pkgDir = pkg === "." ? workDir : join(workDir, ...pkg.split("/"));
	if (!existsSync(pkgDir)) return;
	for (const entry of readdirSync(pkgDir)) {
		if (!entry.endsWith(".go") || entry.endsWith("_test.go")) continue;
		const rel = pkg === "." ? entry : `${pkg}/${entry}`;
		const spans = extractExportedSpans(readFileSync(join(pkgDir, entry), "utf8").split("\n"));
		if (spans.length > 0) byFile.set(rel, spans);
	}
}

function collectExportedBlockKeys(workDir: string, goPkgs: string[], allBlocks: CoverBlock[]): Set<string> {
	const exportedByFile = new Map<string, FnSpan[]>();
	for (const pkg of goPkgs) collectPkgExportedSpans(workDir, pkg, exportedByFile);
	const exportedBlocks = new Set<string>();
	for (const block of allBlocks) {
		const spans = exportedByFile.get(block.file);
		if (spans && findEnclosingFnName(block, spans) !== null) exportedBlocks.add(blockKey(block));
	}
	return exportedBlocks;
}

function collectUntouchedPkgTestNames(
	workDir: string,
	pkg: string,
	touchedFiles: Set<string>,
	newNames: Set<string>,
	existingNames: Set<string>,
): void {
	const pkgDir = pkg === "." ? workDir : join(workDir, ...pkg.split("/"));
	if (!existsSync(pkgDir)) return;
	for (const entry of readdirSync(pkgDir)) {
		if (!entry.endsWith("_test.go")) continue;
		const rel = pkg === "." ? entry : `${pkg}/${entry}`;
		if (touchedFiles.has(rel)) continue;
		const src = readFileSync(join(pkgDir, entry), "utf8");
		for (const name of extractGoTestFunctions(src).keys()) {
			if (!newNames.has(name)) existingNames.add(name);
		}
	}
}

function checkGoTestOutcome(
	pkg: string,
	res: { code: number; stdout: string; stderr: string },
	elapsedMs: number,
	timeout: number,
): DiffCoverageOutcome | null {
	const combined = `${res.stdout}\n${res.stderr}`.trim();
	if (isExecTimeout(res.code, combined, elapsedMs, timeout)) {
		const finding: GateFinding = {
			pkg,
			severity: "advisory",
			category: "coverage-skipped",
			message: "coverage check skipped (go test timed out)",
		};
		return { findings: [finding], advisoryRules: [], allBlocks: [], diffBlocks: [], aborted: true };
	}
	if (res.code !== 0 && combined.length > 0) {
		const lines = extractGoTestFailureLines(combined);
		const finding: GateFinding = {
			pkg,
			severity: "universal",
			category: "test-failure",
			message: `go test failed in touched package(s): ${lines.join(" | ")}`,
			details: lines,
		};
		return { findings: [finding], advisoryRules: [], allBlocks: [], diffBlocks: [], aborted: true };
	}
	return null;
}

function shouldSkipParent(leaves: string[], newLeaves: Set<string>, maxLeaves: number): boolean {
	if (leaves.length > maxLeaves) return true;
	if (maxLeaves > MAX_SUBTEST_LEAVES) return false;
	return leaves.length < 2 || newLeaves.size === 0;
}

function appendSubsumedFindings(
	pkg: string,
	testFile: string,
	hits: SubsumedSubtest[],
	findings: GateFinding[],
	advisoryRules: RuleFinding[],
): void {
	for (const hit of hits) {
		const message = `double-check whether subtest ${hit.subtest} is subsumed by sibling ${hit.sibling} (covered ${hit.coveredCount}/${hit.siblingCount} blocks)`;
		advisoryRules.push({
			rule: "subsumed-subtest-row",
			file: testFile,
			line: 1,
			message,
			source: "coverage-gate:subsumed-subtest-row",
			severity: "advisory",
			symbol: `${pkg}:${hit.subtest}`,
			value: 1,
		});
		findings.push({
			pkg,
			severity: "advisory",
			category: "rule-advisory",
			message: `[68%] subsumed-subtest-row: ${message}`,
			details: [`${testFile}:1 ${hit.subtest}`],
		});
	}
}

function extractGoTestFailureLines(output: string): string[] {
	const lines = output.split("\n").map(l => l.trim()).filter(Boolean);
	const matched = lines.filter(l => GO_TEST_FAIL_LINE_RE.test(l));
	return (matched.length > 0 ? matched : lines).slice(0, 5);
}

function buildUncoveredFinding(
	pkg: string,
	uncovered: CoverBlock[],
	total: number,
	top: string[],
	tier: "strict" | "advisory",
): { finding: GateFinding; ruleFinding: RuleFinding } {
	const pct = (((total - uncovered.length) / total) * 100).toFixed(1);
	const threshold = tier === "strict" ? "70.0" : "85.0";
	const message = `package ${pkg} has ${uncovered.length}/${total} uncovered diff block(s) (covered=${pct}% < ${threshold}%): ${top.join(", ")}; add boundary test cases covering those branches`;
	const isStrict = tier === "strict";
	const ruleFinding: RuleFinding = {
		rule: "uncovered-diff-blocks",
		file: uncovered[0].file,
		line: uncovered[0].startLine,
		message,
		source: "coverage-gate:uncovered-diff-blocks",
		severity: isStrict ? "error" : "advisory",
		symbol: pkg,
		value: 1,
	};
	const finding: GateFinding = {
		pkg,
		severity: isStrict ? "universal" : "advisory",
		category: isStrict ? "rule" : "rule-advisory",
		message: isStrict ? message : `[83%] uncovered-diff-blocks: ${message}`,
		details: top,
	};
	return { finding, ruleFinding };
}

function isMatchedDiffBlock(
	block: CoverBlock,
	fnRanges: Map<string, FnSpan[]>,
	diffRanges: Map<string, Array<[number, number]>>,
): boolean {
	const fRanges = fnRanges.get(block.file);
	const dRanges = diffRanges.get(block.file);
	if (!fRanges || !dRanges) return false;
	return findEnclosingFnName(block, fRanges) !== null && overlapsAny(block, dRanges);
}

function evaluatePackageDiffCoverage(
	pkg: string,
	blocks: CoverBlock[],
	fnRanges: Map<string, FnSpan[]>,
	diffRanges: Map<string, Array<[number, number]>>,
	mode: QualityReferenceConfig["coverageGate"],
): { finding: GateFinding; ruleFinding: RuleFinding } | null {
	const matched = blocks.filter(b => isMatchedDiffBlock(b, fnRanges, diffRanges));
	const uncovered = matched.filter(b => b.count === 0);
	const coveredRatio = matched.length > 0 ? (matched.length - uncovered.length) / matched.length : 1;
	if (uncovered.length < MIN_UNCOVERED_BLOCKS || coveredRatio >= MIN_ADVISORY_COVERED_RATIO) return null;
	const top: string[] = [];
	for (const b of uncovered.slice(0, 4)) {
		const loc = `${b.file}:${b.startLine}-${b.endLine}`;
		const spans = fnRanges.get(b.file);
		const fnName = spans ? findEnclosingFnName(b, spans) : null;
		top.push(fnName ? `${loc} (${fnName})` : loc);
	}
	const tier = mode === "strict" && coveredRatio < MIN_STRICT_COVERED_RATIO ? "strict" : "advisory";
	return buildUncoveredFinding(pkg, uncovered, matched.length, top, tier);
}

function extractGoTestFunctions(src: string): Map<string, string> {
	const map = new Map<string, string>();
	const lines = src.split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const m = GO_TEST_FUNC_RE.exec(lines[i]);
		if (!m) continue;
		const endLine = findGoFunctionEndLine(lines, i + 1);
		map.set(m[1], lines.slice(i, endLine).join("\n"));
	}
	return map;
}

function parseJsonTestName(line: string): string | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const ev = JSON.parse(trimmed) as { Action?: string; Test?: string };
		if ((ev.Action === "pass" || ev.Action === "fail") && ev.Test) return ev.Test;
	} catch {
		return null;
	}
	return null;
}

function parseJsonLeafSubtests(stdout: string, maxLeaves: number): Map<string, string[]> {
	const seen = new Set<string>();
	const ordered: string[] = [];
	for (const line of stdout.split("\n")) {
		const name = parseJsonTestName(line);
		if (name && !seen.has(name)) {
			seen.add(name);
			ordered.push(name);
		}
	}
	const leavesByParent = new Map<string, string[]>();
	for (const name of ordered) {
		if (ordered.some(other => other.startsWith(`${name}/`))) continue;
		const slashIdx = name.indexOf("/");
		if (slashIdx < 0 && maxLeaves <= MAX_SUBTEST_LEAVES) continue;
		const parent = slashIdx >= 0 ? name.slice(0, slashIdx) : name;
		const list = leavesByParent.get(parent) ?? [];
		list.push(name);
		leavesByParent.set(parent, list);
	}
	return leavesByParent;
}

function collectNewLeaves(parent: string, leaves: string[], beforeNames: Set<string>): Set<string> {
	const newLeaves = new Set<string>();
	const parentIsNew = !beforeNames.has(parent);
	for (const leaf of leaves) {
		const slashIdx = leaf.indexOf("/");
		const sub = slashIdx >= 0 ? leaf.slice(slashIdx + 1) : leaf;
		const lastSeg = leaf.slice(leaf.lastIndexOf("/") + 1);
		if (parentIsNew || (!beforeNames.has(sub) && !beforeNames.has(lastSeg))) {
			newLeaves.add(leaf);
		}
	}
	return newLeaves;
}

function unionLeafCoverage(coveredByLeaf: Map<string, Set<string>>): Set<string> {
	const union = new Set<string>();
	for (const blocks of coveredByLeaf.values()) {
		for (const key of blocks) union.add(key);
	}
	return union;
}

async function prepareWorkDir(
	pi: ExtensionAPI,
	scope: CoverageGateScope,
	goPkgs: string[],
): Promise<string | null> {
	if (scope.source !== "index") return scope.repoRoot;
	const dirty = await pi
		.exec("git", ["diff", "--name-only", "--", ...goPkgs], { cwd: scope.repoRoot })
		.catch(() => ({ code: 1, stdout: "", stderr: "" }));
	return dirty.code === 0 && dirty.stdout.trim() === "" ? scope.repoRoot : null;
}

class CoverageRunner {
	private readonly pi: ExtensionAPI;
	private readonly scope: CoverageGateScope;
	private readonly workDir: string;
	private readonly modPath: string;
	private readonly cfg: QualityReferenceConfig;
	private readonly deadlineMs: number;

	constructor(
		pi: ExtensionAPI,
		scope: CoverageGateScope,
		workDir: string,
		modPath: string,
		cfg: QualityReferenceConfig,
		deadlineMs: number,
	) {
		this.pi = pi;
		this.scope = scope;
		this.workDir = workDir;
		this.modPath = modPath;
		this.cfg = cfg;
		this.deadlineMs = deadlineMs;
	}

	private remainingMs(): number {
		return this.deadlineMs - Date.now();
	}

	private boundedTimeout(capMs: number): number {
		return Math.min(Math.max(this.remainingMs() - 500, 1_000), capMs);
	}

	async runDiffCoverage(
		runPkgs: string[],
		eligible: Array<{ pkg: string; fns: FunctionMetric[] }>,
		files: string[],
		goPkgs: string[],
		diffByPkg: Map<string, QualityDelta>,
	): Promise<DiffCoverageOutcome> {
		const tmpDir = mkdtempSync(join(tmpdir(), "omp-cov-prof-"));
		try {
			const coverFile = join(tmpDir, "cover.out");
			const patterns = runPkgs.map(goPkgPattern);
			const coverPkgArg = goPkgs.map(goPkgPattern).join(",");
			const timeout = this.boundedTimeout(DIFF_COV_TIMEOUT_CAP_MS);
			const startedAt = Date.now();
			const res = await this.pi
				.exec("go", ["test", "-count=1", `-coverpkg=${coverPkgArg}`, `-coverprofile=${coverFile}`, ...patterns], {
					cwd: this.workDir,
					timeout,
				})
				.catch(err => ({ code: -1, stdout: "", stderr: err instanceof Error ? err.message : String(err) }));
			const failure = checkGoTestOutcome(runPkgs[0], res, Date.now() - startedAt, timeout);
			if (failure) return failure;
			if (!existsSync(coverFile)) return { findings: [], advisoryRules: [], allBlocks: [], diffBlocks: [], aborted: false };
			const blocks = parseCoverProfile(readFileSync(coverFile, "utf8"), this.modPath);
			const { diffText, ranges } = await this.collectGoDiffData(goPkgs, files);
			const diffBlocks = blocks.filter(b => {
				const dRanges = ranges.get(b.file);
				return dRanges !== undefined && overlapsAny(b, dRanges);
			});
			const scored = this.scoreEligiblePackages(eligible, blocks, ranges);
			this.appendLowYieldBloat(runPkgs[0], diffText, diffBlocks, files, scored);
			this.appendUnderTestedRefactor(goPkgs, diffByPkg, diffText, files, scored);
			await this.appendZeroDiffCoverageTests(goPkgs, files, diffBlocks, scored);
			return { ...scored, allBlocks: blocks, diffBlocks, aborted: false };
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	}

	private appendLowYieldBloat(
		pkg: string,
		diffText: string,
		diffBlocks: CoverBlock[],
		files: string[],
		out: CoverageGateResult,
	): void {
		const testFiles = files.filter(f => f.endsWith("_test.go"));
		if (testFiles.length === 0) return;
		const addedTestLines = countAddedTestLines(diffText, this.workDir, testFiles);
		const coveredDiffBlocks = diffBlocks.filter(b => b.count > 0).length;
		const hit = evaluateLowYieldTestBloat(pkg, addedTestLines, coveredDiffBlocks, testFiles[0]);
		if (!hit) return;
		out.findings.push(hit.finding);
		out.advisoryRules.push(hit.ruleFinding);
	}

	private async collectModifiedGoTestFunctions(pkgTestFiles: string[]): Promise<string[]> {
		const modified: string[] = [];
		for (const rel of pkgTestFiles) {
			const abs = join(this.workDir, ...rel.split("/"));
			if (!existsSync(abs)) continue;
			const curFns = extractGoTestFunctions(readFileSync(abs, "utf8"));
			const show = await this.pi
				.exec("git", ["show", `${this.scope.baseRev}:${rel}`], { cwd: this.scope.repoRoot })
				.catch(() => ({ code: 1, stdout: "", stderr: "" }));
			const baseFns = extractGoTestFunctions(show.code === 0 ? show.stdout : "");
			for (const [name, body] of curFns) {
				if (baseFns.get(name) !== body) modified.push(name);
			}
		}
		return modified;
	}

	private async measureSuiteProfileVerified(
		pkgPattern: string,
		coverPkgArg: string,
		testNames: string[],
	): Promise<Set<string> | null> {
		if (this.remainingMs() < 3_500) return null;
		const tmpDir = mkdtempSync(join(tmpdir(), "omp-cov-zero-"));
		try {
			const coverFile = join(tmpDir, "touched.out");
			const escaped = testNames.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
			const runArg = `^(${escaped.join("|")})$`;
			const timeout = this.boundedTimeout(DIFF_COV_TIMEOUT_CAP_MS);
			const startedAt = Date.now();
			const res = await this.pi
				.exec("go", ["test", "-count=1", "-run", runArg, `-coverpkg=${coverPkgArg}`, `-coverprofile=${coverFile}`, pkgPattern], {
					cwd: this.workDir,
					timeout,
				})
				.catch(err => ({ code: -1, stdout: "", stderr: err instanceof Error ? err.message : String(err) }));
			if (res.code !== 0 || isExecTimeout(res.code, `${res.stdout}\n${res.stderr}`, Date.now() - startedAt, timeout)) {
				return null;
			}
			if (!existsSync(coverFile)) return null;
			const blocks = parseCoverProfile(readFileSync(coverFile, "utf8"), this.modPath);
			return new Set(blocks.filter(b => b.count > 0).map(blockKey));
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	}

	private async appendZeroDiffCoverageTests(
		goPkgs: string[],
		files: string[],
		diffBlocks: CoverBlock[],
		out: CoverageGateResult,
	): Promise<void> {
		if (diffBlocks.length < 8 || this.remainingMs() < 3_500) return;
		const coverPkgArg = goPkgs.map(goPkgPattern).join(",");
		const diffKeys = new Set(diffBlocks.map(blockKey));
		for (const [pkg, pkgTestFiles] of groupTouchedGoTests(goPkgs, files)) {
			const touchedTests = await this.collectModifiedGoTestFunctions(pkgTestFiles);
			const coveredSet = touchedTests.length > 0
				? await this.measureSuiteProfileVerified(goPkgPattern(pkg), coverPkgArg, touchedTests)
				: null;
			if (!coveredSet) continue;
			const coveredDiff = countIntersection(coveredSet, diffKeys);
			const hit = evaluateZeroDiffCoverageTests(pkg, touchedTests, diffKeys.size, coveredDiff, pkgTestFiles[0], this.cfg.coverageGate);
			if (!hit) continue;
			out.findings.push(hit.finding);
			if (hit.ruleFinding.severity === "advisory") out.advisoryRules.push(hit.ruleFinding);
		}
	}

	private appendUnderTestedRefactor(
		goPkgs: string[],
		diffByPkg: Map<string, QualityDelta>,
		diffText: string,
		files: string[],
		out: CoverageGateResult,
	): void {
		const testFiles = files.filter(f => f.endsWith("_test.go"));
		const addedTestLines = countAddedTestLines(diffText, this.workDir, testFiles);
		for (const pkg of goPkgs) {
			const diff = diffByPkg.get(pkg);
			if (!diff) continue;
			const hasTests = hasExistingGoTests(this.workDir, pkg);
			const cogDelta = diff.delta?.total_cognitive ?? 0;
			const hit = evaluateUnderTestedRefactor(pkg, cogDelta, addedTestLines, hasTests, this.cfg.coverageGate);
			if (!hit) continue;
			out.findings.push(hit.finding);
			if (hit.ruleFinding.severity === "advisory") out.advisoryRules.push(hit.ruleFinding);
		}
	}

	async checkPkgSubsumedSubtests(
		pkg: string,
		pkgTestFiles: string[],
		maxLeaves: number,
		coverPkgArg: string,
	): Promise<SubtestCheckOutcome> {
		if (this.remainingMs() < MIN_SUBTEST_REMAINING_MS) return { findings: [], advisoryRules: [], rootTests: [] };
		const { touchedParents, beforeNames } = await this.collectTouchedSubtestInfo(pkgTestFiles, maxLeaves);
		if (touchedParents.size === 0) return { findings: [], advisoryRules: [], rootTests: [] };
		const pkgPattern = goPkgPattern(pkg);
		const runPattern = `^(${[...touchedParents.keys()].join("|")})$`;
		const jsonRes = await this.pi
			.exec("go", ["test", "-count=1", "-json", "-run", runPattern, pkgPattern], {
				cwd: this.workDir,
				timeout: this.boundedTimeout(LEAF_TEST_TIMEOUT_CAP_MS),
			})
			.catch(() => ({ code: 1, stdout: "", stderr: "" }));
		const findings: GateFinding[] = [];
		const advisoryRules: RuleFinding[] = [];
		const rootTests: RootTestCoverage[] = [];
		for (const [parent, leaves] of parseJsonLeafSubtests(jsonRes.stdout, maxLeaves)) {
			const newLeaves = collectNewLeaves(parent, leaves, beforeNames);
			if (shouldSkipParent(leaves, newLeaves, maxLeaves)) continue;
			if (this.remainingMs() < 1_500) break;
			const coveredByLeaf = await this.measureLeafBlockSets(pkgPattern, coverPkgArg, leaves);
			const testFile = touchedParents.get(parent) ?? pkgTestFiles[0];
			rootTests.push({ pkg, name: parent, testFile, leaves, newLeaves, coveredByLeaf, unionCov: unionLeafCoverage(coveredByLeaf) });
			if (leaves.length >= 2 && newLeaves.size > 0) {
				appendSubsumedFindings(pkg, testFile, findSubsumedSubtests(leaves, newLeaves, coveredByLeaf), findings, advisoryRules);
			}
		}
		return { findings, advisoryRules, rootTests };
	}

	async runSubtestAndFaninChecks(
		goPkgs: string[],
		files: string[],
		privateHelpers: PrivateHelperSpan[],
		diffBlocks: CoverBlock[],
	): Promise<SubtestCheckOutcome> {
		const findings: GateFinding[] = [];
		const advisoryRules: RuleFinding[] = [];
		const maxLeaves = privateHelpers.length > 0 ? MAX_FANIN_SUBTEST_LEAVES : MAX_SUBTEST_LEAVES;
		const coverPkgArg = goPkgs.map(goPkgPattern).join(",");
		const rootTests: RootTestCoverage[] = [];
		for (const [pkg, pkgTestFiles] of groupTouchedGoTests(goPkgs, files)) {
			if (this.remainingMs() < MIN_SUBTEST_REMAINING_MS) break;
			const sub = await this.checkPkgSubsumedSubtests(pkg, pkgTestFiles, maxLeaves, coverPkgArg);
			findings.push(...sub.findings);
			advisoryRules.push(...sub.advisoryRules);
			rootTests.push(...sub.rootTests);
		}
		if (privateHelpers.length > 0 && rootTests.length >= 2 && diffBlocks.length > 0) {
			const fanin = evaluateRedundantHelperFanin(privateHelpers, diffBlocks, rootTests, this.cfg.coverageGate === "strict");
			findings.push(...fanin.findings);
			advisoryRules.push(...fanin.advisoryRules);
		}
		return { findings, advisoryRules, rootTests };
	}

	async runAllChecks(
		goPkgs: string[],
		files: string[],
		reports: Array<{ pkg: string; diff: QualityDelta }>,
	): Promise<CoverageGateResult> {
		const findings: GateFinding[] = [];
		const advisoryRules: RuleFinding[] = [];
		const diffByPkg = new Map(reports.map(r => [r.pkg, r.diff]));
		const allPrivateSpans = collectPrivateSpans(this.workDir, reports);
		const privateHelpers = allPrivateSpans.filter(h => h.cognitive >= 2);
		const eligible = goPkgs
			.map(pkg => ({ pkg, fns: diffByPkg.has(pkg) ? cog2Functions(diffByPkg.get(pkg)!) : [] }))
			.filter(entry => entry.fns.length > 0);
		let allBlocks: CoverBlock[] = [];
		let diffBlocks: CoverBlock[] = [];
		const hasLargeRefactor = reports.some(r => (r.diff.delta?.total_cognitive ?? 0) <= -25);
		if (eligible.length > 0 || allPrivateSpans.length > 0 || hasLargeRefactor) {
			const runPkgs = eligible.length > 0 ? eligible.map(e => e.pkg) : goPkgs;
			const diffCov = await this.runDiffCoverage(runPkgs, eligible, files, goPkgs, diffByPkg);
			findings.push(...diffCov.findings);
			advisoryRules.push(...diffCov.advisoryRules);
			if (diffCov.aborted) return { findings, advisoryRules };
			allBlocks = diffCov.allBlocks;
			diffBlocks = diffCov.diffBlocks;
		}
		const subAndFanin = await this.runSubtestAndFaninChecks(goPkgs, files, privateHelpers, diffBlocks);
		findings.push(...subAndFanin.findings);
		advisoryRules.push(...subAndFanin.advisoryRules);
		if (allPrivateSpans.length > 0 && diffBlocks.length > 0) {
			const helperRes = await this.runRedundantHelperTestCheck(goPkgs, files, subAndFanin.rootTests, allBlocks, diffBlocks);
			findings.push(...helperRes.findings);
			advisoryRules.push(...helperRes.advisoryRules);
		}
		return { findings, advisoryRules };
	}

	async runRedundantHelperTestCheck(
		goPkgs: string[],
		files: string[],
		rootTests: RootTestCoverage[],
		allBlocks: CoverBlock[],
		diffBlocks: CoverBlock[],
	): Promise<CoverageGateResult> {
		if (diffBlocks.length === 0 || this.remainingMs() < MIN_SUBTEST_REMAINING_MS) return { findings: [], advisoryRules: [] };
		const exportedBlocks = collectExportedBlockKeys(this.workDir, goPkgs, allBlocks);
		if (exportedBlocks.size === 0) return { findings: [], advisoryRules: [] };
		const profiledByKey = new Map<string, Set<string>>(rootTests.map(rt => [`${rt.pkg}:${rt.name}`, rt.unionCov]));
		const coverPkgArg = goPkgs.map(goPkgPattern).join(",");
		const candidates: HelperTestCandidate[] = [];
		const seenKeys = new Set<string>();
		for (const [pkg, pkgTestFiles] of groupTouchedGoTests(goPkgs, files)) {
			if (this.remainingMs() < 2_000) break;
			const pkgCands = await this.profilePkgHelperTests(pkg, pkgTestFiles, coverPkgArg, profiledByKey);
			for (const cand of pkgCands) {
				seenKeys.add(`${cand.pkg}:${cand.name}`);
				candidates.push(cand);
			}
		}
		for (const rt of rootTests) {
			if (seenKeys.has(`${rt.pkg}:${rt.name}`)) continue;
			candidates.push({ pkg: rt.pkg, name: rt.name, testFile: rt.testFile, isNew: false, cov: rt.unionCov });
		}
		return evaluateRedundantHelperTests(candidates, exportedBlocks, diffBlocks);
	}

	private async profilePkgHelperTests(
		pkg: string,
		pkgTestFiles: string[],
		coverPkgArg: string,
		profiledByKey: Map<string, Set<string>>,
	): Promise<HelperTestCandidate[]> {
		const { newTests, existingTests } = await this.collectPkgRootTests(pkg, pkgTestFiles);
		if (newTests.length === 0 || newTests.length + existingTests.length < 2) return [];
		const capped = newTests.slice(0, MAX_HELPER_TEST_ROOTS);
		const missing = capped.filter(t => !profiledByKey.has(`${pkg}:${t.name}`)).map(t => t.name);
		const pkgPattern = goPkgPattern(pkg);
		const measured = missing.length > 0 ? await this.measureLeafBlockSets(pkgPattern, coverPkgArg, missing) : new Map<string, Set<string>>();
		const candidates: HelperTestCandidate[] = [];
		for (const t of capped) {
			const cov = profiledByKey.get(`${pkg}:${t.name}`) ?? measured.get(t.name);
			if (cov) candidates.push({ pkg, name: t.name, testFile: t.testFile, isNew: true, cov });
		}
		const batchOthers = [...existingTests, ...newTests.slice(MAX_HELPER_TEST_ROOTS).map(t => t.name)];
		if (batchOthers.length > 0 && this.remainingMs() >= 1_500) {
			const suiteCov = await this.measureSuiteBlocks(pkgPattern, coverPkgArg, batchOthers);
			if (suiteCov.size > 0) candidates.push({ pkg, name: "__suite__", testFile: pkgTestFiles[0], isNew: false, cov: suiteCov });
		}
		return candidates;
	}

	private async collectPkgRootTests(
		pkg: string,
		pkgTestFiles: string[],
	): Promise<{ newTests: Array<{ name: string; testFile: string }>; existingTests: string[] }> {
		const newTests: Array<{ name: string; testFile: string }> = [];
		const newNames = new Set<string>();
		const existingNames = new Set<string>();
		for (const rel of pkgTestFiles) {
			const abs = join(this.workDir, ...rel.split("/"));
			if (!existsSync(abs)) continue;
			const curSrc = readFileSync(abs, "utf8");
			const show = await this.pi
				.exec("git", ["show", `${this.scope.baseRev}:${rel}`], { cwd: this.scope.repoRoot })
				.catch(() => ({ code: 1, stdout: "", stderr: "" }));
			const baseFns = extractGoTestFunctions(show.code === 0 ? show.stdout : "");
			for (const name of extractGoTestFunctions(curSrc).keys()) {
				if (!baseFns.has(name)) {
					newTests.push({ name, testFile: rel });
					newNames.add(name);
				} else {
					existingNames.add(name);
				}
			}
		}
		collectUntouchedPkgTestNames(this.workDir, pkg, new Set(pkgTestFiles), newNames, existingNames);
		return { newTests, existingTests: [...existingNames] };
	}

	private async measureSuiteBlocks(pkgPattern: string, coverPkgArg: string, testNames: string[]): Promise<Set<string>> {
		const tmpDir = mkdtempSync(join(tmpdir(), "omp-cov-suite-"));
		try {
			const coverFile = join(tmpDir, "suite.out");
			const escaped = testNames.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
			const runArg = `^(${escaped.join("|")})$`;
			await this.pi
				.exec("go", ["test", "-count=1", "-run", runArg, `-coverpkg=${coverPkgArg}`, `-coverprofile=${coverFile}`, pkgPattern], {
					cwd: this.workDir,
					timeout: this.boundedTimeout(LEAF_TEST_TIMEOUT_CAP_MS),
				})
				.catch(() => ({ code: 1, stdout: "", stderr: "" }));
			if (!existsSync(coverFile)) return new Set<string>();
			const blocks = parseCoverProfile(readFileSync(coverFile, "utf8"), this.modPath);
			return new Set(blocks.filter(b => b.count > 0).map(blockKey));
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	}

	private scoreEligiblePackages(
		eligible: Array<{ pkg: string; fns: FunctionMetric[] }>,
		blocks: CoverBlock[],
		diffRanges: Map<string, Array<[number, number]>>,
	): CoverageGateResult {
		const findings: GateFinding[] = [];
		const advisoryRules: RuleFinding[] = [];
		for (const { pkg, fns } of eligible) {
			const hit = evaluatePackageDiffCoverage(pkg, blocks, fnIntervalsByFile(this.workDir, pkg, fns), diffRanges, this.cfg.coverageGate);
			if (!hit) continue;
			findings.push(hit.finding);
			if (hit.ruleFinding.severity === "advisory") advisoryRules.push(hit.ruleFinding);
		}
		return { findings, advisoryRules };
	}

	private async collectGoDiffData(
		goPkgs: string[],
		files: string[],
	): Promise<{ diffText: string; ranges: Map<string, Array<[number, number]>> }> {
		const diffArgs =
			this.scope.source === "index"
				? ["diff", "--cached", "-U0", this.scope.baseRev, "--", ...goPkgs]
				: ["diff", "-U0", this.scope.baseRev, "--", ...goPkgs];
		const res = await this.pi
			.exec("git", diffArgs, { cwd: this.scope.repoRoot })
			.catch(() => ({ code: 1, stdout: "", stderr: "" }));
		const diffText = res.code === 0 ? res.stdout : "";
		const ranges = diffText ? parseDiffLineRanges(diffText) : new Map<string, Array<[number, number]>>();
		for (const rel of files) {
			if (!rel.endsWith(".go") || rel.endsWith("_test.go") || ranges.has(rel)) continue;
			const abs = join(this.workDir, ...rel.split("/"));
			if (!existsSync(abs)) continue;
			ranges.set(rel, [[1, readFileSync(abs, "utf8").split("\n").length]]);
		}
		return { diffText, ranges };
	}

	private async collectTouchedSubtestInfo(
		pkgTestFiles: string[],
		maxLeaves: number,
	): Promise<{ touchedParents: Map<string, string>; beforeNames: Set<string> }> {
		const touchedParents = new Map<string, string>();
		const beforeNames = new Set<string>();
		for (const rel of pkgTestFiles) {
			const abs = join(this.workDir, ...rel.split("/"));
			if (!existsSync(abs)) continue;
			const curSrc = readFileSync(abs, "utf8");
			const show = await this.pi
				.exec("git", ["show", `${this.scope.baseRev}:${rel}`], { cwd: this.scope.repoRoot })
				.catch(() => ({ code: 1, stdout: "", stderr: "" }));
			const baseSrc = show.code === 0 ? show.stdout : "";
			for (const entry of extractTestCases(rel, baseSrc)) {
				beforeNames.add(entry.name.replace(/\s+/g, "_"));
			}
			const baseFns = extractGoTestFunctions(baseSrc);
			const faninMode = maxLeaves > MAX_SUBTEST_LEAVES;
			for (const [name, body] of extractGoTestFunctions(curSrc)) {
				if (faninMode || (body.includes("t.Run(") && baseFns.get(name) !== body)) touchedParents.set(name, rel);
			}
		}
		return { touchedParents, beforeNames };
	}

	private async measureSingleLeaf(
		pkgPattern: string,
		coverPkgArg: string,
		leaf: string,
		coverFile: string,
		timeout: number,
	): Promise<[string, Set<string> | null]> {
		const runArg = leaf
			.split("/")
			.map(seg => `^${seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)
			.join("/");
		await this.pi
			.exec("go", ["test", "-count=1", "-run", runArg, `-coverpkg=${coverPkgArg}`, `-coverprofile=${coverFile}`, pkgPattern], {
				cwd: this.workDir,
				timeout,
			})
			.catch(() => ({ code: 1, stdout: "", stderr: "" }));
		if (!existsSync(coverFile)) return [leaf, null];
		const blocks = parseCoverProfile(readFileSync(coverFile, "utf8"), this.modPath);
		return [leaf, new Set(blocks.filter(b => b.count > 0).map(blockKey))];
	}

	private async measureLeafBlockSets(
		pkgPattern: string,
		coverPkgArg: string,
		leaves: string[],
	): Promise<Map<string, Set<string>>> {
		const tmpDir = mkdtempSync(join(tmpdir(), "omp-cov-leaf-"));
		const coveredByLeaf = new Map<string, Set<string>>();
		try {
			const leafTimeout = this.boundedTimeout(LEAF_TEST_TIMEOUT_CAP_MS);
			const results = await Promise.all(
				leaves.map((leaf, i) =>
					this.measureSingleLeaf(pkgPattern, coverPkgArg, leaf, join(tmpDir, `leaf-${i}.out`), leafTimeout),
				),
			);
			for (const [leaf, blocks] of results) {
				if (blocks) coveredByLeaf.set(leaf, blocks);
			}
			return coveredByLeaf;
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	}

}

function groupTouchedGoTests(goPkgs: string[], files: string[]): Map<string, string[]> {
	const testFilesByPkg = new Map<string, string[]>();
	for (const rel of files) {
		if (!rel.endsWith("_test.go")) continue;
		const dir = dirname(rel);
		if (!goPkgs.includes(dir)) continue;
		const list = testFilesByPkg.get(dir) ?? [];
		list.push(rel);
		testFilesByPkg.set(dir, list);
	}
	return testFilesByPkg;
}

export async function collectCoverageGateFindings(
	pi: ExtensionAPI,
	scope: CoverageGateScope,
	goPkgs: string[],
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	cfg: QualityReferenceConfig,
): Promise<CoverageGateResult> {
	if (cfg.coverageGate === "off" || goPkgs.length === 0) return { findings: [], advisoryRules: [] };
	const fallbackDeadline = (scope.startedAtMs ?? Date.now()) + COVERAGE_WALL_BUDGET_MS;
	const deadlineMs = scope.deadlineMs !== undefined ? Math.min(scope.deadlineMs, fallbackDeadline) : fallbackDeadline;
	const remainingMs = () => deadlineMs - Date.now();
	if (remainingMs() < MIN_DIFF_COV_REMAINING_MS) return { findings: [], advisoryRules: [] };
	const modPath = readGoModulePath(scope.repoRoot);
	if (!modPath) return { findings: [], advisoryRules: [] };
	const workDir = await prepareWorkDir(pi, scope, goPkgs);
	if (!workDir) {
		return collectDirtyIndexUnderTestedRefactor(pi, scope, goPkgs, files, reports, cfg.coverageGate);
	}
	const runner = new CoverageRunner(pi, scope, workDir, modPath, cfg, deadlineMs);
	return runner.runAllChecks(goPkgs, files, reports);
}

async function collectDirtyIndexUnderTestedRefactor(
	pi: ExtensionAPI,
	scope: CoverageGateScope,
	goPkgs: string[],
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	mode: QualityReferenceConfig["coverageGate"],
): Promise<CoverageGateResult> {
	if (!reports.some(r => (r.diff.delta?.total_cognitive ?? 0) <= -25)) {
		return { findings: [], advisoryRules: [] };
	}
	const diffArgs =
		scope.source === "index"
			? ["diff", "--cached", "-U0", scope.baseRev, "--", ...goPkgs]
			: ["diff", "-U0", scope.baseRev, "--", ...goPkgs];
	const res = await pi.exec("git", diffArgs, { cwd: scope.repoRoot }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
	const diffText = res.code === 0 ? res.stdout : "";
	const testFiles = files.filter(f => f.endsWith("_test.go"));
	const addedTestLines = countAddedTestLines(diffText, scope.repoRoot, testFiles);
	const findings: GateFinding[] = [];
	const advisoryRules: RuleFinding[] = [];
	for (const { pkg, diff } of reports) {
		if (!goPkgs.includes(pkg)) continue;
		const hit = evaluateUnderTestedRefactor(
			pkg,
			diff.delta?.total_cognitive ?? 0,
			addedTestLines,
			hasExistingGoTests(scope.repoRoot, pkg),
			mode,
		);
		if (!hit) continue;
		findings.push(hit.finding);
		if (hit.ruleFinding.severity === "advisory") advisoryRules.push(hit.ruleFinding);
	}
	return { findings, advisoryRules };
}
