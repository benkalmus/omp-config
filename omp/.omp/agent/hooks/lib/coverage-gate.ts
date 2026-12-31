import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FunctionMetric, GateFinding, QualityDelta, RuleFinding } from "./quality.ts";
import type { QualityReferenceConfig } from "./reference.ts";
import { extractTestCases } from "./test-cases.ts";

const COVER_LINE_RE = /^(.+):(\d+)\.\d+,(\d+)\.\d+\s+(\d+)\s+(\d+)$/;
const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const GO_TEST_FUNC_RE = /^func\s+(Test\w+)\s*\(/;
const GO_LITERAL_OR_COMMENT_RE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|\/\/.*$/g;
const MAX_SUBTEST_LEAVES = 4;
const MIN_COVERED_RATIO = 0.85;
const MIN_UNCOVERED_BLOCKS = 2;
const COVERAGE_WALL_BUDGET_MS = 21_000;
const MIN_DIFF_COV_REMAINING_MS = 4_000;
const MIN_SUBTEST_REMAINING_MS = 6_000;
const DIFF_COV_TIMEOUT_CAP_MS = 8_000;
const LEAF_TEST_TIMEOUT_CAP_MS = 5_000;

export interface CoverageGateScope {
	repoRoot: string;
	baseRev: string;
	source: "index" | "worktree";
	startedAtMs?: number;
}

export interface CoverageGateResult {
	findings: GateFinding[];
	advisoryRules: RuleFinding[];
}

export interface CoverBlock {
	file: string;
	startLine: number;
	endLine: number;
	numStmt: number;
	count: number;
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

function fnIntervalsByFile(workDir: string, pkg: string, fns: FunctionMetric[]): Map<string, Array<[number, number]>> {
	const byFile = new Map<string, Array<[number, number]>>();
	const fileLinesCache = new Map<string, string[]>();
	for (const fn of fns) {
		const rel = pkg === "." || fn.file.startsWith(`${pkg}/`) ? fn.file : `${pkg}/${fn.file}`;
		let lines = fileLinesCache.get(rel);
		if (!lines) {
			const abs = join(workDir, ...rel.split("/"));
			if (!existsSync(abs)) continue;
			lines = readFileSync(abs, "utf8").split("\n");
			fileLinesCache.set(rel, lines);
		}
		const endLine = findGoFunctionEndLine(lines, fn.line);
		const list = byFile.get(rel) ?? [];
		list.push([fn.line, endLine]);
		byFile.set(rel, list);
	}
	return byFile;
}

function buildUncoveredFinding(
	pkg: string,
	uncovered: CoverBlock[],
	total: number,
	strict: boolean,
): { finding: GateFinding; ruleFinding: RuleFinding } {
	const top = uncovered.slice(0, 4).map(b => `${b.file}:${b.startLine}-${b.endLine}`);
	const pct = Math.round(((total - uncovered.length) / total) * 100);
	const message = `package ${pkg} has ${uncovered.length}/${total} uncovered diff block(s) (covered=${pct}% < 85%): ${top.join(", ")}; add boundary test cases covering those branches`;
	const ruleFinding: RuleFinding = {
		rule: "uncovered-diff-blocks",
		file: uncovered[0].file,
		line: uncovered[0].startLine,
		message,
		source: "coverage-gate:uncovered-diff-blocks",
		severity: strict ? "error" : "advisory",
		symbol: pkg,
		value: 1,
	};
	const finding: GateFinding = {
		pkg,
		severity: strict ? "universal" : "advisory",
		category: strict ? "rule" : "rule-advisory",
		message: strict ? message : `[83%] uncovered-diff-blocks: ${message}`,
		details: top,
	};
	return { finding, ruleFinding };
}

function evaluatePackageDiffCoverage(
	pkg: string,
	blocks: CoverBlock[],
	fnRanges: Map<string, Array<[number, number]>>,
	diffRanges: Map<string, Array<[number, number]>>,
	strict: boolean,
): { finding: GateFinding; ruleFinding: RuleFinding } | null {
	const matched: CoverBlock[] = [];
	for (const block of blocks) {
		const fRanges = fnRanges.get(block.file);
		const dRanges = diffRanges.get(block.file);
		if (fRanges && dRanges && overlapsAny(block, fRanges) && overlapsAny(block, dRanges)) {
			matched.push(block);
		}
	}
	const uncovered = matched.filter(b => b.count === 0);
	const coveredRatio = matched.length > 0 ? (matched.length - uncovered.length) / matched.length : 1;
	if (uncovered.length < MIN_UNCOVERED_BLOCKS || coveredRatio >= MIN_COVERED_RATIO) return null;
	return buildUncoveredFinding(pkg, uncovered, matched.length, strict);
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

function parseJsonSubtestName(line: string): string | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const ev = JSON.parse(trimmed) as { Action?: string; Test?: string };
		if ((ev.Action === "pass" || ev.Action === "fail") && ev.Test?.includes("/")) return ev.Test;
	} catch {
		return null;
	}
	return null;
}

function parseJsonLeafSubtests(stdout: string): Map<string, string[]> {
	const seen = new Set<string>();
	const ordered: string[] = [];
	for (const line of stdout.split("\n")) {
		const name = parseJsonSubtestName(line);
		if (name && !seen.has(name)) {
			seen.add(name);
			ordered.push(name);
		}
	}
	const leavesByParent = new Map<string, string[]>();
	for (const name of ordered) {
		if (ordered.some(other => other.startsWith(`${name}/`))) continue;
		const parent = name.slice(0, name.indexOf("/"));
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
		const sub = leaf.slice(leaf.indexOf("/") + 1);
		const lastSeg = leaf.slice(leaf.lastIndexOf("/") + 1);
		if (parentIsNew || (!beforeNames.has(sub) && !beforeNames.has(lastSeg))) {
			newLeaves.add(leaf);
		}
	}
	return newLeaves;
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
		eligible: Array<{ pkg: string; fns: FunctionMetric[] }>,
		files: string[],
	): Promise<CoverageGateResult> {
		const tmpDir = mkdtempSync(join(tmpdir(), "omp-cov-prof-"));
		try {
			const coverFile = join(tmpDir, "cover.out");
			const patterns = eligible.map(e => goPkgPattern(e.pkg));
			await this.pi
				.exec("go", ["test", "-count=1", `-coverpkg=${patterns.join(",")}`, `-coverprofile=${coverFile}`, ...patterns], {
					cwd: this.workDir,
					timeout: this.boundedTimeout(DIFF_COV_TIMEOUT_CAP_MS),
				})
				.catch(() => ({ code: 1, stdout: "", stderr: "" }));
			if (!existsSync(coverFile)) return { findings: [], advisoryRules: [] };
			const blocks = parseCoverProfile(readFileSync(coverFile, "utf8"), this.modPath);
			const diffRanges = await this.collectGoDiffRanges(eligible.map(e => e.pkg), files);
			return this.scoreEligiblePackages(eligible, blocks, diffRanges);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	}

	async checkPkgSubsumedSubtests(pkg: string, pkgTestFiles: string[]): Promise<CoverageGateResult> {
		if (this.remainingMs() < MIN_SUBTEST_REMAINING_MS) return { findings: [], advisoryRules: [] };
		const { touchedParents, beforeNames } = await this.collectTouchedSubtestInfo(pkgTestFiles);
		if (touchedParents.size === 0) return { findings: [], advisoryRules: [] };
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
		for (const [parent, leaves] of parseJsonLeafSubtests(jsonRes.stdout)) {
			if (leaves.length < 2 || leaves.length > MAX_SUBTEST_LEAVES) continue;
			const newLeaves = collectNewLeaves(parent, leaves, beforeNames);
			if (newLeaves.size === 0) continue;
			if (this.remainingMs() < 1_500) break;
			const coveredByLeaf = await this.measureLeafBlockSets(pkgPattern, leaves);
			const testFile = touchedParents.get(parent) ?? pkgTestFiles[0];
			this.appendSubsumedFindings(pkg, testFile, findSubsumedSubtests(leaves, newLeaves, coveredByLeaf), findings, advisoryRules);
		}
		return { findings, advisoryRules };
	}

	private scoreEligiblePackages(
		eligible: Array<{ pkg: string; fns: FunctionMetric[] }>,
		blocks: CoverBlock[],
		diffRanges: Map<string, Array<[number, number]>>,
	): CoverageGateResult {
		const findings: GateFinding[] = [];
		const advisoryRules: RuleFinding[] = [];
		const strict = this.cfg.coverageGate === "strict";
		for (const { pkg, fns } of eligible) {
			const hit = evaluatePackageDiffCoverage(pkg, blocks, fnIntervalsByFile(this.workDir, pkg, fns), diffRanges, strict);
			if (!hit) continue;
			findings.push(hit.finding);
			if (!strict) advisoryRules.push(hit.ruleFinding);
		}
		return { findings, advisoryRules };
	}

	private async collectGoDiffRanges(eligiblePkgs: string[], files: string[]): Promise<Map<string, Array<[number, number]>>> {
		const diffArgs =
			this.scope.source === "index"
				? ["diff", "--cached", "-U0", this.scope.baseRev, "--", ...eligiblePkgs]
				: ["diff", "-U0", this.scope.baseRev, "--", ...eligiblePkgs];
		const res = await this.pi
			.exec("git", diffArgs, { cwd: this.scope.repoRoot })
			.catch(() => ({ code: 1, stdout: "", stderr: "" }));
		const ranges = res.code === 0 ? parseDiffLineRanges(res.stdout) : new Map<string, Array<[number, number]>>();
		for (const rel of files) {
			if (!rel.endsWith(".go") || rel.endsWith("_test.go") || ranges.has(rel)) continue;
			const abs = join(this.workDir, ...rel.split("/"));
			if (!existsSync(abs)) continue;
			ranges.set(rel, [[1, readFileSync(abs, "utf8").split("\n").length]]);
		}
		return ranges;
	}

	private async collectTouchedSubtestInfo(
		pkgTestFiles: string[],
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
			for (const [name, body] of extractGoTestFunctions(curSrc)) {
				if (body.includes("t.Run(") && baseFns.get(name) !== body) touchedParents.set(name, rel);
			}
		}
		return { touchedParents, beforeNames };
	}

	private async measureSingleLeaf(
		pkgPattern: string,
		leaf: string,
		coverFile: string,
		timeout: number,
	): Promise<[string, Set<string> | null]> {
		const runArg = leaf
			.split("/")
			.map(seg => `^${seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)
			.join("/");
		await this.pi
			.exec("go", ["test", "-count=1", "-run", runArg, `-coverpkg=${pkgPattern}`, `-coverprofile=${coverFile}`, pkgPattern], {
				cwd: this.workDir,
				timeout,
			})
			.catch(() => ({ code: 1, stdout: "", stderr: "" }));
		if (!existsSync(coverFile)) return [leaf, null];
		const blocks = parseCoverProfile(readFileSync(coverFile, "utf8"), this.modPath);
		return [leaf, new Set(blocks.filter(b => b.count > 0).map(b => `${b.file}:${b.startLine}-${b.endLine}`))];
	}

	private async measureLeafBlockSets(pkgPattern: string, leaves: string[]): Promise<Map<string, Set<string>>> {
		const tmpDir = mkdtempSync(join(tmpdir(), "omp-cov-leaf-"));
		const coveredByLeaf = new Map<string, Set<string>>();
		try {
			const leafTimeout = this.boundedTimeout(LEAF_TEST_TIMEOUT_CAP_MS);
			const results = await Promise.all(
				leaves.map((leaf, i) => this.measureSingleLeaf(pkgPattern, leaf, join(tmpDir, `leaf-${i}.out`), leafTimeout)),
			);
			for (const [leaf, blocks] of results) {
				if (blocks) coveredByLeaf.set(leaf, blocks);
			}
			return coveredByLeaf;
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	}

	private appendSubsumedFindings(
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
				message: `[82%] subsumed-subtest-row: ${message}`,
				details: [`${testFile}:1 ${hit.subtest}`],
			});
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
	const deadlineMs = (scope.startedAtMs ?? Date.now()) + COVERAGE_WALL_BUDGET_MS;
	const remainingMs = () => deadlineMs - Date.now();
	if (remainingMs() < MIN_DIFF_COV_REMAINING_MS) return { findings: [], advisoryRules: [] };
	const modPath = readGoModulePath(scope.repoRoot);
	if (!modPath) return { findings: [], advisoryRules: [] };
	const workDir = await prepareWorkDir(pi, scope, goPkgs);
	if (!workDir) return { findings: [], advisoryRules: [] };
	const runner = new CoverageRunner(pi, scope, workDir, modPath, cfg, deadlineMs);
	const findings: GateFinding[] = [];
	const advisoryRules: RuleFinding[] = [];
	const diffByPkg = new Map(reports.map(r => [r.pkg, r.diff]));
	const eligible = goPkgs
		.map(pkg => ({ pkg, fns: diffByPkg.has(pkg) ? cog2Functions(diffByPkg.get(pkg)!) : [] }))
		.filter(entry => entry.fns.length > 0);
	if (eligible.length > 0) {
		const diffCov = await runner.runDiffCoverage(eligible, files);
		findings.push(...diffCov.findings);
		advisoryRules.push(...diffCov.advisoryRules);
	}
	for (const [pkg, pkgTestFiles] of groupTouchedGoTests(goPkgs, files)) {
		if (remainingMs() < MIN_SUBTEST_REMAINING_MS) break;
		const sub = await runner.checkPkgSubsumedSubtests(pkg, pkgTestFiles);
		findings.push(...sub.findings);
		advisoryRules.push(...sub.advisoryRules);
	}
	return { findings, advisoryRules };
}
