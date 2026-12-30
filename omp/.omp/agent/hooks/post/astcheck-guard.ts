import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { adapterForPath, adapterReferenceSpecs, type AnalyzeRequest, type LanguageAdapter } from "../lib/adapters.ts";
import {
	guardAdvisories,
	guardViolations,
	type QualityReport,
	type QualitySummary,
} from "../lib/quality.ts";
import { canonicalize, resolveGitRoot, snapshotUnits, type UnitSnapshotSpec } from "../lib/snapshot.ts";
import { loadReferenceConfig, type QualityReferenceConfig } from "../lib/reference.ts";
import { diffTestCases, extractTestCases, formatTestCaseDiff } from "../lib/test-cases.ts";

// Split so edit-tool header sanitization cannot insert U+200B into the literal prefix.
const EDIT_OPEN_PREFIX = "@" + "@:open ";

interface BaselineResult {
	base: QualityReport | null;
	baseLines?: number;
	baseSrc?: string;
	error?: string;
}

const headFileCache = new Map<string, BaselineResult>();

async function resolveHeadSha(pi: ExtensionAPI, repoRoot: string): Promise<string | null> {
	const res = await pi
		.exec("git", ["rev-parse", "HEAD"], { cwd: repoRoot })
		.catch(() => ({ code: 1, stdout: "", stderr: "" }));
	if (res.code !== 0) return null;
	return res.stdout.trim() || null;
}

