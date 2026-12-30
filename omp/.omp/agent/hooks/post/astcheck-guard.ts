import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { adapterForPath, type LanguageAdapter } from "../lib/adapters.ts";
import { 	guardAdvisories,
	guardViolations,
	type QualityReport, type ReferenceCorpus } from "../lib/quality.ts";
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
	snapshotRoot: string,
	unitRel: string,
	targetBase: string,
	pkgDir: string,
	fullCorpus: boolean,
	repoRoot: string,
	referenceCorpus: ReferenceCorpus,
): Promise<BaselineResult> {
	const baseUnitDir = join(snapshotRoot, ...unitRel.split("/"));
	const baseFile = join(baseUnitDir, targetBase);
	if (!existsSync(baseFile)) return { base: null };
	const baseSrc = readFileSync(baseFile, "utf8");
	const baseLines = countLines(baseSrc);
	try {
		const base = await adapter.analyze(pi, {
			unitDir: baseUnitDir,
			cwd: pkgDir,
			fileFilter: targetBase,
			repoRoot: fullCorpus ? snapshotRoot : repoRoot,
			referenceRoot: fullCorpus ? snapshotRoot : undefined,
			referenceCorpus,
		});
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
	const fullCorpus = referenceConfig.corpus !== "unit";
	let snapshot: { root: string; cleanup: () => void };
	try {
		snapshot = await snapshotUnits(pi, repoRoot, { kind: "rev", rev: "HEAD" }, snapshotSpecsFor(adapter, repoRoot, unitRel));
	} catch (err) {
		return { base: null, error: errorMessage(err) };
	}
	try {
		return await analyzeHeadBase(pi, adapter, snapshot.root, unitRel, targetBase, pkgDir, fullCorpus, repoRoot, referenceConfig.corpus);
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

function adapterReferenceSpecs(adapter: LanguageAdapter, repoRoot: string, unitRel: string): UnitSnapshotSpec[] {
	const fallback = { relDir: unitRel, ...adapter.snapshotSpec() };
	return (adapter.referenceSpecs?.(repoRoot, unitRel) ?? [fallback]).map(spec => ({ ...spec }));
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

function violationNote(
	rel: string,
	baseline: BaselineResult,
	current: QualityReport,
	isTestFile: boolean,
	src: string,
	violations: string[],
): string {
	const fileLines = countLines(src);
	const lineInfo = !isTestFile
		? baseline.baseLines !== undefined
			? `file_lines=${fileLines} (HEAD=${baseline.baseLines})`
			: `file_lines=${fileLines}`
		: "";
	const summary = current.summary;
	return `FIX ${rel} (${lineInfo ? lineInfo + " " : ""}max_cyc=${summary.maxCyclomatic} max_cog=${summary.maxCognitive} pass_through=${summary.passThroughCount} single_use=${summary.singleUseCount}): ${violations.slice(0, 6).join("; ")}`;
}

async function processEditedPath(pi: ExtensionAPI, cwd: string, rel: string): Promise<string | null> {
	const absPath = resolve(cwd, rel);
	if (!existsSync(absPath)) return null;

	const realAbs = realpathSync(absPath);
	const adapter = adapterForPath(realAbs);
	if (!adapter) return null;

	const pkgDir = dirname(realAbs);
	const targetBase = basename(realAbs);
	const isTestFile = adapter.isTestFile(targetBase);

	const repoRoot = await gitRootOf(pi, pkgDir);
	const referenceConfig = repoRoot ? loadReferenceConfig(repoRoot) : undefined;
	let current: QualityReport;
	try {
		current = await analyzeCurrent(pi, adapter, pkgDir, targetBase, repoRoot, referenceConfig);
	} catch (err) {
		return `ERROR ${rel}: ${errorMessage(err)}`;
	}

	const baseline = await baselineFor(pi, adapter, repoRoot, realAbs, pkgDir, targetBase);
	if (baseline.error) {
		return `ERROR ${rel}: HEAD baseline failed (${baseline.error}); skipping diff check`;
	}

	const src = readFileSync(realAbs, "utf8");
	const violations = guardViolations(baseline.base, current, isTestFile);
	const parts: string[] = [];
	if (violations.length > 0) {
		parts.push(violationNote(rel, baseline, current, isTestFile, src, violations));
	}
	const advisories = guardAdvisories(baseline.base, current, isTestFile);
	if (advisories.length > 0) {
		parts.push(`NOTE ${rel} (near-limit advisory): ${advisories.slice(0, 4).join("; ")}`);
	}
	const tcNote = isTestFile ? testCaseNote(rel, baseline.baseSrc, src) : null;
	if (tcNote) parts.push(tcNote);
	const cycNote = !isTestFile ? cyclomaticSlicingNote(rel, baseline.base, current) : null;
	if (cycNote) parts.push(cycNote);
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
