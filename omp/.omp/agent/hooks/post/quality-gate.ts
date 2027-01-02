import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { countAddedTestLines, evaluateUnderTestedRefactor } from "../lib/coverage-fanin.ts";
import { collectCoverageGateFindings, readGoModulePath } from "../lib/coverage-gate.ts";
import { collectStagedConfigHardcodedPaths } from "../lib/hardcoded-paths.ts";
import { checkHeadGoCompile, checkIndexGoCompile, isExecTimeout } from "../lib/index-compile.ts";
import {
	diffInternalImportsForFile,
	extractNewExportsForFile,
	isProdOverExportCandidate,
	type NewExportedSymbol,
} from "../lib/lang-exports-imports.ts";
import { shAdapter } from "../lib/adapters/sh.ts";
import { isExtensionlessCandidate, parseShellShebang } from "../lib/shebang.ts";
import {
	adapterForPath,
	adapterReferenceSpecs,
	boundedDeadlineTimeout,
	findRepoToolSourceDir,
	isDeadlineBelow,
	resolveExecutable,
	type AnalyzeRequest,
	type LanguageAdapter,
} from "../lib/adapters.ts";
import {
	AnalysisError,
	clusterAdvisoryDupFindings,
	diffReports,
	evaluateCombinedRefactorDelta,
	evaluateGateDelta,
	extractHighConfidenceAdvisories,
	formatFindings,
	hasFunctionBodyChange,
	makeQualityReport,
	maxRefactorCyclomaticDelta,
	parseGateMode,
	rankAndCapAdvisories,
	scoreRuleFinding,
	shouldBlock,
	softRefactorCyclomaticDelta,
	type FunctionMetric,
	type GateFinding,
	type GateMode,
	type QualityDelta,
	type QualityReport,
	type RuleFinding,
} from "../lib/quality.ts";
import {
	adjudicateFallbackFindings,
	adjudicateNewFindings,
	adjudicatorUnavailableReason,
	resolveAdjudicatorConfigRoot,
	writeAdjudicatorModeConfig,
	type AdjudicatorMode,
} from "../lib/adjudicator.ts";
import {
	ApprovedPlanTracker,
	extractAuthoritativeIntent,
	type AuthoritativeIntent,
	type IntentExtractionContext,
} from "../lib/intent-context.ts";
import { collectDiffAddedSymbols } from "../lib/topology-resolver.ts";
import {
	defaultReferenceConfig,
	loadReferenceConfig,
	parseReferenceConfig,
	type QualityReferenceConfig,
} from "../lib/reference.ts";
import { diffTestCases, extractTestCases, formatTestCaseDiff, type TestCaseEntry } from "../lib/test-cases.ts";
import { isAdvisoryCategory } from "../lib/quality.ts";
import {
	extractScopedAddPaths,
	isAmendReplacingMessage,
	isAmendWithoutMessage,
	isGitCommitCommand,
	resolveTargetDetails,
	resolveTargetDir,
	unresolvedCommitDirError,
	usesStagedIndex,
} from "../lib/git-target.ts";
import {
	extractAllCommentWordSets,
	findDroppedRationaleComments,
	isRationaleCodeFile,
} from "../lib/rationale-comments.ts";
import {
	canonicalize,
	resolveGitRoot,
	snapshotUnits,
	type SnapshotResult,
	type UnitSnapshotSpec,
} from "../lib/snapshot.ts";

export { extractScopedAddPaths, isGitCommitCommand, resolveTargetDir, usesStagedIndex };

const GATE_TAG = "[quality-gate]";
const DEFAULT_COMMIT_GATE_BUDGET_MS = 24_000;
const NO_TESTS_TRAILER_RE = /\bNo-Tests:\s*\S+/i;
const ALLOW_TEST_EDIT_RE = /\bAllow-Test-Edit:\s*\S+/i;
const ALLOW_SLICING_RE = /\bAllow-Slicing:\s*\S+/i;
const ALLOW_THIN_PKG_RE = /\bAllow-Thin-Package:\s*\S+/i;
const ALLOW_EXPORT_RE = /\bAllow-Export:\s*\S+/i;
const ALLOW_COMMENT_DROP_RE = /\bAllow-Comment-Drop:\s*\S+/i;
const ALLOW_ADVISORY_RE = /\bAllow-Advisory:\s*\S+/i;
const ALLOW_FALLBACK_RE = /\bAllow-Fallback:\s*\S+/i;
const ALLOW_MULTI_COMMIT_RE = /\bAllow-Multi-Commit:\s*\S+/i;
const COMMIT_FILE_FLAG_RE = /(?:^|\s)(?:-F|--file)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|(\S+))/;

export function resolveHeadlessLateHotspotMs(envValue = process.env.OMP_MAX_TIME_S): number {
	const parsed = Number(envValue);
	const maxTimeSec = Number.isFinite(parsed) && parsed > 0 ? parsed : 900;
	return Math.round(maxTimeSec * 0.82 * 1000);
}

export interface TouchedUnit {
	adapter: LanguageAdapter;
	relDir: string;
}

// hasAncestorUnit reports whether another unit of the same adapter already covers this unit's directory tree; the root unit "." covers everything.
function hasAncestorUnit(unit: TouchedUnit, units: TouchedUnit[]): boolean {
	if (!unit.adapter.recursiveUnits) return false;
	return units.some(other => {
		if (other.adapter.id !== unit.adapter.id || other.relDir === unit.relDir) return false;
		return unit.relDir.startsWith(other.relDir === "." ? "" : `${other.relDir}/`);
	});
}

export function dropNestedUnits(units: TouchedUnit[]): TouchedUnit[] {
	return units.filter(unit => !hasAncestorUnit(unit, units));
}

export function resolveCommitGateDeadlineMs(startedAtMs: number): number | undefined {
	const raw = process.env.OMP_COMMIT_GATE_TIMEOUT_MS?.trim();
	if (raw === "0") return undefined;
	if (raw && /^\d+$/.test(raw) && Number(raw) > 0) return startedAtMs + Number(raw);
	return startedAtMs + DEFAULT_COMMIT_GATE_BUDGET_MS;
}

function deadlineSkipFinding(pkg: string, checkName: string): GateFinding {
	return {
		pkg,
		severity: "advisory",
		category: "gate-deadline-skipped",
		message: `skipped ${checkName} (commit gate deadline reached)`,
	};
}

interface CommitScope {
	repoRoot: string;
	baseRev: string;
	testCompareRev: string;
	source: "index" | "worktree";
	commitText: string;
	startedAtMs?: number;
	deadlineMs?: number;
}

function addUnits(units: Map<string, TouchedUnit>, touchedPaths: string[], repoRoot?: string): void {
	for (const raw of touchedPaths) {
		const abs = repoRoot ? join(repoRoot, ...raw.split("/")) : raw;
		const probe = repoRoot && existsSync(abs) ? abs : raw;
		const adapter = adapterForPath(probe);
		if (!adapter) continue;
		const relDir = dirname(raw.replace(/\\/g, "/"));
		const unitRel = relDir === "." ? "." : relDir;
		const key = `${adapter.id}|${unitRel}`;
		if (!units.has(key)) units.set(key, { adapter, relDir: unitRel });
	}
}

async function execGitLines(
	pi: ExtensionAPI,
	repoRoot: string,
	args: string[],
): Promise<{ lines: string[]; error?: string }> {
	const res = await pi.exec("git", args, { cwd: repoRoot }).catch(err => ({
		code: 1,
		stdout: "",
		stderr: err instanceof Error ? err.message : String(err),
	}));
	if (res.code !== 0) {
		const detail = (res.stderr || res.stdout || `exit code ${res.code}`).trim().split("\n")[0];
		return { lines: [], error: `git ${args[0]} failed (${detail})` };
	}
	if (!res.stdout.trim()) return { lines: [] };
	return { lines: res.stdout.split("\n") };
}

function appendRenamePaths(files: string[], rawPath: string): void {
	if (!rawPath) return;
	for (const part of rawPath.split(" -> ")) {
		const trimmed = part.trim();
		if (trimmed) files.push(trimmed);
	}
}

async function listStagedGitFiles(
	pi: ExtensionAPI,
	repoRoot: string,
	baseRev = "HEAD",
): Promise<{ files: string[]; error?: string }> {
	const args = ["diff", "--cached", "--name-only", "--diff-filter=ACMRD"];
	if (baseRev && baseRev !== "HEAD") args.push(baseRev);
	const res = await execGitLines(pi, repoRoot, args);
	if (res.error) return { files: [], error: res.error };
	const files: string[] = [];
	for (const line of res.lines) appendRenamePaths(files, line.trim());
	return { files };
}

async function listWorkingGitFiles(
	pi: ExtensionAPI,
	repoRoot: string,
	baseRev = "HEAD",
): Promise<{ files: string[]; error?: string }> {
	const res = await execGitLines(pi, repoRoot, ["status", "--porcelain", "--untracked-files=all"]);
	if (res.error) return { files: [], error: res.error };
	const seen = new Set<string>();
	const collect = (raw: string): void => {
		const tmp: string[] = [];
		appendRenamePaths(tmp, raw);
		for (const item of tmp) seen.add(item);
	};
	for (const line of res.lines) collect(line.slice(3).trim());
	if (baseRev && baseRev !== "HEAD") {
		const committed = await execGitLines(pi, repoRoot, ["diff", "--name-only", "--diff-filter=ACMRD", baseRev]);
		if (committed.error) return { files: [], error: committed.error };
		for (const line of committed.lines) collect(line.trim());
	}
	return { files: [...seen] };
}

function addDirtyUnder(
	units: Map<string, TouchedUnit>,
	matchedFiles: Set<string>,
	dirtyFiles: string[],
	rel: string,
	repoRoot: string,
): boolean {
	const prefix = `${rel}/`;
	let matched = false;
	for (const file of dirtyFiles) {
		if (file === rel || file.startsWith(prefix)) {
			addUnits(units, [file], repoRoot);
			matchedFiles.add(file);
			matched = true;
		}
	}
	return matched;
}

async function scopedAddUnits(
	pi: ExtensionAPI,
	repoRoot: string,
	targetDir: string,
	scopedAddPaths: string[],
	baseRev = "HEAD",
): Promise<{ units: Map<string, TouchedUnit>; files: string[]; error?: string }> {
	const units = new Map<string, TouchedUnit>();
	const matchedFiles = new Set<string>();
	const canonRoot = canonicalize(repoRoot);
	const canonTarget = canonicalize(targetDir);
	const staged = await listStagedGitFiles(pi, canonRoot, baseRev);
	if (staged.error) return { units, files: [], error: staged.error };
	addUnits(units, staged.files, canonRoot);
	for (const f of staged.files) matchedFiles.add(f);
	const dirty = await listWorkingGitFiles(pi, canonRoot, baseRev);
	if (dirty.error) return { units, files: [], error: dirty.error };
	for (const rawAdd of scopedAddPaths) {
		const rel = relative(canonRoot, resolve(canonTarget, rawAdd)).replace(/\\/g, "/").replace(/\/+$/, "");
		if (!rel || rel.startsWith("..") || !addDirtyUnder(units, matchedFiles, dirty.files, rel, canonRoot)) {
			addUnits(units, dirty.files, canonRoot);
			for (const f of dirty.files) matchedFiles.add(f);
			return { units, files: [...matchedFiles] };
		}
	}
	return { units, files: [...matchedFiles] };
}

async function listTouchedUnits(
	pi: ExtensionAPI,
	repoRoot: string,
	targetDir: string,
	source: "index" | "worktree",
	scopedAddPaths: string[] | null,
	baseRev = "HEAD",
): Promise<{ units: TouchedUnit[]; files: string[]; error?: string }> {
	let units: Map<string, TouchedUnit>;
	let files: string[];
	if (scopedAddPaths && scopedAddPaths.length > 0) {
		const scoped = await scopedAddUnits(pi, repoRoot, targetDir, scopedAddPaths, baseRev);
		if (scoped.error) return { units: [], files: [], error: scoped.error };
		units = scoped.units;
		files = scoped.files;
	} else {
		const listed = source === "index"
			? await listStagedGitFiles(pi, repoRoot, baseRev)
			: await listWorkingGitFiles(pi, repoRoot, baseRev);
		if (listed.error) return { units: [], files: [], error: listed.error };
		units = new Map<string, TouchedUnit>();
		files = listed.files;
		addUnits(units, files, repoRoot);
		if (source === "index") await addStagedShebangUnits(pi, repoRoot, files, units);
	}
	const sorted = [...units.values()].sort((a, b) => {
		if (a.relDir !== b.relDir) return a.relDir < b.relDir ? -1 : 1;
		return a.adapter.id < b.adapter.id ? -1 : a.adapter.id > b.adapter.id ? 1 : 0;
	});
	return { units: dropNestedUnits(sorted), files };
}

async function addStagedShebangUnits(
	pi: ExtensionAPI,
	repoRoot: string,
	files: string[],
	units: Map<string, TouchedUnit>,
): Promise<void> {
	for (const rel of files) {
		if (!isExtensionlessCandidate(rel)) continue;
		const blob = await readGitObject(pi, repoRoot, `:${rel}`);
		if (!blob || parseShellShebang(blob).dialect === null) continue;
		const relDir = dirname(rel.replace(/\\/g, "/"));
		const key = `${shAdapter.id}|${relDir}`;
		if (!units.has(key)) units.set(key, { adapter: shAdapter, relDir });
	}
}

function isHandledTestFile(repoRel: string): boolean {
	const adapter = adapterForPath(repoRel);
	if (!adapter) return false;
	const base = repoRel.includes("/") ? repoRel.slice(repoRel.lastIndexOf("/") + 1) : repoRel;
	return adapter.isTestFile(base);
}