function countLines(src: string): number {
	if (src.length === 0) return 0;
	const parts = src.split("\n");
	return src.endsWith("\n") ? parts.length - 1 : parts.length;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function editInputPaths(input: string): string[] {
	const paths: string[] = [];
	for (const line of input.split("\n")) {
		if (line.startsWith(EDIT_OPEN_PREFIX)) {
			paths.push(line.slice(EDIT_OPEN_PREFIX.length).trim());
		}
	}
	return paths;
}

function collectEditedPaths(toolName: string, input: Record<string, unknown>): string[] {
	if (toolName === "write") {
		return typeof input.path === "string" ? [input.path] : [];
	}
	if (toolName !== "edit") return [];
	if (Array.isArray(input.paths)) {
		return input.paths.filter((p): p is string => typeof p === "string");
	}
	if (typeof input.path === "string") return [input.path];
	if (typeof input.input === "string") return editInputPaths(input.input);
	return [];
}

function snapshotSpecsFor(adapter: LanguageAdapter, repoRoot: string, unitRel: string): UnitSnapshotSpec[] {
	const specByKey = new Map<string, UnitSnapshotSpec>();
	for (const spec of adapterReferenceSpecs(adapter, repoRoot, unitRel)) {
		specByKey.set(`${spec.relDir}|${spec.shallow ? "shallow" : "full"}|${spec.extensions.join(",")}`, spec);
	}
	return [...specByKey.values()];
}

async function headTracks(pi: ExtensionAPI, repoRoot: string, repoRel: string): Promise<{ found: boolean; error?: string }> {
	const tracked = await pi
		.exec("git", ["ls-files", "-z", "--full-name", "--", repoRel], { cwd: repoRoot })
		.catch(err => ({ code: 1, stdout: "", stderr: errorMessage(err) }));
	if (tracked.code !== 0) {
		return { found: false, error: `git ls-files exited ${tracked.code}` };
	}
	return { found: tracked.stdout.split("\0")[0] !== "" };
}

async function analyzeHeadBase(
	pi: ExtensionAPI,
	adapter: LanguageAdapter,
	req: AnalyzeRequest,
	targetBase: string,
): Promise<BaselineResult> {
	const baseFile = join(req.unitDir, targetBase);
	if (!existsSync(baseFile)) return { base: null };
	const baseSrc = readFileSync(baseFile, "utf8");
	const baseLines = countLines(baseSrc);
	try {
		const base = await adapter.analyze(pi, req);
		return { base, baseLines, baseSrc };
	} catch (err) {
		return { base: null, error: errorMessage(err) };
	}
}

async function computeHeadBaseline(
	pi: ExtensionAPI,
	adapter: LanguageAdapter,
	repoRoot: string,
	repoRel: string,
	pkgDir: string,
	targetBase: string,
): Promise<BaselineResult> {
	const tracked = await headTracks(pi, repoRoot, repoRel);
	if (tracked.error) {
		return { base: null, error: tracked.error };
	}
	if (!tracked.found) {
		return { base: null };
	}

	const unitRel = repoRel.includes("/") ? repoRel.slice(0, repoRel.lastIndexOf("/")) : ".";
	const referenceConfig = loadReferenceConfig(repoRoot);
	let snapshot: { root: string; cleanup: () => void };
	try {
		snapshot = await snapshotUnits(pi, repoRoot, { kind: "rev", rev: "HEAD" }, snapshotSpecsFor(adapter, repoRoot, unitRel));
	} catch (err) {
		return { base: null, error: errorMessage(err) };
	}
	try {
		const isUnit = referenceConfig.corpus === "unit";
		const req: AnalyzeRequest = {
			unitDir: join(snapshot.root, ...unitRel.split("/")),
			cwd: pkgDir,
			fileFilter: targetBase,
			repoRoot: isUnit ? repoRoot : snapshot.root,
			referenceRoot: isUnit ? undefined : snapshot.root,
			referenceCorpus: referenceConfig.corpus,
		};
		return await analyzeHeadBase(pi, adapter, req, targetBase);
	} finally {
		snapshot.cleanup();
	}
}

async function loadHeadBaseline(
	pi: ExtensionAPI,
	adapter: LanguageAdapter,
	repoRoot: string,
	repoRel: string,
	pkgDir: string,
	targetBase: string,
): Promise<BaselineResult> {
	const headSha = await resolveHeadSha(pi, repoRoot);
	const cacheKey = headSha ? `${repoRoot}|${headSha}|${repoRel}` : null;
	if (cacheKey && headFileCache.has(cacheKey)) {
		return headFileCache.get(cacheKey)!;
	}
	const res = await computeHeadBaseline(pi, adapter, repoRoot, repoRel, pkgDir, targetBase);
	if (cacheKey && !res.error) headFileCache.set(cacheKey, res);
	return res;
}


async function gitRootOf(pi: ExtensionAPI, pkgDir: string): Promise<string | null> {
	const gitRoot = await resolveGitRoot(pi, pkgDir);
	return gitRoot ? canonicalize(gitRoot) : null;
}

async function analyzeCurrent(
	pi: ExtensionAPI,
	adapter: LanguageAdapter,
	pkgDir: string,
	targetBase: string,
	repoRoot: string | null,
	referenceConfig: QualityReferenceConfig | undefined,
): Promise<QualityReport> {
	const fullCorpus = referenceConfig?.corpus !== undefined && referenceConfig.corpus !== "unit";
	return adapter.analyze(pi, {
		unitDir: pkgDir,
		cwd: pkgDir,
		fileFilter: targetBase,
		repoRoot: repoRoot ?? undefined,
		referenceRoot: fullCorpus ? repoRoot ?? undefined : undefined,
		referenceCorpus: referenceConfig?.corpus,
	});
}

async function baselineFor(
	pi: ExtensionAPI,
	adapter: LanguageAdapter,
	repoRoot: string | null,
	realAbs: string,
	pkgDir: string,
	targetBase: string,
): Promise<BaselineResult> {
	if (!repoRoot) return { base: null };
	const repoRel = relative(repoRoot, realAbs).replace(/\\/g, "/");
	if (repoRel.startsWith("..")) return { base: null };
	return loadHeadBaseline(pi, adapter, repoRoot, repoRel, pkgDir, targetBase);
}

function prodLineInfo(baseline: BaselineResult, src: string): string {
	const fileLines = countLines(src);
	if (baseline.baseLines !== undefined) {
		return `file_lines=${fileLines} (HEAD=${baseline.baseLines})`;
	}
	return `file_lines=${fileLines}`;
}

function violationNote(
	rel: string,
	summary: QualitySummary,
	violations: string[],
	lineInfo: string,
): string {
	const prefix = lineInfo ? `${lineInfo} ` : "";
	return `FIX ${rel} (${prefix}max_cyc=${summary.maxCyclomatic} max_cog=${summary.maxCognitive} pass_through=${summary.passThroughCount} single_use=${summary.singleUseCount}): ${violations.slice(0, 6).join("; ")}`;
}

async function loadEditReports(
	pi: ExtensionAPI,
	adapter: LanguageAdapter,
	realAbs: string,
	rel: string,
): Promise<{ current: QualityReport; baseline: BaselineResult; referenceConfig?: QualityReferenceConfig } | { error: string }> {
	const pkgDir = dirname(realAbs);
	const targetBase = basename(realAbs);
	const repoRoot = await gitRootOf(pi, pkgDir);
	const referenceConfig = repoRoot ? loadReferenceConfig(repoRoot) : undefined;
	let current: QualityReport;
	try {
		current = await analyzeCurrent(pi, adapter, pkgDir, targetBase, repoRoot, referenceConfig);
	} catch (err) {
		return { error: `ERROR ${rel}: ${errorMessage(err)}` };
	}
	const baseline = await baselineFor(pi, adapter, repoRoot, realAbs, pkgDir, targetBase);
	if (baseline.error) {
		return { error: `ERROR ${rel}: HEAD baseline failed (${baseline.error}); skipping diff check` };
	}
	return { current, baseline, referenceConfig };
}

async function processEditedPath(pi: ExtensionAPI, cwd: string, rel: string): Promise<string | null> {
	const absPath = resolve(cwd, rel);
	if (!existsSync(absPath)) return null;

	const realAbs = realpathSync(absPath);
	const adapter = adapterForPath(realAbs);
	if (!adapter) return null;

	const loaded = await loadEditReports(pi, adapter, realAbs, rel);
	if ("error" in loaded) return loaded.error;

	const { current, baseline, referenceConfig } = loaded;
	const isTestFile = adapter.isTestFile(basename(realAbs));
	const src = readFileSync(realAbs, "utf8");
	const parts: string[] = [];
	const violations = guardViolations(baseline.base, current, isTestFile);
	if (violations.length > 0) {
		const lineInfo = isTestFile ? "" : prodLineInfo(baseline, src);
		parts.push(violationNote(rel, current.summary, violations, lineInfo));
	}
	const advisories = guardAdvisories(baseline.base, current, referenceConfig);
	if (advisories.length > 0) {
		parts.push(`NOTE ${rel} (near-limit advisory): ${advisories.join("; ")}`);
	}
	const extra = isTestFile
		? testCaseNote(rel, baseline.baseSrc, src)
		: cyclomaticSlicingNote(rel, baseline.base, current);
	if (extra) parts.push(extra);
	return parts.length > 0 ? parts.join("\n- ") : null;
}

function cyclomaticSlicingNote(rel: string, base: QualityReport | null, current: QualityReport): string | null {
	if (!base) return null;
	const cycDelta = current.summary.totalCyclomatic - base.summary.totalCyclomatic;
	const cogDelta = current.summary.totalCognitive - base.summary.totalCognitive;
	if (cycDelta <= 8 || cogDelta >= 0) return null;
	return `NOTE ${rel}: total_cyclomatic grew +${cycDelta} vs HEAD (${current.summary.funcCount} funcs vs ${base.summary.funcCount}) while total_cognitive dropped ${cogDelta} — prefer unifying duplicate branches over slicing into single-caller micro-helpers`;
}

function testCaseNote(rel: string, baseSrc: string | undefined, src: string): string | null {
	if (baseSrc === undefined) return null;
	const tcSummary = formatTestCaseDiff(diffTestCases(extractTestCases(rel, baseSrc), extractTestCases(rel, src)));
	if (!tcSummary) return null;
	return `NOTE ${rel}: test cases changed vs HEAD (${tcSummary}) — double-check that every removed or edited test case is intentional and behavior is still covered`;
}

export default function astcheckGuard(pi: ExtensionAPI): void {
	pi.on("tool_result", async (event, ctx) => {
		if (event.isError) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;

		const paths = [...new Set(collectEditedPaths(event.toolName, event.input as Record<string, unknown>))].filter(p => adapterForPath(p) !== null);
		if (paths.length === 0) return;

		const notes: string[] = [];
		for (const rel of paths) {
			const note = await processEditedPath(pi, ctx.cwd, rel);
			if (note) notes.push(note);
		}

		if (notes.length === 0) return;
		return {
			additionalContext: "[astcheck-guard]\n" + notes.map(n => `- ${n}`).join("\n"),
		};
	});
}