async function readGitObject(pi: ExtensionAPI, repoRoot: string, spec: string): Promise<string | null> {
	const res = await pi.exec("git", ["show", spec], { cwd: repoRoot }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
	return res.code === 0 ? res.stdout : null;
}

async function readCurrentTestSource(pi: ExtensionAPI, scope: CommitScope, rel: string): Promise<string | null> {
	if (scope.source === "index") return readGitObject(pi, scope.repoRoot, `:${rel}`);
	const abs = join(scope.repoRoot, ...rel.split("/"));
	return existsSync(abs) ? readFileSync(abs, "utf8") : null;
}

async function execGitTrimmed(pi: ExtensionAPI, repoRoot: string, args: string[]): Promise<string> {
	const res = await pi.exec("git", args, { cwd: repoRoot }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
	return res.code === 0 ? res.stdout.trim() : "";
}

async function resolveSessionBaseRev(
	pi: ExtensionAPI,
	repoRoot: string,
	sessionBaseByRepo: Map<string, string>,
): Promise<string> {
	const existing = sessionBaseByRepo.get(repoRoot);
	if (existing) return existing;
	const sha = await execGitTrimmed(pi, repoRoot, ["rev-parse", "--verify", "HEAD"]);
	if (!sha) return "HEAD";
	sessionBaseByRepo.set(repoRoot, sha);
	return sha;
}

async function collectCommitTestCaseDiff(
	pi: ExtensionAPI,
	scope: CommitScope,
	files: string[],
): Promise<{ summary: string; signature: string } | null> {
	const testFiles = files.filter(isHandledTestFile);
	if (testFiles.length === 0) return null;
	const compareRev = scope.testCompareRev;
	const beforeAll: TestCaseEntry[] = [];
	const afterAll: TestCaseEntry[] = [];
	for (const rel of testFiles) {
		const baseSrc = await readGitObject(pi, scope.repoRoot, `${compareRev}:${rel}`);
		if (baseSrc !== null) beforeAll.push(...extractTestCases(rel, baseSrc));
		const curSrc = await readCurrentTestSource(pi, scope, rel);
		if (curSrc !== null) afterAll.push(...extractTestCases(rel, curSrc));
	}
	const diff = diffTestCases(beforeAll, afterAll);
	const summary = formatTestCaseDiff(diff);
	if (!summary) return null;
	return { summary, signature: diff.signature };
}

function checkSlicingPause(reports: Array<{ pkg: string; diff: QualityDelta }>): string | null {
	let totalCyc = 0;
	let totalCog = 0;
	let totalHotspots = 0;
	for (const { diff } of reports) {
		totalCyc += diff.delta.total_cyclomatic;
		totalCog += diff.delta.total_cognitive;
		totalHotspots += diff.delta.hotspot_count;
	}
	const softMax = softRefactorCyclomaticDelta(totalCog);
	const hardMax = maxRefactorCyclomaticDelta(totalCog, totalHotspots);
	if (totalCog >= 0 || totalCyc <= softMax || totalCyc > hardMax) return null;
	return (
		`${GATE_TAG} Micro-helper slicing check: total_cyclomatic grew +${totalCyc} (max +${softMax}) while total_cognitive dropped ${totalCog}.\n` +
		`Consolidate single-caller micro-helpers and unify duplicate branches, or include "Allow-Slicing: <reason>" in the commit message.`
	);
}

function extractCommitText(rawInput: unknown, targetDir: string): string {
	if (!rawInput || typeof rawInput !== "object") return "";
	const obj = rawInput as { command?: unknown; code?: unknown };
	const raw = typeof obj.command === "string" ? obj.command : typeof obj.code === "string" ? obj.code : "";
	const base = raw.replaceAll("\\n", "\n");
	const fileMatch = COMMIT_FILE_FLAG_RE.exec(raw);
	const msgPath = fileMatch?.[1] ?? fileMatch?.[2] ?? fileMatch?.[3];
	if (msgPath) {
		const abs = resolve(targetDir, msgPath);
		if (existsSync(abs)) {
			try {
				return `${base}\n${readFileSync(abs, "utf8")}`;
			} catch {
				// ignore unreadable file
			}
		}
	}
	return base;
}

interface MissingTestChange {
	prodFiles: string[];
	absCog: number;
	absCyc: number;
	maxDelta: number;
}

function measureProdChange(
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): MissingTestChange | null {
	const prodFiles = files.filter(f => adapterForPath(f) !== null && !isHandledTestFile(f));
	if (prodFiles.length === 0) return null;
	let absCog = 0;
	let absCyc = 0;
	for (const { diff } of reports) {
		absCog += Math.abs(diff.delta.total_cognitive);
		absCyc += Math.abs(diff.delta.total_cyclomatic);
	}
	return { prodFiles, absCog, absCyc, maxDelta: Math.max(absCog, absCyc) };
}

async function checkMissingTestPause(
	pi: ExtensionAPI,
	scope: CommitScope,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): Promise<string | null> {
	const change = measureProdChange(files, reports);
	if (!change || change.maxDelta < 5) return null;
	if (await hasRealTestCaseUpdate(pi, scope, files)) return null;
	const sorted = [...change.prodFiles].sort();
	return (
		`${GATE_TAG} Missing-test check: ${sorted.length} production file(s) changed with 0 added/updated test cases (${sorted.slice(0, 4).join(", ")}).\n` +
		`Add or update table-driven tests, or include "No-Tests: <reason>" in the commit message.`
	);
}

async function checkTestConfirmations(
	pi: ExtensionAPI,
	scope: CommitScope,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): Promise<string[]> {
	const msgs: string[] = [];
	if (!ALLOW_TEST_EDIT_RE.test(scope.commitText)) {
		const tcCheck = await collectCommitTestCaseDiff(pi, scope, files);
		if (tcCheck) {
			msgs.push(
				`${GATE_TAG} Test-case change check: ${tcCheck.summary}\n` +
				`Verify every removed or edited test case is intentional and include "Allow-Test-Edit: <reason>" in the commit message.`,
			);
		}
	}
	if (!NO_TESTS_TRAILER_RE.test(scope.commitText)) {
		const noTestMsg = await checkMissingTestPause(pi, scope, files, reports);
		if (noTestMsg) msgs.push(noTestMsg);
	}
	return msgs;
}

async function checkStructureConfirmations(
	pi: ExtensionAPI,
	scope: CommitScope,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): Promise<string[]> {
	const msgs: string[] = [];
	if (!ALLOW_SLICING_RE.test(scope.commitText)) {
		const sliceMsg = checkSlicingPause(reports);
		if (sliceMsg) msgs.push(sliceMsg);
	}
	if (!ALLOW_THIN_PKG_RE.test(scope.commitText)) {
		const thinPkgMsg = await checkThinNewPackagePause(pi, scope, files, reports);
		if (thinPkgMsg) msgs.push(thinPkgMsg);
	}
	if (!ALLOW_EXPORT_RE.test(scope.commitText)) {
		const overExpMsg = await checkOverExportedPause(pi, scope, files);
		if (overExpMsg) msgs.push(overExpMsg);
	}
	return msgs;
}

async function checkCommitConfirmations(
	pi: ExtensionAPI,
	scope: CommitScope,
	listed: { files: string[]; error?: string },
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): Promise<string | null> {
	if (listed.error) return null;
	const testMsgs = await checkTestConfirmations(pi, scope, listed.files, reports);
	const structMsgs = await checkStructureConfirmations(pi, scope, listed.files, reports);
	const msgs = [...testMsgs, ...structMsgs];
	return msgs.length > 0 ? msgs.join("\n") : null;
}

function hasUnmatchedTestCase(beforeCases: TestCaseEntry[], afterCases: TestCaseEntry[]): boolean {
	const beforeCounts = new Map<string, number>();
	for (const c of beforeCases) {
		const k = `${c.name}|${c.bodyHash}`;
		beforeCounts.set(k, (beforeCounts.get(k) ?? 0) + 1);
	}
	for (const c of afterCases) {
		const k = `${c.name}|${c.bodyHash}`;
		const rem = beforeCounts.get(k) ?? 0;
		if (rem > 0) beforeCounts.set(k, rem - 1);
		else return true;
	}
	return false;
}

async function hasRealTestCaseUpdate(
	pi: ExtensionAPI,
	scope: CommitScope,
	files: string[],
): Promise<boolean> {
	for (const rel of files.filter(isHandledTestFile)) {
		const curSrc = await readCurrentTestSource(pi, scope, rel);
		if (curSrc === null) continue;
		const afterCases = extractTestCases(rel, curSrc);
		if (afterCases.length === 0) continue;
		const baseSrc = (await readGitObject(pi, scope.repoRoot, `${scope.baseRev}:${rel}`)) ?? "";
		if (hasUnmatchedTestCase(extractTestCases(rel, baseSrc), afterCases)) return true;
	}
	return false;
}

async function checkHardMissingTests(
	pi: ExtensionAPI,
	scope: CommitScope,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): Promise<GateFinding[]> {
	if (process.env.OMP_GATE_ALLOW_NO_TESTS === "1") return [];
	if (NO_TESTS_TRAILER_RE.test(scope.commitText)) return [];
	const change = measureProdChange(files, reports);
	if (!change || change.maxDelta < 10) return [];
	if (await hasRealTestCaseUpdate(pi, scope, files)) return [];
	return [
		{
			pkg: ".",
			severity: "universal",
			category: "missing-tests",
			message: `large production change (|cog|=${change.absCog}, |cyc|=${change.absCyc}) with 0 added/updated test cases; add table-driven tests or include a "No-Tests: <reason>" commit trailer`,
			details: change.prodFiles.slice(0, 6),
		},
	];
}

function isGoProdFile(rel: string): boolean {
	return rel.endsWith(".go") && !rel.endsWith("_test.go");
}

function groupGoProdDirs(files: string[]): string[] {
	const dirs = new Set<string>();
	for (const rel of files) {
		if (isGoProdFile(rel)) {
			const dir = dirname(rel);
			if (dir !== ".") dirs.add(dir);
		}
	}
	return [...dirs];
}

async function isSharedLeafNewPackage(
	pi: ExtensionAPI,
	scope: CommitScope,
	files: string[],
	dir: string,
	diff: QualityDelta,
): Promise<boolean> {
	if (diff.functions.added.length < 1 || diff.delta.total_cognitive < 3) return false;
	const modPath = readGoModulePath(scope.repoRoot);
	if (!modPath) return false;
	const targetImport = `${modPath}/${dir}`;
	const importers = new Set<string>();
	for (const rel of files.filter(isGoProdFile)) {
		const pkgDir = dirname(rel);
		if (pkgDir === dir || importers.has(pkgDir)) continue;
		const src = await readCurrentTestSource(pi, scope, rel);
		if (src && extractGoImports(src).has(targetImport)) importers.add(pkgDir);
	}
	return importers.size >= 2;
}

async function checkThinNewPackagePause(
	pi: ExtensionAPI,
	scope: CommitScope,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): Promise<string | null> {
	const newPkgs: string[] = [];
	const byPkg = new Map(reports.map(r => [r.pkg, r.diff]));
	for (const dir of groupGoProdDirs(files)) {
		const headRes = await execGitLines(pi, scope.repoRoot, ["ls-tree", "--name-only", scope.baseRev, "--", dir]);
		if (!headRes.error && headRes.lines.some(line => line.trim() !== "")) continue;
		const diff = byPkg.get(dir);
		if (!diff) continue;
		const totalCog = diff.delta.total_cognitive;
		const funcs = diff.functions.added.length;
		if (funcs > 2 && totalCog >= 12) continue;
		if (await isSharedLeafNewPackage(pi, scope, files, dir, diff)) continue;
		newPkgs.push(`${dir} (${funcs} func(s), total_cognitive=${totalCog})`);
	}
	if (newPkgs.length === 0) return null;
	return (
		`${GATE_TAG} Thin new package check: ${newPkgs.join(", ")}.\n` +
		`Keep helpers in an existing owning package or include "Allow-Thin-Package: <reason>" in the commit message.`
	);
}

async function hasExternalGoCaller(
	pi: ExtensionAPI,
	scope: CommitScope,
	pkgDir: string,
	qualified: string,
): Promise<boolean> {
	const grepArgs = ["grep", "-l", ...(scope.source === "index" ? [] : ["--untracked"]), "-F", qualified, "--", "*.go"];
	const grepRes = await execGitLines(pi, scope.repoRoot, grepArgs);
	return grepRes.lines.map(s => s.trim()).some(s => s && dirname(s) !== pkgDir);
}

async function readPkgGoFuncSigs(
	pi: ExtensionAPI,
	scope: CommitScope,
	pkgDir: string,
	pkgName: string,
	files: string[],
): Promise<Array<{ qualified: string; sig: string }>> {
	const rels = new Set(files.filter(f => isGoProdFile(f) && dirname(f) === pkgDir));
	const absDir = join(scope.repoRoot, ...pkgDir.split("/"));
	if (existsSync(absDir)) {
		for (const name of readdirSync(absDir)) {
			if (isGoProdFile(name)) rels.add(`${pkgDir}/${name}`);
		}
	}
	const sigs: Array<{ qualified: string; sig: string }> = [];
	for (const rel of rels) {
		const src = await readCurrentTestSource(pi, scope, rel);
		if (!src) continue;
		for (const m of src.matchAll(/^func\s+([A-Z]\w*)([\s\S]*?)\{\s*$/gm)) {
			sigs.push({ qualified: `${pkgName}.${m[1]}`, sig: m[2] });
		}
	}
	return sigs;
}

async function isSymbolExternallyUsed(
	pi: ExtensionAPI,
	scope: CommitScope,
	pkgDir: string,
	pkgName: string,
	sym: NewExportedSymbol,
	files: string[],
): Promise<boolean> {
	if (await hasExternalGoCaller(pi, scope, pkgDir, `${pkgName}.${sym.name}`)) return true;
	if (sym.kind !== "type") return false;
	const pkgFuncs = await readPkgGoFuncSigs(pi, scope, pkgDir, pkgName, files);
	const typeRe = new RegExp(`\\b${sym.name}\\b`);
	for (const fn of pkgFuncs) {
		if (typeRe.test(fn.sig) && await hasExternalGoCaller(pi, scope, pkgDir, fn.qualified)) return true;
	}
	return false;
}

function grepPathspecsForLang(lang: NewExportedSymbol["lang"]): string[] {
	if (lang === "go") return ["*.go"];
	if (lang === "python") return ["*.py", "*.pyi"];
	return ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"];
}

async function hasExternalModuleCaller(
	pi: ExtensionAPI,
	scope: CommitScope,
	sym: NewExportedSymbol,
): Promise<boolean> {
	const pathspecs = grepPathspecsForLang(sym.lang);
	const lsArgs = [
		"ls-files",
		...(scope.source === "index" ? ["--cached"] : ["--cached", "--others", "--exclude-standard"]),
		"--",
		...pathspecs,
	];
	const lsRes = await execGitLines(pi, scope.repoRoot, lsArgs);
	const peerFiles = lsRes.lines.map(s => s.trim()).filter(s => s && s !== sym.file);
	// A single-module repo has no peer files to import from, so module exports are its public boundary.
	if (peerFiles.length === 0) return true;
	const grepArgs = [
		"grep",
		"-l",
		...(scope.source === "index" ? [] : ["--untracked"]),
		"-w",
		sym.name,
		"--",
		...pathspecs,
	];
	const grepRes = await execGitLines(pi, scope.repoRoot, grepArgs);
	return grepRes.lines.map(s => s.trim()).some(s => s && s !== sym.file);
}

async function isNewExportExternallyUsed(
	pi: ExtensionAPI,
	scope: CommitScope,
	sym: NewExportedSymbol,
	files: string[],
): Promise<boolean> {
	if (sym.lang !== "go") return hasExternalModuleCaller(pi, scope, sym);
	const pkgName = sym.qualified.split(".")[0];
	return isSymbolExternallyUsed(pi, scope, sym.unitDir, pkgName, sym, files);
}

async function checkOverExportedPause(
	pi: ExtensionAPI,
	scope: CommitScope,
	files: string[],
): Promise<string | null> {
	const overExported: string[] = [];
	const prodFiles = files.filter(isProdOverExportCandidate);
	for (const rel of prodFiles) {
		const curSrc = await readCurrentTestSource(pi, scope, rel);
		if (!curSrc) continue;
		const baseSrc = (await readGitObject(pi, scope.repoRoot, `${scope.baseRev}:${rel}`)) ?? "";
		for (const sym of extractNewExportsForFile(rel, baseSrc, curSrc)) {
			if (sym.lang === "go" && sym.kind === "value") continue;
			if (!(await isNewExportExternallyUsed(pi, scope, sym, files))) {
				overExported.push(`${rel}: ${sym.qualified}`);
			}
		}
	}
	if (overExported.length === 0) return null;
	return (
		`${GATE_TAG} Over-exported symbol check: ${overExported.slice(0, 6).join(", ")} have 0 external callers.\n` +
		`Unexport internal helpers/types or include "Allow-Export: <reason>" in the commit message.`
	);
}

function extractGoImports(src: string): Set<string> {
	const imps = new Set<string>();
	for (const block of src.matchAll(/\bimport\s*\(([\s\S]*?)\)/g)) {
		for (const m of block[1].matchAll(/"([^"\s]+)"/g)) imps.add(m[1]);
	}
	for (const m of src.matchAll(/^import\s+(?:[A-Za-z_.]\w*\s+)?"([^"\s]+)"/gm)) {
		imps.add(m[1]);
	}
	return imps;
}


async function collectRepoScopeAdvisories(
	pi: ExtensionAPI,
	scope: CommitScope,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): Promise<GateFinding[]> {
	const isRefactor = reports.reduce((s, r) => s + r.diff.delta.total_cognitive, 0) < 0;
	if (!isRefactor) return [];
	const goModPath = readGoModulePath(scope.repoRoot);
	const newImports: string[] = [];
	for (const rel of files) {
		if (isHandledTestFile(rel)) continue;
		const curSrc = await readCurrentTestSource(pi, scope, rel);
		if (!curSrc) continue;
		const baseSrc = (await readGitObject(pi, scope.repoRoot, `${scope.baseRev}:${rel}`)) ?? "";
		newImports.push(...diffInternalImportsForFile(rel, baseSrc, curSrc, { goModPath, repoRoot: scope.repoRoot }));
	}
	if (newImports.length === 0) return [];
	return [{
		pkg: ".",
		severity: "advisory",
		category: "internal-import-fanout",
		message: `${newImports.length} new internal package import(s) added during refactor`,
		details: newImports.slice(0, 6),
	}];
}

function extensionlessBasenamesByDir(files: string[]): Map<string, string[]> {
	const byDir = new Map<string, string[]>();
	for (const raw of files) {
		const norm = raw.replace(/\\/g, "/");
		const base = basename(norm);
		if (!base || base.includes(".")) continue;
		const dir = dirname(norm);
		const list = byDir.get(dir) ?? [];
		if (!list.includes(base)) list.push(base);
		byDir.set(dir, list);
	}
	return byDir;
}

function collectSpecs(units: TouchedUnit[], repoRoot: string, files: string[] = []): UnitSnapshotSpec[] {
	const specByKey = new Map<string, UnitSnapshotSpec>();
	const extraByDir = extensionlessBasenamesByDir(files);
	for (const unit of units) {
		for (const spec of adapterReferenceSpecs(unit.adapter, repoRoot, unit.relDir)) {
			const extra = extraByDir.get(spec.relDir);
			const includeBasenames = extra
				? [...new Set([...(spec.includeBasenames ?? []), ...extra])]
				: spec.includeBasenames;
			const next = includeBasenames ? { ...spec, includeBasenames } : spec;
			specByKey.set(`${next.relDir}|${next.shallow ? "shallow" : "full"}|${next.extensions.join(",")}`, next);
		}
	}
	return [...specByKey.values()];
}

async function tryAnalyze(
	pi: ExtensionAPI,
	unit: TouchedUnit,
	req: Parameters<LanguageAdapter["analyze"]>[1],
): Promise<{ report?: Awaited<ReturnType<LanguageAdapter["analyze"]>>; error?: string; timedOut?: boolean }> {
	try {
		const report = await unit.adapter.analyze(pi, req);
		return { report };
	} catch (err) {
		return {
			error: err instanceof Error ? err.message : String(err),
			timedOut: err instanceof AnalysisError ? err.timedOut : false,
		};
	}
}

function timeoutOrUniversalError(pkg: string, checkName: string, message: string, timedOut = false): GateFinding {
	return timedOut ? deadlineSkipFinding(pkg, checkName) : { pkg, severity: "universal", message };
}

function downgradeAdvisory(
	findings: GateFinding[],
	_adapterId: string,
	referenceConfig: QualityReferenceConfig,
): GateFinding[] {
	if (referenceConfig.enforcement === "block") {
		return findings;
	}
	const blocking = new Set(referenceConfig.blockingCategories);
	return findings.map(finding =>
		finding.category && isAdvisoryCategory(finding.category) && !blocking.has(finding.category)
			? { ...finding, severity: "refactor" as const }
			: finding,
	);
}

function buildUnitRequest(
	unitDir: string,
	snapshotRoot: string,
	repoRoot: string,
	referenceConfig: QualityReferenceConfig,
	deadlineMs?: number,
	externalDiagnosticSources?: ReadonlySet<string>,
): AnalyzeRequest {
	const fullCorpus = referenceConfig.corpus !== "unit";
	return {
		unitDir,
		cwd: repoRoot,
		repoRoot: fullCorpus ? snapshotRoot : repoRoot,
		referenceRoot: fullCorpus ? snapshotRoot : undefined,
		referenceCorpus: referenceConfig.corpus,
		referenceConfig,
		deadlineMs,
		externalDiagnosticSources,
	};
}

function summarizeBaseUnitTests(
	baseUnitDir: string,
	unit: TouchedUnit,
	baseReport: { testFunctions?: unknown[] },
): { hasBaseTests: boolean; baseTestFiles: string[] } {
	const baseTestFiles = existsSync(baseUnitDir)
		? readdirSync(baseUnitDir)
				.filter(name => unit.adapter.isTestFile(name))
				.map(name => (unit.relDir === "." ? name : `${unit.relDir}/${name}`))
		: [];
	const hasBaseTests = (baseReport.testFunctions?.length ?? 0) > 0 || baseTestFiles.length > 0;
	return { hasBaseTests, baseTestFiles };
}

interface AnalyzedUnitOutcome {
	findings: GateFinding[];
	reports: Array<{ pkg: string; diff: QualityDelta }>;
	unitFunctions?: FunctionMetric[];
	hasBaseTests: boolean;
	baseTestFiles: string[];
}

function recordAnalyzedUnit(
	unitRelDir: string,
	result: AnalyzedUnitOutcome,
	acc: {
		findings: GateFinding[];
		reports: Array<{ pkg: string; diff: QualityDelta }>;
		unitFunctions: Map<string, FunctionMetric[]>;
		baseTestedPkgs: Set<string>;
		baseTestFiles: Set<string>;
	},
): void {
	acc.findings.push(...result.findings);
	acc.reports.push(...result.reports);
	if (result.unitFunctions) acc.unitFunctions.set(unitRelDir, result.unitFunctions);
	if (result.hasBaseTests) acc.baseTestedPkgs.add(unitRelDir);
	for (const tf of result.baseTestFiles) acc.baseTestFiles.add(tf);
}

function reconcileSkippedExternalChecks(
	baseReport: QualityReport,
	currentReport: QualityReport,
): { effectiveCurrent: QualityReport; skippedChecks: string[] } {
	const baseSkipped = new Set(baseReport.metadata?.skippedChecks ?? []);
	const skippedChecks = [...new Set([...(currentReport.metadata?.skippedChecks ?? []), ...baseSkipped])];
	if (baseSkipped.size === 0) return { effectiveCurrent: currentReport, skippedChecks };
	return {
		effectiveCurrent: {
			...currentReport,
			ruleFindings: currentReport.ruleFindings.filter(f => !f.source || !baseSkipped.has(f.source)),
		},
		skippedChecks,
	};
}

async function evaluateUnitReports(
	unit: TouchedUnit,
	dirs: { baseUnitDir: string; currentUnitDir: string; repoRoot: string; deadlineMs?: number },
	baseReport: QualityReport,
	currentReport: QualityReport,
	referenceConfig: QualityReferenceConfig,
): Promise<AnalyzedUnitOutcome> {
	const { effectiveCurrent, skippedChecks } = reconcileSkippedExternalChecks(baseReport, currentReport);
	const diff = diffReports(baseReport, effectiveCurrent, {
		splitFileCognitive: referenceConfig.splitFileCognitive,
	});
	diff.added_rule_findings = await adjudicateNewFindings(diff.added_rule_findings, {
		config: referenceConfig.adjudicator,
		snapshotDir: dirs.currentUnitDir,
		fallbackDir: resolve(dirs.repoRoot, unit.relDir),
		deadlineMs: dirs.deadlineMs,
		addedSymbols: collectDiffAddedSymbols(baseReport, effectiveCurrent, diff.functions.added),
	});
	const unitFindings = downgradeAdvisory(
		evaluateGateDelta(unit.relDir, diff, {
			advisoryMinScore: referenceConfig.advisoryMinScore,
			advisoryMaxItems: referenceConfig.advisoryMaxItems,
			maxFileCognitive: referenceConfig.maxFileCognitive,
			splitFileCognitive: referenceConfig.splitFileCognitive,
		}),
		unit.adapter.id,
		referenceConfig,
	);
	if (skippedChecks.length > 0) {
		unitFindings.push(deadlineSkipFinding(unit.relDir, skippedChecks.join(", ")));
	}
	const { hasBaseTests, baseTestFiles } = summarizeBaseUnitTests(dirs.baseUnitDir, unit, baseReport);
	return {
		findings: unitFindings,
		reports: [{ pkg: unit.relDir, diff }],
		unitFunctions: effectiveCurrent.functions,
		hasBaseTests,
		baseTestFiles,
	};
}

async function analyzeUnit(
	pi: ExtensionAPI,
	scope: CommitScope,
	unit: TouchedUnit,
	baseRoot: string,
	currentRoot: string,
	referenceConfig: QualityReferenceConfig,
): Promise<AnalyzedUnitOutcome> {
	const parts = unit.relDir.split("/");
	const checkPath = referenceConfig.corpus !== "unit" ? join(currentRoot, ...parts) : resolve(scope.repoRoot, unit.relDir);
	if (!existsSync(checkPath)) return { findings: [], reports: [], hasBaseTests: false, baseTestFiles: [] };
	if (isDeadlineBelow(scope.deadlineMs, 1_500)) {
		return {
			findings: [deadlineSkipFinding(unit.relDir, `${unit.adapter.id} unit analysis`)],
			reports: [],
			hasBaseTests: false,
			baseTestFiles: [],
		};
	}

	const currentUnitDir = join(currentRoot, ...parts);
	const current = await tryAnalyze(
		pi,
		unit,
		buildUnitRequest(currentUnitDir, currentRoot, scope.repoRoot, referenceConfig, scope.deadlineMs),
	);
	if (current.error || !current.report) {
		return {
			findings: [timeoutOrUniversalError(unit.relDir, `${unit.adapter.id} analysis`, current.error ?? "current analyze failed", current.timedOut)],
			reports: [],
			hasBaseTests: false,
			baseTestFiles: [],
		};
	}

	const extSources = new Set(current.report.ruleFindings.map(f => f.source).filter((s): s is string => Boolean(s)));
	const baseUnitDir = join(baseRoot, ...parts);
	const base = await tryAnalyze(
		pi,
		unit,
		buildUnitRequest(baseUnitDir, baseRoot, scope.repoRoot, referenceConfig, scope.deadlineMs, extSources),
	);
	if (base.error || !base.report) {
		return {
			findings: [timeoutOrUniversalError(unit.relDir, `${unit.adapter.id} base analysis`, base.error ?? "base analyze failed", base.timedOut)],
			reports: [],
			hasBaseTests: false,
			baseTestFiles: [],
		};
	}

	return evaluateUnitReports(
		unit,
		{ baseUnitDir, currentUnitDir, repoRoot: scope.repoRoot, deadlineMs: scope.deadlineMs },
		base.report,
		current.report,
		referenceConfig,
	);
}

async function analyzeCommit(
	pi: ExtensionAPI,
	scope: CommitScope,
	units: TouchedUnit[],
	files: string[] = [],
): Promise<{
	findings: GateFinding[];
	reports: Array<{ pkg: string; diff: QualityDelta }>;
	unitFunctions: Map<string, FunctionMetric[]>;
	crossAdvisories: RuleFinding[];
	referenceConfig: QualityReferenceConfig;
	baseTestedPkgs: Set<string>;
	baseTestFiles: Set<string>;
}> {
	const specs = collectSpecs(units, scope.repoRoot, files);

	let baseSnapshot: SnapshotResult;
	let currentSnapshot: SnapshotResult;
	try {
		baseSnapshot = await snapshotUnits(pi, scope.repoRoot, { kind: "rev", rev: scope.baseRev }, specs, scope.deadlineMs);
		currentSnapshot = await snapshotUnits(pi, scope.repoRoot, { kind: scope.source }, specs, scope.deadlineMs);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		const findings = detail === "snapshot timed out (commit gate deadline reached)"
			? [deadlineSkipFinding(".", "commit-snapshot")]
			: units.map(unit => ({
				pkg: unit.relDir,
				severity: "universal" as const,
				message: `snapshot failed (${detail})`,
			}));
		return {
			findings,
			reports: [],
			unitFunctions: new Map(),
			crossAdvisories: [],
			referenceConfig: defaultReferenceConfig(),
			baseTestedPkgs: new Set(),
			baseTestFiles: new Set(),
		};
	}

	const headCfgRaw = await readGitObject(pi, scope.repoRoot, `${scope.baseRev}:.omp-quality.json`);
	let referenceConfig: QualityReferenceConfig;
	try {
		referenceConfig = parseReferenceConfig(headCfgRaw ? (JSON.parse(headCfgRaw) as Record<string, unknown>) : {});
	} catch (err) {
		baseSnapshot.cleanup();
		currentSnapshot.cleanup();
		const detail = err instanceof Error ? err.message : String(err);
		return {
			findings: [{ pkg: ".", severity: "universal", message: `invalid HEAD:.omp-quality.json (${detail})` }],
			reports: [],
			unitFunctions: new Map(),
			crossAdvisories: [],
			referenceConfig: defaultReferenceConfig(),
			baseTestedPkgs: new Set(),
			baseTestFiles: new Set(),
		};
	}
	const acc = {
		findings: [] as GateFinding[],
		reports: [] as Array<{ pkg: string; diff: QualityDelta }>,
		unitFunctions: new Map<string, FunctionMetric[]>(),
		baseTestedPkgs: new Set<string>(),
		baseTestFiles: new Set<string>(),
	};
	const crossAdvisories: RuleFinding[] = [];
	try {
		for (const unit of units) {
			const result = await analyzeUnit(pi, scope, unit, baseSnapshot.root, currentSnapshot.root, referenceConfig);
			recordAnalyzedUnit(unit.relDir, result, acc);
		}
		const crossRoots: CrossPkgRoots = {
			repoRoot: scope.repoRoot,
			baseRoot: baseSnapshot.root,
			currentRoot: currentSnapshot.root,
			baseRev: scope.baseRev,
			deadlineMs: scope.deadlineMs,
		};
		const crossDup = await collectCrossPackageGoDupFindings(pi, crossRoots, units, scope.source === "index", referenceConfig);
		const nonGoCrossDup = await collectNonGoCrossUnitDupFindings(pi, crossRoots, units, referenceConfig);
		acc.findings.push(...crossDup.findings, ...nonGoCrossDup.findings);
		crossAdvisories.push(...crossDup.advisoryRules, ...nonGoCrossDup.advisoryRules);
	} finally {
		baseSnapshot.cleanup();
		currentSnapshot.cleanup();
	}
	return { ...acc, crossAdvisories, referenceConfig };
}

function commonParentDir(dirs: string[]): string {
	const split = dirs.map(d => (d === "." ? [] : d.split("/")));
	const common: string[] = [];
	const minLen = Math.min(...split.map(s => s.length));
	for (let i = 0; i < minLen; i++) {
		const seg = split[0][i];
		if (split.every(s => s[i] === seg)) common.push(seg);
		else break;
	}
	return common.length === 0 ? "." : common.join("/");
}

interface CrossPkgDiffPayload {
	before_rule_findings?: RuleFinding[];
	after_rule_findings?: RuleFinding[];
}

interface CrossPkgRoots {
	repoRoot: string;
	baseRoot: string;
	currentRoot: string;
	baseRev: string;
	deadlineMs?: number;
}

function crossDupConfigArgs(cfg: QualityReferenceConfig): string[] {
	const args = [
		`-dup-interfaces=${cfg.dupInterfaces}`,
		`-dup-configs=${cfg.dupConfigs}`,
		`-min-file-cog=${cfg.minNewFileCognitive}`,
		`-split-file-cog=${cfg.splitFileCognitive}`,
	];
	if (cfg.dupInterfaceExcludeDirs.length > 0) args.push("-dup-iface-exclude", cfg.dupInterfaceExcludeDirs.join(","));
	return args;
}

async function execJsonTool<T>(
	pi: ExtensionAPI,
	cmd: string,
	args: string[],
	cwd: string,
	timeout: number,
): Promise<{ parsed?: T; error?: string; timedOut?: boolean }> {
	const startedAt = Date.now();
	let res: { code: number; stdout: string; stderr?: string };
	try {
		res = await pi.exec(cmd, args, { cwd, timeout });
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);
		return { error, timedOut: isExecTimeout(-1, error, Date.now() - startedAt, timeout) };
	}
	const elapsedMs = Date.now() - startedAt;
	if (res.code !== 0 || !res.stdout.trim()) {
		const detail = (res.stderr || res.stdout || "empty output").trim();
		return { error: `${detail}; exit=${res.code}`, timedOut: isExecTimeout(res.code, detail, elapsedMs, timeout) };
	}
	try {
		return { parsed: JSON.parse(res.stdout) as T };
	} catch {
		return { error: "returned invalid JSON" };
	}
}

function execAstcheckJson<T>(
	pi: ExtensionAPI,
	args: string[],
	cwd: string,
	timeout: number,
): Promise<{ parsed?: T; error?: string; timedOut?: boolean }> {
	return execJsonTool<T>(pi, resolveExecutable("astcheck") ?? "astcheck", args, cwd, timeout);
}

const CROSS_DUP_FULL_TIMEOUT_MS = 8_000;

async function runCrossPackageAstcheck(
	pi: ExtensionAPI,
	roots: CrossPkgRoots,
	lca: string,
	stagedOnly: boolean,
	cfg: QualityReferenceConfig,
): Promise<{ parsed?: CrossPkgDiffPayload; error?: string; timedOut?: boolean }> {
	const args = ["-dir", lca, "-diff", roots.baseRev, ...crossDupConfigArgs(cfg)];
	if (stagedOnly) args.push("-staged");
	const capMs = Math.min(cfg.analysisTimeoutMs, CROSS_DUP_FULL_TIMEOUT_MS);
	return execAstcheckJson<CrossPkgDiffPayload>(pi, args, roots.repoRoot, boundedDeadlineTimeout(roots.deadlineMs, capMs));
}

async function runSnapshotCrossDup(
	pi: ExtensionAPI,
	roots: CrossPkgRoots,
	lca: string,
	cfg: QualityReferenceConfig,
): Promise<{ parsed?: CrossPkgDiffPayload; error?: string; timedOut?: boolean }> {
	const cfgArgs = crossDupConfigArgs(cfg);
	const timeout = boundedDeadlineTimeout(roots.deadlineMs, cfg.analysisTimeoutMs);
	const baseDir = lca === "." ? roots.baseRoot : join(roots.baseRoot, lca);
	const curDir = lca === "." ? roots.currentRoot : join(roots.currentRoot, lca);
	const before = existsSync(baseDir)
		? await execAstcheckJson<{ rule_findings?: RuleFinding[] }>(pi, ["-dir", baseDir, ...cfgArgs], roots.repoRoot, timeout)
		: { parsed: { rule_findings: [] } };
	if (before.error) return { error: before.error, timedOut: before.timedOut };
	const after = existsSync(curDir)
		? await execAstcheckJson<{ rule_findings?: RuleFinding[] }>(pi, ["-dir", curDir, ...cfgArgs], roots.repoRoot, timeout)
		: { parsed: { rule_findings: [] } };
	if (after.error) return { error: after.error, timedOut: after.timedOut };
	return {
		parsed: {
			before_rule_findings: before.parsed?.rule_findings ?? [],
			after_rule_findings: after.parsed?.rule_findings ?? [],
		},
	};
}

function resolveCrossDupLCA(goDirs: string[]): string | null {
	if (goDirs.length === 0) return null;
	if (goDirs.length === 1) return goDirs[0].includes("/") ? dirname(goDirs[0]) : null;
	return commonParentDir(goDirs);
}

async function runScopedCrossDup(
	pi: ExtensionAPI,
	roots: CrossPkgRoots,
	lca: string,
	goDirs: string[],
	stagedOnly: boolean,
	cfg: QualityReferenceConfig,
): Promise<{ result: { parsed?: CrossPkgDiffPayload; error?: string; timedOut?: boolean }; scopeNotes: GateFinding[] }> {
	const prefix = lca === "." ? "" : `${lca}/`;
	if (goDirs.every(d => d === lca || (d.startsWith(prefix) && !d.slice(prefix.length).includes("/")))) {
		const full = await runCrossPackageAstcheck(pi, roots, lca, stagedOnly, cfg);
		if (!full.timedOut) {
			return { result: full, scopeNotes: [] };
		}
	}
	const scopeNotes: GateFinding[] = [{
		pkg: lca,
		severity: "advisory",
		category: "cross-pkg-scope",
		message: `cross-package dup scan under ${lca} scoped to ${goDirs.length} touched package(s)`,
	}];
	return { result: await runSnapshotCrossDup(pi, roots, lca, cfg), scopeNotes };
}

function buildCrossAdvisoryFinding(lca: string, amber: RuleFinding[], cfg: QualityReferenceConfig): GateFinding | null {
	if (amber.length === 0) return null;
	const clustered = clusterAdvisoryDupFindings(amber);
	const { shown, omitted } = rankAndCapAdvisories(clustered, {
		advisoryMinScore: cfg.advisoryMinScore,
		advisoryMaxItems: cfg.advisoryMaxItems,
	});
	if (shown.length === 0) return null;
	const details = shown.map(
		item => `${item.file}:${item.line} [${item.score}%] ${item.rule}: ${item.message}${item.source ? ` [${item.source}]` : ""}`,
	);
	if (omitted > 0) details.push(`(+${omitted} lower-priority advisories omitted)`);
	return {
		pkg: lca,
		severity: "advisory",
		category: "rule-advisory",
		message: `+${clustered.length} cross-package advisory duplicate(s) under ${lca}`,
		details,
	};
}

async function collectCrossPackageGoDupFindings(
	pi: ExtensionAPI,
	roots: CrossPkgRoots,
	units: TouchedUnit[],
	stagedOnly: boolean,
	cfg: QualityReferenceConfig,
): Promise<{ findings: GateFinding[]; advisoryRules: RuleFinding[] }> {
	const goDirs = units.filter(u => u.adapter.id === "go").map(u => u.relDir);
	const lca = resolveCrossDupLCA(goDirs);
	if (!lca) return { findings: [], advisoryRules: [] };
	if (isDeadlineBelow(roots.deadlineMs, 2_000)) {
		return { findings: [deadlineSkipFinding(lca, "cross-pkg-dup")], advisoryRules: [] };
	}
	const { result, scopeNotes } = await runScopedCrossDup(pi, roots, lca, goDirs, stagedOnly, cfg);
	if (result.error || !result.parsed) {
		const msg = `cross-package astcheck failed (${result.error ?? "no output"})`;
		return { findings: [timeoutOrUniversalError(lca, "cross-pkg-dup", msg, result.timedOut)], advisoryRules: [] };
	}
	const onlyDup = (items?: RuleFinding[]) => (items ?? []).filter(f => f.rule === "dup-code");
	const makeEmpty = (ruleFindings: RuleFinding[]) => makeQualityReport({
		productionLines: 0, functions: [], singleUse: [], spacedSubtests: [], suppressions: [], testSkips: [], deadPrivate: [], ruleFindings,
	});
	const rawAdded = diffReports(
		makeEmpty(onlyDup(result.parsed.before_rule_findings)),
		makeEmpty(onlyDup(result.parsed.after_rule_findings)),
	).added_rule_findings;
	const added = await adjudicateNewFindings(rawAdded, {
		config: cfg.adjudicator,
		snapshotDir: lca === "." ? roots.currentRoot : join(roots.currentRoot, lca),
		fallbackDir: lca === "." ? roots.repoRoot : join(roots.repoRoot, lca),
		deadlineMs: roots.deadlineMs,
	});
	const red = added.filter(f => f.severity !== "advisory" && f.severity !== "commit-hint");
	const amber = added.filter(f => f.severity === "advisory");
	const findings: GateFinding[] = [];
	if (red.length > 0) {
		findings.push({
			pkg: lca,
			severity: "universal",
			category: "rule",
			message: `+${red.length} cross-package duplicate(s) under ${lca}`,
			details: red.slice(0, 6).map(f => `${f.file}:${f.line} ${f.message}`),
		});
	}
	const advFinding = buildCrossAdvisoryFinding(lca, amber, cfg);
	if (advFinding) findings.push(advFinding);
	findings.push(...scopeNotes);
	return { findings, advisoryRules: amber };
}

function crossDupCommandForAdapter(adapterId: string): { cmd: string; prefixArgs: string[] } | null {
	if (adapterId === "python") {
		return { cmd: resolveExecutable("pycheck") ?? "pycheck", prefixArgs: [] };
	}
	if (adapterId === "sh") {
		return { cmd: resolveExecutable("shcheck") ?? "shcheck", prefixArgs: [] };
	}
	if (adapterId === "ts") {
		const tscheckDir = findRepoToolSourceDir("tscheck", "tscheck.js");
		const script = tscheckDir ? join(tscheckDir, "tscheck.js") : resolveExecutable("tscheck");
		return script ? { cmd: "node", prefixArgs: [script] } : null;
	}
	return null;
}

function isCrossDirDupFinding(item: RuleFinding): boolean {
	if (item.rule !== "dup-code" || !item.spanA || !item.spanB) return false;
	return dirname(item.spanA.file.replace(/\\/g, "/")) !== dirname(item.spanB.file.replace(/\\/g, "/"));
}

interface NonGoCrossDupResult {
	before?: RuleFinding[];
	after?: RuleFinding[];
	error?: string;
	timedOut?: boolean;
}

async function runAdapterSnapshotCrossDup(
	pi: ExtensionAPI,
	roots: CrossPkgRoots,
	adapterId: string,
	lca: string,
	cfg: QualityReferenceConfig,
): Promise<NonGoCrossDupResult> {
	const spec = crossDupCommandForAdapter(adapterId);
	if (!spec) return { before: [], after: [] };
	const timeout = boundedDeadlineTimeout(roots.deadlineMs, Math.min(cfg.analysisTimeoutMs, CROSS_DUP_FULL_TIMEOUT_MS));
	const baseDir = lca === "." ? roots.baseRoot : join(roots.baseRoot, lca);
	const curDir = lca === "." ? roots.currentRoot : join(roots.currentRoot, lca);
	type RawOut = { ruleFindings?: RuleFinding[]; rule_findings?: RuleFinding[] };
	const runSide = async (dir: string): Promise<{ items?: RuleFinding[]; error?: string; timedOut?: boolean }> => {
		if (!existsSync(dir)) return { items: [] };
		const res = await execJsonTool<RawOut>(
			pi,
			spec.cmd,
			[...spec.prefixArgs, "-dir", dir, `-dup-configs=${cfg.dupConfigs}`],
			roots.repoRoot,
			timeout,
		);
		if (res.error || !res.parsed) return { error: res.error ?? "no output", timedOut: res.timedOut };
		return { items: (res.parsed.ruleFindings ?? res.parsed.rule_findings ?? []).filter(isCrossDirDupFinding) };
	};
	const before = await runSide(baseDir);
	if (before.error || !before.items) return { error: before.error, timedOut: before.timedOut };
	const after = await runSide(curDir);
	if (after.error || !after.items) return { error: after.error, timedOut: after.timedOut };
	return { before: before.items, after: after.items };
}

function emptyDupReport(ruleFindings: RuleFinding[]): QualityReport {
	return makeQualityReport({
		productionLines: 0,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings,
	});
}

async function evaluateOneNonGoCrossDup(
	pi: ExtensionAPI,
	roots: CrossPkgRoots,
	adapterId: string,
	dirs: string[],
	cfg: QualityReferenceConfig,
): Promise<{ findings: GateFinding[]; advisoryRules: RuleFinding[] }> {
	const lca = commonParentDir(dirs);
	const checkName = `${adapterId}-cross-pkg-dup`;
	if (isDeadlineBelow(roots.deadlineMs, 2_000)) {
		return { findings: [deadlineSkipFinding(lca, checkName)], advisoryRules: [] };
	}
	const pair = await runAdapterSnapshotCrossDup(pi, roots, adapterId, lca, cfg);
	if (pair.error || !pair.before || !pair.after) {
		const msg = `cross-package ${adapterId} dup scan failed (${pair.error ?? "no output"})`;
		return { findings: [timeoutOrUniversalError(lca, checkName, msg, pair.timedOut)], advisoryRules: [] };
	}
	const rawAdded = diffReports(emptyDupReport(pair.before), emptyDupReport(pair.after)).added_rule_findings;
	const added = await adjudicateNewFindings(rawAdded, {
		config: cfg.adjudicator,
		snapshotDir: lca === "." ? roots.currentRoot : join(roots.currentRoot, lca),
		fallbackDir: lca === "." ? roots.repoRoot : join(roots.repoRoot, lca),
		deadlineMs: roots.deadlineMs,
	});
	const red = added.filter(f => f.severity !== "advisory" && f.severity !== "commit-hint");
	const amber = added.filter(f => f.severity === "advisory");
	const findings: GateFinding[] = [];
	if (red.length > 0) {
		findings.push({
			pkg: lca,
			severity: "universal",
			category: "rule",
			message: `+${red.length} cross-package duplicate(s) under ${lca}`,
			details: red.slice(0, 6).map(f => `${f.file}:${f.line} ${f.message}`),
		});
	}
	const adv = buildCrossAdvisoryFinding(lca, amber, cfg);
	if (adv) findings.push(adv);
	return { findings, advisoryRules: amber };
}

async function collectNonGoCrossUnitDupFindings(
	pi: ExtensionAPI,
	roots: CrossPkgRoots,
	units: TouchedUnit[],
	cfg: QualityReferenceConfig,
): Promise<{ findings: GateFinding[]; advisoryRules: RuleFinding[] }> {
	const findings: GateFinding[] = [];
	const advisoryRules: RuleFinding[] = [];
	for (const adapterId of ["python", "ts", "sh"]) {
		const dirs = units.filter(u => u.adapter.id === adapterId).map(u => u.relDir);
		if (dirs.length < 2) continue;
		const res = await evaluateOneNonGoCrossDup(pi, roots, adapterId, dirs, cfg);
		findings.push(...res.findings);
		advisoryRules.push(...res.advisoryRules);
	}
	return { findings, advisoryRules };
}

const HIGH_CONFIDENCE_ADVISORY_MIN_SCORE = 80;

function collectCommitHintLines(reports: Array<{ pkg: string; diff: QualityDelta }>): string[] {
	const eager: string[] = [];
	const leaves: string[] = [];
	for (const { diff } of reports) {
		for (const item of diff.added_rule_findings) {
			if (item.severity !== "commit-hint") continue;
			if (item.rule === "eager-error-arg" && eager.length < 2) {
				eager.push(`  - ${item.file}:${item.line} ${item.message}`);
			} else if (item.rule === "single-caller-leaf" && leaves.length < 3) {
				leaves.push(`  - ${item.file}:${item.line} ${item.message}`);
			}
		}
	}
	return [...eager, ...leaves];
}

export function formatCommitHints(reports: Array<{ pkg: string; diff: QualityDelta }>): string {
	const lines = collectCommitHintLines(reports);
	if (lines.length === 0) return "";
	return `\n${GATE_TAG} Hints (capped):\n${lines.join("\n")}`;
}

interface StructuredWaiver {
	rule: string;
	symbol: string;
	reason: string;
}

const NON_WAIVABLE_HEADLESS_RULES = new Set([
	"untested-caller-package",
	"under-tested-refactor",
	"eager-error-arg",
	"zero-diff-coverage-test",
	"untouched-named-hotspot",
]);

const FALLBACK_ADVISORY_RULES = new Set([
	"fallback-error-catch",
	"fallback-dual-field",
	"dead-param-fallback",
]);

function parseStructuredWaivers(
	commitText: string,
	trailer: "Allow-Advisory" | "Allow-Fallback",
): StructuredWaiver[] {
	const re = new RegExp(`(?:^|[\\n;])\\s*${trailer}:\\s*([a-z0-9_-]+):(\\S+)\\s+(\\S[^\\n]*)`, "gi");
	const waivers: StructuredWaiver[] = [];
	for (const match of commitText.matchAll(re)) {
		const rule = (match[1] ?? "").toLowerCase();
		const symbol = (match[2] ?? "").toLowerCase();
		const reason = (match[3] ?? "").trim();
		if (rule && symbol && reason) waivers.push({ rule, symbol, reason });
	}
	return waivers;
}

function isItemWaived(
	key: string,
	advisoryWaivers: readonly StructuredWaiver[],
	fallbackWaivers: readonly StructuredWaiver[],
): boolean {
	const sep = key.indexOf("|");
	const rule = (sep < 0 ? key : key.slice(0, sep)).toLowerCase();
	const symbol = sep < 0 ? "" : key.slice(sep + 1).toLowerCase();
	const waivers = FALLBACK_ADVISORY_RULES.has(rule) ? fallbackWaivers : advisoryWaivers;
	return waivers.some(w => w.rule === rule && w.symbol !== "*" && symbol.includes(w.symbol));
}

export function maybeBlockAdvisoryReview(
	mode: GateMode,
	commitText: string,
	reviewedKeys: Set<string>,
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	crossAdvisories: RuleFinding[],
	reviewCtx?: { hasUI?: boolean },
): string | null {
	if (mode === "advisory") return null;
	const candidates = [
		...extractHighConfidenceAdvisories(reports, HIGH_CONFIDENCE_ADVISORY_MIN_SCORE),
		...extractHighConfidenceAdvisories(crossAdvisories, HIGH_CONFIDENCE_ADVISORY_MIN_SCORE),
	];
	const rawAdvisoryWaivers = parseStructuredWaivers(commitText, "Allow-Advisory");
	const advisoryWaivers = reviewCtx?.hasUI
		? rawAdvisoryWaivers
		: rawAdvisoryWaivers.filter(w => !NON_WAIVABLE_HEADLESS_RULES.has(w.rule));
	const fallbackWaivers = parseStructuredWaivers(commitText, "Allow-Fallback");
	const unwaived = [];
	const seenNow = new Set<string>();
	for (const item of candidates) {
		if (reviewedKeys.has(item.key) || seenNow.has(item.key)) continue;
		seenNow.add(item.key);
		if (isItemWaived(item.key, advisoryWaivers, fallbackWaivers)) {
			reviewedKeys.add(item.key);
			continue;
		}
		unwaived.push(item);
	}
	if (unwaived.length === 0) return null;
	return (
		`${GATE_TAG} Advisory review (${unwaived.length} high-confidence advisory finding(s) >= ${HIGH_CONFIDENCE_ADVISORY_MIN_SCORE}%):\n` +
		`${unwaived.map(item => item.line).join("\n")}\n` +
		`Fix the code/test findings above before committing (re-running git commit on unchanged files without fixing or documenting a rationale will block again). Objective defects cannot be waived in headless mode; heuristic advisories require per-item "Allow-Advisory: <rule>:<symbol> <reason>", and fallback advisories require deleting the unrequested fallback (or per-item "Allow-Fallback: <rule>:<symbol> <reason>" only when the task specification explicitly requested fallback resilience).`
	);
}

function collectTouchedHotspotContext(diff: QualityDelta): { fnKeys: Set<string>; files: Set<string> } {
	const fnKeys = new Set<string>();
	const files = new Set<string>();
	for (const fn of diff.functions.added) {
		fnKeys.add(`${fn.file}|${fn.name}`);
		files.add(basename(fn.file));
	}
	for (const { before, after } of diff.functions.changed) {
		if (!hasFunctionBodyChange(before, after)) continue;
		fnKeys.add(`${after.file}|${after.name}`);
		files.add(basename(after.file));
	}
	return { fnKeys, files };
}

function isNamedUntouchedHotspot(
	fn: FunctionMetric,
	touched: { fnKeys: Set<string>; files: Set<string> },
	namedIdentifiers: ReadonlySet<string>,
): boolean {
	if (fn.cyclomatic < 12 && fn.cognitive < 18) return false;
	if (touched.fnKeys.has(`${fn.file}|${fn.name}`)) return false;
	const dot = fn.name.lastIndexOf(".");
	const shortName = dot >= 0 ? fn.name.slice(dot + 1) : fn.name;
	if (namedIdentifiers.has(fn.name) || namedIdentifiers.has(shortName)) return true;
	const fileBase = basename(fn.file);
	return !touched.files.has(fileBase) && namedIdentifiers.has(fileBase);
}

export function collectUntouchedNamedHotspotFindings(
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	unitFunctions: ReadonlyMap<string, FunctionMetric[]>,
	namedIdentifiers: ReadonlySet<string>,
): GateFinding[] {
	if (namedIdentifiers.size === 0) return [];
	const findings: GateFinding[] = [];
	for (const { pkg, diff } of reports) {
		if (diff.delta.total_cognitive >= 0) continue;
		const funcs = unitFunctions.get(pkg) ?? [];
		const touched = collectTouchedHotspotContext(diff);
		const hits = funcs.filter(fn => isNamedUntouchedHotspot(fn, touched, namedIdentifiers));
		if (hits.length === 0) continue;
		findings.push({
			pkg,
			severity: "universal",
			category: "rule",
			message: `+${hits.length} untouched prompt-named hotspot(s) (untouched-named-hotspot)`,
			details: hits.map(
				fn =>
					`${fn.file}:${fn.line} [90%] untouched-named-hotspot: prompt-named hotspot ${fn.name} (cyc=${fn.cyclomatic}, cog=${fn.cognitive}) was left unedited during this refactor; flatten ${fn.name} to cyc<=10, cog<=15 before committing [quality-gate:untouched-named-hotspot]`,
			),
		});
	}
	return findings;
}

function cog2ProdFiles(pkg: string, diff: QualityDelta): string[] {
	const out = new Set<string>();
	const qualify = (f: string) => (pkg === "." || f.startsWith(`${pkg}/`) ? f : `${pkg}/${f}`);
	for (const fn of diff.functions.added) {
		if (fn.cognitive >= 2) out.add(qualify(fn.file));
	}
	for (const ch of diff.functions.changed) {
		if (ch.after.cognitive >= 2) out.add(qualify(ch.after.file));
	}
	return [...out];
}

function appendUntestedAdvisory(
	pkg: string,
	prodFile: string,
	symbol: string,
	message: string,
	findings: GateFinding[],
	advisoryRules: RuleFinding[],
): void {
	advisoryRules.push({
		rule: "untested-caller-package",
		file: prodFile,
		line: 1,
		message,
		source: "quality-gate:untested-caller-package",
		severity: "advisory",
		symbol,
		value: 1,
	});
	findings.push({
		pkg,
		severity: "advisory",
		category: "rule-advisory",
		message: `[86%] untested-caller-package: ${message}`,
		details: [`${prodFile}:1 ${message}`],
	});
}

function appendUntestedPairedGoFiles(
	pkg: string,
	prodFiles: string[],
	touchedFileSet: Set<string>,
	baseTestFiles: Set<string>,
	findings: GateFinding[],
	advisoryRules: RuleFinding[],
): void {
	for (const prodFile of prodFiles) {
		if (!prodFile.endsWith(".go") || prodFile.endsWith("_test.go")) continue;
		const pairedTest = `${prodFile.slice(0, -3)}_test.go`;
		if (!baseTestFiles.has(pairedTest) || touchedFileSet.has(pairedTest)) continue;
		const message = `${prodFile} modified cognitive>=2 production functions without updating paired test file ${pairedTest}; add focused dash-case boundary/error table cases in ${pairedTest} so modified paths do not rely solely on pre-existing tests`;
		appendUntestedAdvisory(pkg, prodFile, pairedTest, message, findings, advisoryRules);
	}
}

function collectUntestedCallerPackageFindings(
	scope: CommitScope,
	units: TouchedUnit[],
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	baseTestedPkgs: Set<string>,
	baseTestFiles: Set<string>,
): { findings: GateFinding[]; advisoryRules: RuleFinding[] } {
	if (NO_TESTS_TRAILER_RE.test(scope.commitText)) return { findings: [], advisoryRules: [] };
	const unitByPkg = new Map(units.map(u => [u.relDir, u]));
	const touchedFileSet = new Set(files);
	const findings: GateFinding[] = [];
	const advisoryRules: RuleFinding[] = [];
	for (const { pkg, diff } of reports) {
		if (!baseTestedPkgs.has(pkg)) continue;
		const prodFiles = cog2ProdFiles(pkg, diff);
		if (prodFiles.length === 0) continue;
		const unit = unitByPkg.get(pkg);
		const touchedTest = files.some(
			rel => isHandledTestFile(rel) && (unit ? unit.adapter.collectUnits([rel]).includes(pkg) : dirname(rel) === pkg),
		);
		if (!touchedTest) {
			const message = `package ${pkg} modified cognitive>=2 production functions without updating any tests in ${pkg}; add focused dash-case caller-boundary/failure-path table tests in ${pkg} rather than testing only a leaf helper`;
			appendUntestedAdvisory(pkg, prodFiles[0], pkg, message, findings, advisoryRules);
			continue;
		}
		appendUntestedPairedGoFiles(pkg, prodFiles, touchedFileSet, baseTestFiles, findings, advisoryRules);
	}
	return { findings, advisoryRules };
}

async function collectDroppedRationaleFindings(
	pi: ExtensionAPI,
	scope: CommitScope,
	files: string[],
): Promise<{ findings: GateFinding[]; advisoryRules: RuleFinding[] }> {
	if (ALLOW_COMMENT_DROP_RE.test(scope.commitText)) return { findings: [], advisoryRules: [] };
	const candidates = files.filter(rel => isRationaleCodeFile(rel) || isExtensionlessCandidate(rel));
	if (candidates.length === 0) return { findings: [], advisoryRules: [] };
	const currentByFile = new Map<string, string>();
	const allCurrentWordSets: Set<string>[] = [];
	for (const rel of candidates) {
		const curSrc = await readCurrentTestSource(pi, scope, rel);
		if (curSrc === null || !isRationaleCodeFile(rel, curSrc)) continue;
		currentByFile.set(rel, curSrc);
		allCurrentWordSets.push(...extractAllCommentWordSets(rel, curSrc));
	}
	const findings: GateFinding[] = [];
	const advisoryRules: RuleFinding[] = [];
	for (const rel of currentByFile.keys()) {
		const baseSrc = await readGitObject(pi, scope.repoRoot, `${scope.baseRev}:${rel}`);
		if (baseSrc === null) continue;
		const pkg = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ".";
		for (const item of findDroppedRationaleComments(rel, baseSrc, allCurrentWordSets)) {
			const message = `domain/rationale comment from HEAD was removed ("${item.preview}") — preserve non-obvious invariant/why comments or add Allow-Comment-Drop: <reason>`;
			advisoryRules.push({
				rule: "dropped-rationale-comment",
				file: rel,
				line: item.line,
				message,
				source: "quality-gate:dropped-rationale-comment",
				severity: "advisory",
				symbol: `${rel}:${item.line}`,
				value: 1,
			});
			findings.push({
				pkg,
				severity: "advisory",
				category: "rule-advisory",
				message: `[83%] dropped-rationale-comment: ${rel}:${item.line} ${message}`,
				details: [`${rel}:${item.line} ${message}`],
			});
		}
	}
	return { findings, advisoryRules };
}

async function collectNonGoUnderTestedRefactor(
	pi: ExtensionAPI,
	scope: CommitScope,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	analyzed: { nonGoPkgs: Set<string>; baseTestedPkgs: Set<string>; referenceConfig: QualityReferenceConfig },
): Promise<{ findings: GateFinding[]; advisoryRules: RuleFinding[] }> {
	const gateMode = analyzed.referenceConfig.coverageGate;
	if (gateMode === "off" || analyzed.nonGoPkgs.size === 0) return { findings: [], advisoryRules: [] };
	const diffArgs = scope.source === "index" ? ["diff", "--cached", "-U0", scope.baseRev] : ["diff", "-U0", scope.baseRev];
	const diffRes = await pi.exec("git", diffArgs, { cwd: scope.repoRoot }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
	const addedTestLines = countAddedTestLines(
		diffRes.code === 0 ? diffRes.stdout : "",
		scope.repoRoot,
		files.filter(isHandledTestFile),
	);
	const findings: GateFinding[] = [];
	const advisoryRules: RuleFinding[] = [];
	for (const { pkg, diff } of reports) {
		if (!analyzed.nonGoPkgs.has(pkg)) continue;
		const hit = evaluateUnderTestedRefactor(pkg, diff.delta.total_cognitive, addedTestLines, analyzed.baseTestedPkgs.has(pkg), gateMode);
		if (!hit) continue;
		findings.push(hit.finding);
		if (hit.ruleFinding.severity === "advisory") advisoryRules.push(hit.ruleFinding);
	}
	return { findings, advisoryRules };
}

function shouldSkipCoverageForDeadline(
	goPkgs: string[],
	referenceConfig: QualityReferenceConfig,
	deadlineMs?: number,
): boolean {
	return referenceConfig.coverageGate !== "off" && goPkgs.length > 0 && isDeadlineBelow(deadlineMs, 4_000);
}

const COVERAGE_PCT_RE = /(\d+(?:\.\d+)?)%/;

function extractFallbackCoverageTag(coverageFindings: GateFinding[]): string {
	for (const f of coverageFindings) {
		const m = COVERAGE_PCT_RE.exec(f.message);
		if (m?.[1]) return `fallback_cov=${m[1]}`;
	}
	return "fallback_cov=unknown";
}

function promotedFallbackGateFinding(pkg: string, promoted: RuleFinding[]): GateFinding {
	return {
		pkg,
		severity: "universal",
		category: "rule",
		message: `+${promoted.length} unrequested fallback finding(s) (${[...new Set(promoted.map(f => f.rule))].join(", ")})`,
		details: promoted.map(
			item => `${item.file}:${item.line} [${scoreRuleFinding(item)}%] ${item.rule}: ${item.message}${item.source ? ` [${item.source}]` : ""}`,
		),
	};
}

async function adjudicateReportFallbacks(
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	repoRoot: string,
	referenceConfig: QualityReferenceConfig,
	trustedIntentText: string,
	fallbackCoverageTag: string,
): Promise<GateFinding[]> {
	const promotedFindings: GateFinding[] = [];
	for (const { pkg, diff } of reports) {
		const hasAdvisoryFallback = diff.added_rule_findings.some(
			rf => rf.severity === "advisory" && FALLBACK_ADVISORY_RULES.has(rf.rule),
		);
		if (!hasAdvisoryFallback) continue;
		const nextRules = await adjudicateFallbackFindings(diff.added_rule_findings, {
			config: referenceConfig.adjudicator,
			snapshotDir: resolve(repoRoot, pkg),
			fallbackDir: repoRoot,
			trustedIntentText,
			fallbackCoverageTag,
		});
		const promoted = nextRules.filter(
			rf => rf.severity === "error" && FALLBACK_ADVISORY_RULES.has(rf.rule) && rf.message.includes("[fallback-adjudicator:"),
		);
		diff.added_rule_findings = nextRules;
		if (promoted.length > 0) promotedFindings.push(promotedFallbackGateFinding(pkg, promoted));
	}
	return promotedFindings;
}

async function collectCommitGateFindings(
	pi: ExtensionAPI,
	scope: CommitScope,
	listed: { units: TouchedUnit[]; files: string[]; error?: string },
	mode: GateMode,
	intent?: AuthoritativeIntent,
): Promise<{
	findings: GateFinding[];
	reports: Array<{ pkg: string; diff: QualityDelta }>;
	crossAdvisories: RuleFinding[];
} | null> {
	if (listed.error) {
		return { findings: [{ pkg: ".", severity: "universal", message: listed.error }], reports: [], crossAdvisories: [] };
	}
	const configHardcodedPaths = await collectStagedConfigHardcodedPaths(pi, scope, listed.files);
	if (listed.units.length === 0) {
		if (configHardcodedPaths.length === 0) return null;
		return { findings: configHardcodedPaths, reports: [], crossAdvisories: [] };
	}
	const analyzed = await analyzeCommit(pi, scope, listed.units, listed.files);
	const reports = analyzed.reports;
	const missingTests = await checkHardMissingTests(pi, scope, listed.files, reports);
	const repoAdvisories = await collectRepoScopeAdvisories(pi, scope, listed.files, reports);
	const untestedPkg = collectUntestedCallerPackageFindings(scope, listed.units, listed.files, reports, analyzed.baseTestedPkgs, analyzed.baseTestFiles);
	const droppedComments = await collectDroppedRationaleFindings(pi, scope, listed.files);
	const goPkgs = listed.units.filter(u => u.adapter.id === "go").map(u => u.relDir);
	const indexCompile = goPkgs.length > 0 && isDeadlineBelow(scope.deadlineMs, 2_000)
		? [deadlineSkipFinding(goPkgs[0], "index-compile")]
		: await checkIndexGoCompile(pi, scope, goPkgs);
	const untouchedNamedHotspots = intent
		? collectUntouchedNamedHotspotFindings(reports, analyzed.unitFunctions, intent.namedIdentifiers)
		: [];
	const preCoverageFindings = [
		...configHardcodedPaths,
		...analyzed.findings,
		...untouchedNamedHotspots,
		...indexCompile,
		...missingTests,
		...evaluateCombinedRefactorDelta(reports),
		...repoAdvisories,
		...untestedPkg.findings,
		...droppedComments.findings,
	];
	let coverage: { findings: GateFinding[]; advisoryRules: RuleFinding[] } = { findings: [], advisoryRules: [] };
	if (!shouldBlock(mode, preCoverageFindings)) {
		coverage = shouldSkipCoverageForDeadline(goPkgs, analyzed.referenceConfig, scope.deadlineMs)
			? { findings: [deadlineSkipFinding(goPkgs[0], "coverage-gate")], advisoryRules: [] }
			: await collectCoverageGateFindings(pi, scope, goPkgs, listed.files, reports, analyzed.referenceConfig);
		const nonGoPkgs = new Set(listed.units.filter(u => u.adapter.id !== "go").map(u => u.relDir));
		const nonGoRefactor = await collectNonGoUnderTestedRefactor(pi, scope, listed.files, reports, {
			nonGoPkgs,
			baseTestedPkgs: analyzed.baseTestedPkgs,
			referenceConfig: analyzed.referenceConfig,
		});
		coverage.findings.push(...nonGoRefactor.findings);
		coverage.advisoryRules.push(...nonGoRefactor.advisoryRules);
	}
	const fallbackPromoted = await adjudicateReportFallbacks(
		reports,
		scope.repoRoot,
		analyzed.referenceConfig,
		intent?.trustedText ?? "",
		extractFallbackCoverageTag(coverage.findings),
	);
	return {
		findings: [...preCoverageFindings, ...coverage.findings, ...fallbackPromoted],
		reports,
		crossAdvisories: [
			...analyzed.crossAdvisories,
			...untestedPkg.advisoryRules,
			...droppedComments.advisoryRules,
			...coverage.advisoryRules,
		],
	};
}

function partitionFindings(
	mode: GateMode,
	findings: GateFinding[],
): { blocking: GateFinding[]; advisory: GateFinding[] } {
	const blocking: GateFinding[] = [];
	const advisory: GateFinding[] = [];
	for (const f of findings) {
		const isBlocking = mode === "refactor"
			? f.severity !== "advisory"
			: mode === "strict" && f.severity === "universal";
		if (isBlocking) blocking.push(f);
		else advisory.push(f);
	}
	return { blocking, advisory };
}

const HEADLESS_RETRY_FOOTER =
	"Do NOT re-run git commit or commit.draft() on unchanged files — retrying without code edits will fail identically. Fix the blocking findings above and retry git commit (headless mode: do not stop uncommitted, do not present Option A/B/C choices, and do not ask for a waiver; combine small helper pairs into cohesive cyc<=9/cog<=14 helpers or unify duplicates across files until the gate passes, then commit now).";

const HEADLESS_PAUSE_FOOTER =
	"Headless mode: fix the code/test findings above before retrying git commit — re-running git commit on unchanged files without fixing the finding or including the explicit Allow-*/No-Tests trailer named above will block again. Do not stop with an uncommitted worktree.";

function formatGateBlock(
	mode: GateMode,
	ctx: { hasUI: boolean },
	parts: { blockingSummary: string; advisorySummary: string; pauseBlock: string; hints: string },
): string {
	const sections = [`${GATE_TAG} Blocked git commit in "${mode}" mode:`, parts.blockingSummary];
	if (parts.pauseBlock) sections.push(parts.pauseBlock);
	if (parts.advisorySummary) {
		sections.push(
			`Non-blocking advisories (informational only — do NOT block git commit):\n${parts.advisorySummary}`,
		);
	}
	const tail = ctx.hasUI
		? `Fix the findings above or run "/gate advisory" to downgrade to non-blocking warnings.`
		: HEADLESS_RETRY_FOOTER;
	return `${sections.join("\n")}${parts.hints}\n${tail}`;
}

async function resolveAdvancedHeadSha(pi: ExtensionAPI, repoRoot: string, priorRev: string): Promise<string> {
	if (!priorRev || priorRev === "HEAD") return "";
	const headSha = await execGitTrimmed(pi, repoRoot, ["rev-parse", "--verify", "HEAD"]);
	return headSha && headSha !== priorRev ? headSha : "";
}

function filterAllowSlicingLines(raw: string): string {
	return raw
		.split("\n")
		.filter(
			line =>
				ALLOW_SLICING_RE.test(line) ||
				ALLOW_ADVISORY_RE.test(line) ||
				ALLOW_FALLBACK_RE.test(line) ||
				ALLOW_MULTI_COMMIT_RE.test(line),
		)
		.join("\n");
}

async function resolveSessionInheritance(
	pi: ExtensionAPI,
	repoRoot: string,
	baseRev: string,
	toolName: string,
	input: unknown,
): Promise<{ inheritedText: string; testCompareRev: string }> {
	const headSha = await resolveAdvancedHeadSha(pi, repoRoot, baseRev);
	if (!headSha) return { inheritedText: "", testCompareRev: baseRev };
	if (isAmendWithoutMessage(toolName, input)) {
		const headMsg = await execGitTrimmed(pi, repoRoot, ["log", "-1", "--format=%B", headSha]);
		const priorRaw = await execGitTrimmed(pi, repoRoot, ["log", "--format=%B", `${baseRev}..${headSha}~1`]);
		const priorSha = ALLOW_TEST_EDIT_RE.test(priorRaw)
			? await execGitTrimmed(pi, repoRoot, ["rev-parse", "--verify", `${headSha}~1`])
			: "";
		return {
			inheritedText: [headMsg, filterAllowSlicingLines(priorRaw)].filter(Boolean).join("\n"),
			testCompareRev: priorSha || baseRev,
		};
	}
	const tipRef = isAmendReplacingMessage(toolName, input) ? `${headSha}~1` : headSha;
	const raw = await execGitTrimmed(pi, repoRoot, ["log", "--format=%B", `${baseRev}..${tipRef}`]);
	const tipSha = ALLOW_TEST_EDIT_RE.test(raw)
		? await execGitTrimmed(pi, repoRoot, ["rev-parse", "--verify", tipRef])
		: "";
	return {
		inheritedText: filterAllowSlicingLines(raw),
		testCompareRev: tipSha || baseRev,
	};
}

async function resolveCommitContext(
	pi: ExtensionAPI,
	toolName: string,
	input: unknown,
	cwd: string,
	sessionBaseByRepo: Map<string, string>,
): Promise<{
	scope: CommitScope;
	listed: { units: TouchedUnit[]; files: string[]; error?: string };
}> {
	const source = usesStagedIndex(toolName, input) ? "index" : "worktree";
	const target = resolveTargetDetails(toolName, input, cwd);
	const dirErr = unresolvedCommitDirError(target);
	if (dirErr) {
		return {
			scope: { repoRoot: ".", baseRev: "HEAD", testCompareRev: "HEAD", source, commitText: "" },
			listed: { units: [], files: [], error: dirErr },
		};
	}
	const root = await resolveGitRoot(pi, target.targetDir);
	if (!root) {
		const msg = `cannot resolve git repository for commit directory "${target.targetDir}"`;
		return {
			scope: { repoRoot: ".", baseRev: "HEAD", testCompareRev: "HEAD", source, commitText: "" },
			listed: { units: [], files: [], error: msg },
		};
	}
	const repoRoot = canonicalize(root);
	const baseRev = await resolveSessionBaseRev(pi, repoRoot, sessionBaseByRepo);
	const listed = await listTouchedUnits(
		pi,
		repoRoot,
		target.targetDir,
		source,
		extractScopedAddPaths(toolName, input),
		baseRev,
	);
	let commitText = extractCommitText(input, target.targetDir);
	const inherited = await resolveSessionInheritance(pi, repoRoot, baseRev, toolName, input);
	if (inherited.inheritedText) commitText = `${commitText}\n${inherited.inheritedText}`;
	return {
		scope: { repoRoot, baseRev, testCompareRev: inherited.testCompareRev, source, commitText },
		listed,
	};
}

function handleAdjudicatorCommand(
	rawArgs: string,
	ctx: { cwd: string; ui: { notify(msg: string, level?: "info" | "warning" | "error"): void } },
): void {
	const trimmed = rawArgs.trim().toLowerCase();
	const configRoot = resolveAdjudicatorConfigRoot(ctx.cwd);
	const ref = loadReferenceConfig(configRoot);
	if (!trimmed || trimmed === "status") {
		const unavailable = adjudicatorUnavailableReason(ref.adjudicator);
		const ready = unavailable ? `unavailable (${unavailable})` : "ready";
		ctx.ui.notify(`${GATE_TAG} adjudicator mode=${ref.adjudicator.mode}, root=${configRoot}, status=${ready}`, "info");
		return;
	}
	if (trimmed !== "off" && trimmed !== "shadow" && trimmed !== "suppress") {
		ctx.ui.notify(`${GATE_TAG} unknown adjudicator mode "${trimmed}". Use: suppress | shadow | off | status`, "error");
		return;
	}
	const nextMode = trimmed as AdjudicatorMode;
	process.env.OMP_ADJUDICATOR_MODE = nextMode;
	const cfgPath = writeAdjudicatorModeConfig(configRoot, nextMode);
	const unavailable = adjudicatorUnavailableReason({ ...ref.adjudicator, mode: nextMode });
	if (nextMode !== "off" && unavailable) {
		ctx.ui.notify(`${GATE_TAG} saved adjudicator.mode="${nextMode}" in ${cfgPath}, but ${unavailable}`, "warning");
		return;
	}
	ctx.ui.notify(`${GATE_TAG} adjudicator.mode="${nextMode}" active and saved in ${cfgPath}`, "info");
}

const MAX_DIRTY_STOP_CONTINUATIONS = 3;
const MAX_NO_TOOL_DIRTY_STREAK = 2;
const EDIT_OPEN_HEADER = "@" + "@:open ";

const FORBID_COMMIT_PROMPT_RE =
	/\b(?:(?:do\s+not|don't|without|never|no)\s+(?:stage\s+(?:or|and)\s+)?(?:run\s+)?(?:git\s+)?commit(?:ting)?|leave\s+(?:the\s+)?commit\b|(?:parent|caller|main\s+session)\s+(?:will|owns?|handles?)\s+(?:the\s+|all\s+)?(?:git\s+)?commit)/i;
const IMPERATIVE_SUB_COMMIT_RE =
	/(?:^|[.;:\n]|\band|\bthen)\s*(?:please\s+)?(?:verify[^.\n]*?\band\s+)?(?:create\s+(?:a|one)\s+(?:clean\s+)?(?:atomic\s+)?commit|(?:run\s+)?git\s+commit|commit\s+(?:locally|cleanly|atomically|your\s+(?:changes|edits|work|slice)|all\s+changes|one\b))/i;

interface DirtyExitState {
	initialDirtyByRepo: Map<string, Map<string, string>>;
	continuations: number;
	noToolStreak: number;
	commitBlockedOrPaused: boolean;
	lastBlockHard: boolean;
	advisoryPausePending: boolean;
	sessionEdited: boolean;
	cleanCommits: number;
	unattemptedDirtyContinued: boolean;
}

function hashDirtyFileState(repoRoot: string, rel: string): string {
	const abs = join(repoRoot, rel);
	if (!existsSync(abs)) return "__missing__";
	try {
		return createHash("sha256").update(readFileSync(abs)).digest("hex");
	} catch {
		return "__unreadable__";
	}
}

function isUnchangedInitialDirty(
	repoRoot: string,
	rel: string,
	initial: ReadonlyMap<string, string> | undefined,
): boolean {
	if (!initial || !initial.has(rel)) return false;
	return initial.get(rel) === hashDirtyFileState(repoRoot, rel);
}

class PendingCommitCheck {
	repoRoot: string;
	preCommitSha: string;
	source: "index" | "worktree";
	evaluatedCodeFiles: string[];
	goPkgs: string[];
	advisoryBody: string;
	hasSkippedChecks: boolean;

	constructor(
		scope: CommitScope,
		preCommitSha: string,
		evaluatedCodeFiles: string[],
		goPkgs: string[],
		advisoryBody: string,
		hasSkippedChecks = false,
	) {
		this.repoRoot = scope.repoRoot;
		this.preCommitSha = preCommitSha;
		this.source = scope.source;
		this.evaluatedCodeFiles = evaluatedCodeFiles;
		this.goPkgs = goPkgs;
		this.advisoryBody = advisoryBody;
		this.hasSkippedChecks = hasSkippedChecks;
	}

	static async prepare(
		pi: ExtensionAPI,
		scope: CommitScope,
		listed: { units: TouchedUnit[]; files: string[] },
		mode: GateMode,
		findings: GateFinding[],
	): Promise<PendingCommitCheck> {
		const preCommitSha = await execGitTrimmed(pi, scope.repoRoot, ["rev-parse", "--verify", "HEAD"]);
		const advisoryBody = findings.length > 0 ? `${GATE_TAG} Advisory findings (mode=${mode}):\n${formatFindings(findings)}` : "";
		const hasSkippedChecks = findings.some(f => Boolean(f.category?.endsWith("-skipped")));
		return new PendingCommitCheck(
			scope,
			preCommitSha,
			listed.files.filter(f => adapterForPath(f) !== null),
			listed.units.filter(u => u.adapter.id === "go").map(u => u.relDir),
			advisoryBody,
			hasSkippedChecks,
		);
	}

	withAdvisory(tail: string): string {
		return this.advisoryBody ? `${this.advisoryBody}\n${tail}` : tail;
	}

	async listOmittedWorktreeFiles(pi: ExtensionAPI, dirtyState: DirtyExitState): Promise<string[] | null> {
		if (this.source !== "worktree") return [];
		const initial = dirtyState.initialDirtyByRepo.get(this.repoRoot);
		const candidates = this.evaluatedCodeFiles.filter(
			f => !isUnchangedInitialDirty(this.repoRoot, f, initial),
		);
		if (candidates.length === 0) return [];
		const diffRes = await pi
			.exec("git", ["diff", "--name-only", "HEAD", "--", ...candidates], { cwd: this.repoRoot })
			.catch(() => ({ code: 1, stdout: "", stderr: "" }));
		if (diffRes.code !== 0) return null;
		const untrackedRes = await pi
			.exec("git", ["ls-files", "--others", "--exclude-standard", "--", ...candidates], { cwd: this.repoRoot })
			.catch(() => ({ code: 0, stdout: "", stderr: "" }));
		const combined = `${diffRes.stdout}\n${untrackedRes.stdout}`;
		const found = [...new Set(combined.split("\n").map(s => s.trim()).filter(Boolean))];
		return found;
	}

	async formatOmittedOutcome(
		pi: ExtensionAPI,
		afterSha: string,
		omitted: string[],
		dirtyState: DirtyExitState,
		hasUI = true,
	): Promise<string> {
		const headCompile = await checkHeadGoCompile(pi, this.repoRoot, this.goPkgs);
		const preview = omitted.slice(0, 5).join(", ") + (omitted.length > 5 ? ", ..." : "");
		if (headCompile.length > 0) {
			dirtyState.commitBlockedOrPaused = true;
			dirtyState.lastBlockHard = true;
			const warn = `${GATE_TAG} Partial commit detected on HEAD (${afterSha.slice(0, 10)}): uncommitted hunks remain in ${omitted.length} session-edited code file(s) (${preview}); HEAD fails to compile:\n${formatFindings(headCompile)}\nInclude or stage only your omitted hunks and amend HEAD, then re-verify before finishing.`;
			return this.withAdvisory(warn);
		}
		if (!hasUI) {
			dirtyState.commitBlockedOrPaused = true;
			dirtyState.lastBlockHard = false;
			const headlessWarn = `${GATE_TAG} Incomplete commit on HEAD (${afterSha.slice(0, 10)}): ${omitted.length} session-created/edited code file(s) were omitted from the commit (${preview}). Stage them and amend HEAD via bash (git add <touched-files> && git commit --amend --no-edit) so git status --short is clean before finishing.`;
			return this.withAdvisory(headlessWarn);
		}
		dirtyState.commitBlockedOrPaused = false;
		dirtyState.lastBlockHard = false;
		const note = `${GATE_TAG} Note: uncommitted changes remain in ${omitted.length} code file(s) after commit on HEAD (${afterSha.slice(0, 10)}): ${preview} (keep separate if this is an intentional multi-commit split).`;
		return this.withAdvisory(note);
	}

	async evaluate(
		pi: ExtensionAPI,
		dirtyState: DirtyExitState,
		hasUI = true,
		lastCommitByRepo?: Map<string, string>,
	): Promise<string | undefined> {
		const afterSha = await resolveAdvancedHeadSha(pi, this.repoRoot, this.preCommitSha);
		if (!afterSha) return this.advisoryBody || undefined;
		const omitted = await this.listOmittedWorktreeFiles(pi, dirtyState);
		if (omitted === null) {
			return this.withAdvisory(`${GATE_TAG} Post-commit worktree diff check skipped (git diff failed).`);
		}
		if (omitted.length > 0) {
			return this.formatOmittedOutcome(pi, afterSha, omitted, dirtyState, hasUI);
		}
		lastCommitByRepo?.set(this.repoRoot, afterSha);
		dirtyState.commitBlockedOrPaused = false;
		dirtyState.lastBlockHard = false;
		dirtyState.cleanCommits += 1;
		if (this.hasSkippedChecks) {
			return this.withAdvisory(
				`Commit recorded on HEAD (${afterSha.slice(0, 10)}) with skipped check(s) listed above — run fast scoped verification on your touched files before finishing if not already verified.`,
			);
		}
		if (!this.advisoryBody) {
			return !hasUI
				? `${GATE_TAG} Clean commit verified on HEAD (${afterSha.slice(0, 10)}) — working tree is clean and all quality gates passed. Do NOT run redundant full-repo builds or extra polishing edits; if all requested task slices are complete, deliver your concise summary report now.`
				: undefined;
		}
		return this.withAdvisory(
			`Commit verified on HEAD (${afterSha.slice(0, 10)}) — all quality gates passed and non-blocking advisories above are already accepted. Do NOT re-edit files just to chase non-blocking advisories; if all requested task slices are complete, check git status --short once and deliver your report now.`,
		);
	}
}

function parsePorcelainPaths(raw: string): string[] {
	const paths: string[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trimEnd();
		if (trimmed.length < 4) continue;
		const payload = trimmed.slice(3).trim();
		const arrow = payload.lastIndexOf(" -> ");
		const rel = (arrow >= 0 ? payload.slice(arrow + 4) : payload).replace(/^"|"$/g, "");
		if (rel && adapterForPath(rel)) paths.push(rel);
	}
	return paths;
}

async function listDirtyCodePaths(pi: ExtensionAPI, repoRoot: string): Promise<string[] | null> {
	const res = await pi
		.exec("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: repoRoot })
		.catch(() => ({ code: 1, stdout: "", stderr: "" }));
	if (res.code !== 0) return null;
	return parsePorcelainPaths(res.stdout);
}

async function ensureInitialDirtyBaseline(
	pi: ExtensionAPI,
	cwd: string | undefined,
	dirtyState: DirtyExitState,
): Promise<string | null> {
	if (!cwd) return null;
	const root = await resolveGitRoot(pi, cwd);
	if (!root) return null;
	const repoRoot = canonicalize(root);
	if (!dirtyState.initialDirtyByRepo.has(repoRoot)) {
		const initial = (await listDirtyCodePaths(pi, repoRoot)) ?? [];
		const hashes = new Map<string, string>();
		for (const rel of initial) hashes.set(rel, hashDirtyFileState(repoRoot, rel));
		dirtyState.initialDirtyByRepo.set(repoRoot, hashes);
	}
	return repoRoot;
}

function extractRawToolPath(toolName: string, obj: Record<string, unknown>): string {
	if (toolName === "write" && typeof obj.path === "string") return obj.path.trim();
	if (toolName === "edit" && typeof obj.input === "string") {
		const line = obj.input.split("\n").find(row => row.startsWith(EDIT_OPEN_HEADER));
		return line ? line.slice(EDIT_OPEN_HEADER.length).trim() : "";
	}
	return "";
}

async function recordDirtyToolCall(
	pi: ExtensionAPI,
	toolName: string,
	input: unknown,
	ctx: { cwd?: string; hasUI?: boolean },
	dirtyState: DirtyExitState,
): Promise<void> {
	dirtyState.noToolStreak = 0;
	if (toolName !== "edit" && toolName !== "write") return;
	dirtyState.sessionEdited = true;
	dirtyState.advisoryPausePending = false;
	await ensureInitialDirtyBaseline(pi, ctx.cwd, dirtyState);
	const rawPath = input && typeof input === "object" ? extractRawToolPath(toolName, input as Record<string, unknown>) : "";
	const targetDir = rawPath ? dirname(resolve(ctx.cwd ?? ".", rawPath)) : undefined;
	if (targetDir && targetDir !== ctx.cwd) {
		await ensureInitialDirtyBaseline(pi, targetDir, dirtyState);
	}
}

function collectPromptTexts(
	ctx: { agent?: { kind?: string }; sessionManager?: { getBranch?: () => readonly unknown[] } },
): string[] {
	let entries: readonly unknown[] = [];
	try {
		entries = ctx.sessionManager?.getBranch?.() ?? [];
	} catch {
		return [];
	}
	const isSub = ctx.agent?.kind === "sub";
	const out: string[] = [];
	for (const raw of entries) {
		const msg = (raw as { message?: { role?: string; attribution?: string; content?: unknown } } | undefined)?.message;
		if (msg?.role !== "user" || (!isSub && msg.attribution === "agent")) continue;
		const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
		if (text.includes("Auto-continue after stopping a tool-call loop")) continue;
		out.push(text);
	}
	return out;
}

function canContinueUnattemptedDirtyStop(
	ctx: { agent?: { kind?: string }; sessionManager?: { getBranch?: () => readonly unknown[] } },
	dirtyState: DirtyExitState,
): boolean {
	if (!dirtyState.sessionEdited || dirtyState.cleanCommits > 0 || dirtyState.unattemptedDirtyContinued) return false;
	const prompts = collectPromptTexts(ctx);
	if (prompts.some(text => FORBID_COMMIT_PROMPT_RE.test(text))) return false;
	if (ctx.agent?.kind === "sub") return prompts.some(text => IMPERATIVE_SUB_COMMIT_RE.test(text));
	return true;
}

function isDirtyStopEligible(
	mode: GateMode,
	ctx: { cwd?: string; hasUI?: boolean; agent?: { kind?: string }; sessionManager?: { getBranch?: () => readonly unknown[] } },
	dirtyState: DirtyExitState,
): boolean {
	if (ctx.hasUI || mode === "off" || !ctx.cwd) return false;
	if (!dirtyState.commitBlockedOrPaused && !canContinueUnattemptedDirtyStop(ctx, dirtyState)) return false;
	return (
		dirtyState.continuations < MAX_DIRTY_STOP_CONTINUATIONS &&
		dirtyState.noToolStreak < MAX_NO_TOOL_DIRTY_STREAK
	);
}

async function listNewlyDirtyCodePaths(
	pi: ExtensionAPI,
	cwd: string,
	dirtyState: DirtyExitState,
): Promise<string[]> {
	const root = await resolveGitRoot(pi, cwd);
	if (!root) return [];
	const repoRoot = canonicalize(root);
	const initial = dirtyState.initialDirtyByRepo.get(repoRoot);
	if (!initial) return [];
	const current = await listDirtyCodePaths(pi, repoRoot);
	return current ? current.filter(rel => !isUnchangedInitialDirty(repoRoot, rel, initial)) : [];
}

function formatDirtyStopGuidance(dirtyState: DirtyExitState): { summary: string; nextStep: string } {
	if (!dirtyState.commitBlockedOrPaused) {
		dirtyState.unattemptedDirtyContinued = true;
		return {
			summary: "with 0 commits recorded yet",
			nextStep: "If the task requires a commit, run your fast scoped verification and commit your changes cleanly now; if the user explicitly asked not to commit, you may stop.",
		};
	}
	if (dirtyState.lastBlockHard) {
		return {
			summary: "after an incomplete commit attempt",
			nextStep: "Your last commit hit HARD BLOCKERS — do NOT re-run git commit or commit.draft() on unchanged files. Edit the production files now to resolve every blocking finding reported above, run fast scoped tests, and commit before ending this headless session.",
		};
	}
	return {
		summary: "after an incomplete commit attempt",
		nextStep: "Address any valid pause item above or re-run your commit command now (including any required Allow-*/No-Tests trailer), then verify a clean tree before ending this headless session.",
	};
}

async function checkHeadlessDirtyStop(
	pi: ExtensionAPI,
	mode: GateMode,
	ctx: { cwd?: string; hasUI?: boolean; agent?: { kind?: string }; sessionManager?: { getBranch?: () => readonly unknown[] } },
	dirtyState: DirtyExitState,
): Promise<{ continue: true; additionalContext: string } | undefined> {
	if (!isDirtyStopEligible(mode, ctx, dirtyState)) return undefined;
	const newlyDirty = await listNewlyDirtyCodePaths(pi, ctx.cwd!, dirtyState);
	if (newlyDirty.length === 0) return undefined;
	dirtyState.continuations += 1;
	dirtyState.noToolStreak += 1;
	const preview = newlyDirty.slice(0, 5).join(", ") + (newlyDirty.length > 5 ? ", ..." : "");
	const { summary, nextStep } = formatDirtyStopGuidance(dirtyState);
	return {
		continue: true,
		additionalContext: `${GATE_TAG} Uncommitted session edits remain in ${newlyDirty.length} code file(s) (${preview}) ${summary}. ${nextStep}`,
	};
}

async function checkHeadlessFollowupAmend(
	pi: ExtensionAPI,
	event: { toolName: string; input?: unknown },
	ctx: { hasUI?: boolean; agent?: { kind?: string } } | undefined,
	scope: CommitScope,
	lastCommitByRepo: Map<string, string>,
): Promise<string | null> {
	if (ctx?.hasUI || ctx?.agent?.kind === "sub") return null;
	if (isAmendWithoutMessage(event.toolName, event.input) || isAmendReplacingMessage(event.toolName, event.input)) return null;
	if (ALLOW_MULTI_COMMIT_RE.test(scope.commitText)) return null;
	const priorSha = lastCommitByRepo.get(scope.repoRoot);
	if (!priorSha) return null;
	const headSha = await execGitTrimmed(pi, scope.repoRoot, ["rev-parse", "--verify", "HEAD"]);
	if (!headSha || headSha !== priorSha) return null;
	return `${GATE_TAG} Follow-up commit detected after clean session commit on HEAD (${headSha.slice(0, 10)}): fold post-review fixes into your existing commit via bash (git add <touched-files> && git commit --amend --no-edit) so the session produces one atomic commit instead of a 2nd fixup commit (do NOT call eval commit.draft() for follow-up fixes, or add "Allow-Multi-Commit: <reason>" when multiple commits were requested).`;
}

function relaxLateHeadlessHotspots(findings: GateFinding[]): GateFinding[] {
	const out: GateFinding[] = [];
	for (const f of findings) {
		const relax =
			f.severity === "universal" &&
			f.category === "rule" &&
			Boolean(f.details?.length) &&
			f.details!.every(
				d => d.includes("residual-touched-hotspot:") || d.includes("untouched-named-hotspot:"),
			);
		out.push(relax ? { ...f, severity: "advisory", category: "rule-advisory" } : f);
	}
	return out;
}

async function evaluateCommitGateOutcome(
	pi: ExtensionAPI,
	mode: GateMode,
	ctx: { hasUI: boolean },
	scope: CommitScope,
	listed: { units: TouchedUnit[]; files: string[]; error?: string },
	collected: {
		findings: GateFinding[];
		reports: Array<{ pkg: string; diff: QualityDelta }>;
		crossAdvisories: RuleFinding[];
		reviewedAdvisoryKeys: Set<string>;
	},
): Promise<{ blockReason: string | null; hardBlock: boolean }> {
	const { findings, reports, crossAdvisories, reviewedAdvisoryKeys } = collected;
	const hints = formatCommitHints(reports);
	const pauseReason = mode !== "advisory" ? await checkCommitConfirmations(pi, scope, listed, reports) : null;
	if (shouldBlock(mode, findings)) {
		const { blocking, advisory } = partitionFindings(mode, findings);
		return {
			hardBlock: true,
			blockReason: formatGateBlock(mode, ctx, {
				blockingSummary: formatFindings(blocking),
				advisorySummary: advisory.length > 0 ? formatFindings(advisory) : "",
				pauseBlock: pauseReason ?? "",
				hints,
			}),
		};
	}
	const advBlock = maybeBlockAdvisoryReview(mode, scope.commitText, reviewedAdvisoryKeys, reports, crossAdvisories, ctx);
	const combinedPause = [pauseReason, advBlock].filter(Boolean).join("\n\n");
	if (combinedPause) {
		const blockReason = ctx.hasUI ? `${combinedPause}${hints}` : `${combinedPause}${hints}\n${HEADLESS_PAUSE_FOOTER}`;
		return { hardBlock: false, blockReason };
	}
	return { hardBlock: false, blockReason: null };
}

function extractApprovedPlanPath(event: unknown, ctx: unknown): string {
	const modeCtx = ctx as IntentExtractionContext | undefined;
	const statePlan = modeCtx?.sessionModes?.getState?.().plan;
	const evObj = event && typeof event === "object" ? (event as Record<string, unknown>) : null;
	const evPlan = evObj?.plan && typeof evObj.plan === "object"
		? (evObj.plan as { status?: string; planFilePath?: string })
		: undefined;
	const plan = statePlan ?? evPlan;
	return plan?.status === "approved" && typeof plan.planFilePath === "string" ? plan.planFilePath : "";
}

function registerModeChangedPlanBinding(pi: ExtensionAPI, planTracker: ApprovedPlanTracker): void {
	const registrar = pi as unknown as { on(name: string, fn: (event: unknown, ctx: unknown) => void): void };
	registrar.on("mode_changed", (event, ctx) => {
		const planPath = extractApprovedPlanPath(event, ctx);
		if (!planPath || !existsSync(planPath)) return;
		try {
			planTracker.bindApprovedContent(planPath, readFileSync(planPath, "utf8"));
		} catch {
			// Best-effort snapshot of approved plan file.
		}
	});
}

export default function qualityGate(pi: ExtensionAPI): void {
	let mode: GateMode = parseGateMode(process.env.OMP_GATE_MODE || process.env.OMP_GO_GATE_MODE || "") ?? "strict";
	let pendingCommit: PendingCommitCheck | null = null;
	const reviewedAdvisoryKeys = new Set<string>();
	const sessionBaseByRepo = new Map<string, string>();
	const dirtyState: DirtyExitState = {
		initialDirtyByRepo: new Map(),
		continuations: 0,
		noToolStreak: 0,
		commitBlockedOrPaused: false,
		lastBlockHard: false,
		advisoryPausePending: false,
		sessionEdited: false,
		cleanCommits: 0,
		unattemptedDirtyContinued: false,
	};

	pi.registerCommand("gate", {
		description: "Configure pre-commit quality gate: /gate [advisory|strict|refactor|off|status]",
		handler: async (args, ctx) => {
			const trimmed = args.trim().toLowerCase();
			if (!trimmed || trimmed === "status") {
				ctx.ui.notify(`${GATE_TAG} mode=${mode}`, "info");
				return;
			}
			const parsed = parseGateMode(trimmed);
			if (!parsed) {
				ctx.ui.notify(`${GATE_TAG} unknown mode "${trimmed}". Use: advisory | strict | refactor | off`, "error");
				return;
			}
			mode = parsed;
			ctx.ui.notify(`${GATE_TAG} mode set to ${mode}`, "info");
		},
	});

	pi.registerCommand("adjudicator", {
		description: "Configure ONNX dup-code adjudicator in .omp-quality.json: /adjudicator [suppress|shadow|off|status]",
		handler: async (args, ctx) => handleAdjudicatorCommand(args, ctx),
	});

	const lastSessionCommitByRepo = new Map<string, string>();
	const planTracker = new ApprovedPlanTracker();
	let sessionStartedAtMs = Date.now();

	registerModeChangedPlanBinding(pi, planTracker);

	pi.on("session_start", async (_event, ctx) => {
		pendingCommit = null;
		reviewedAdvisoryKeys.clear();
		sessionBaseByRepo.clear();
		lastSessionCommitByRepo.clear();
		planTracker.clear();
		sessionStartedAtMs = Date.now();
		dirtyState.initialDirtyByRepo.clear();
		dirtyState.continuations = 0;
		dirtyState.noToolStreak = 0;
		dirtyState.commitBlockedOrPaused = false;
		dirtyState.lastBlockHard = false;
		dirtyState.advisoryPausePending = false;
		dirtyState.sessionEdited = false;
		dirtyState.cleanCommits = 0;
		dirtyState.unattemptedDirtyContinued = false;
		await ensureInitialDirtyBaseline(pi, ctx?.cwd, dirtyState);
	});

	pi.on("tool_call", async (event, ctx) => {
		if (mode === "off") return;
		await recordDirtyToolCall(pi, event.toolName, event.input, ctx, dirtyState);
		if (!isGitCommitCommand(event.toolName, event.input)) return;
		const startedAtMs = Date.now();
		const { scope, listed } = await resolveCommitContext(pi, event.toolName, event.input, ctx.cwd, sessionBaseByRepo);
		const amendReason = await checkHeadlessFollowupAmend(pi, event, ctx, scope, lastSessionCommitByRepo);
		if (amendReason) {
			dirtyState.commitBlockedOrPaused = true;
			dirtyState.lastBlockHard = false;
			return { block: true, reason: amendReason };
		}
		scope.startedAtMs = startedAtMs;
		scope.deadlineMs = resolveCommitGateDeadlineMs(startedAtMs);
		const intentCtx = ctx as unknown as IntentExtractionContext | undefined;
		const intent = extractAuthoritativeIntent({
			sessionManager: intentCtx?.sessionManager,
			sessionModes: intentCtx?.sessionModes,
			planTracker,
			readPlanFile: path => (existsSync(path) ? readFileSync(path, "utf8") : null),
		});
		const collected = await collectCommitGateFindings(pi, scope, listed, mode, intent);
		if (!collected) return;
		const lateHotspotMs = resolveHeadlessLateHotspotMs();
		const effectiveFindings =
			!ctx?.hasUI && startedAtMs - sessionStartedAtMs >= lateHotspotMs
				? relaxLateHeadlessHotspots(collected.findings)
				: collected.findings;
		const outcome = await evaluateCommitGateOutcome(pi, mode, ctx, scope, listed, {
			...collected,
			findings: effectiveFindings,
			reviewedAdvisoryKeys,
		});
		if (outcome.blockReason) {
			dirtyState.commitBlockedOrPaused = true;
			dirtyState.lastBlockHard = outcome.hardBlock;
			return { block: true, reason: outcome.blockReason };
		}
		dirtyState.advisoryPausePending = false;
		pendingCommit = await PendingCommitCheck.prepare(pi, scope, listed, mode, effectiveFindings);
	});

	pi.on("tool_result", async (event, ctx) => {
		if (!pendingCommit || !isGitCommitCommand(event.toolName, event.input)) return;
		const pending = pendingCommit;
		pendingCommit = null;
		if (event.isError) return;
		const note = await pending.evaluate(pi, dirtyState, Boolean(ctx?.hasUI), lastSessionCommitByRepo);
		return note ? { additionalContext: note } : undefined;
	});

	pi.on("session_stop", async (_event, ctx) => {
		return checkHeadlessDirtyStop(pi, mode, ctx, dirtyState);
	});
}
