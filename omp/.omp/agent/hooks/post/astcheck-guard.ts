import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { adjudicateGuardReport } from "../lib/adjudicator.ts";
import { adapterForPath, adapterReferenceSpecs, type AnalyzeRequest, type LanguageAdapter } from "../lib/adapters.ts";
import {
	guardAdvisories,
	guardViolations,
	isComplexityHotspot,
	makeQualityReport,
	maxRefactorCyclomaticDelta,
	midEditDeferredBagNames,
	midEditDeferredRuleNames,
	softRefactorCyclomaticDelta,
	type QualityReport,
	type QualitySummary,
	type TopologyOptions,
} from "../lib/quality.ts";
import { canonicalize, resolveGitRoot, snapshotUnits, type UnitSnapshotSpec } from "../lib/snapshot.ts";
import { loadReferenceConfig, type QualityReferenceConfig } from "../lib/reference.ts";
import { extractAllCommentWordSets, findDroppedRationaleComments } from "../lib/rationale-comments.ts";
import { diffTestCases, extractTestCases, formatTestCaseDiff } from "../lib/test-cases.ts";

// Split so edit-tool header sanitization cannot insert U+200B into the literal prefix.
const EDIT_OPEN_PREFIX = "@" + "@:open ";

interface FileComplexityTotals {
	cyc: number;
	cog: number;
	funcs: number;
	hotspots: number;
}

interface SlicingDelta {
	cycDelta: number;
	cogDelta: number;
	funcDelta: number;
	hotspotDelta: number;
}

const MAX_FIX_STOP_CONTINUATIONS = 2;

class GuardSession {
	readonly sessionBaseByRepo = new Map<string, string>();
	readonly emittedNotes = new Set<string>();
	readonly emittedAdvisories = new Set<string>();
	readonly unitLiveFiles = new Map<string, Map<string, FileComplexityTotals>>();
	readonly activeFixFiles = new Set<string>();
	stopContinuations = 0;

	reset(): void {
		this.sessionBaseByRepo.clear();
		this.emittedNotes.clear();
		this.emittedAdvisories.clear();
		this.unitLiveFiles.clear();
		this.activeFixFiles.clear();
		this.stopContinuations = 0;
	}

	recordFixState(rel: string, hasFix: boolean): void {
		if (hasFix) this.activeFixFiles.add(rel);
		else this.activeFixFiles.delete(rel);
	}

	checkHeadlessStop(ctx: { hasUI?: boolean; agent?: { kind?: string } }): { continue: true; additionalContext: string } | undefined {
		if (ctx.hasUI) return undefined;
		if (this.activeFixFiles.size === 0 || this.stopContinuations >= MAX_FIX_STOP_CONTINUATIONS) return undefined;
		this.stopContinuations += 1;
		const preview = [...this.activeFixFiles].slice(0, 4).join(", ");
		const finishStep = ctx.agent?.kind === "sub" ? "run fast scoped checks before returning" : "run fast scoped tests, and commit";
		return {
			continue: true,
			additionalContext: `[astcheck-guard] Unresolved - FIX structural/complexity violations remain (${preview}) on uncommitted edits. Do NOT stop with unresolved violations: consolidate small step-helper pairs into cohesive cyc<=9/cog<=14 helpers and merge parallel per-file structs into ONE shared struct until - FIX clears, then ${finishStep}.`,
		};
	}

	private recordFreshAdvisory(rel: string, line: string): boolean {
		const stripped = line
			.replace(/^[^:\s]+:\d+\s+\[\d+%\]\s+/, "")
			.replace(/\([^()]*\b(?:cyc|cog|single-file)\b[^()]*\)/g, "()")
			.replace(/:\d+\b/g, "")
			.replace(/\+\d+/g, "+N")
			.replace(/\s+/g, " ")
			.trim();
		const key = `${rel}|${stripped}`;
		if (this.emittedAdvisories.has(key)) return false;
		this.emittedAdvisories.add(key);
		return true;
	}

	unseenAdvisoryNote(rel: string, advisories: string[]): string | null {
		const fresh: string[] = [];
		for (const line of advisories) {
			if (line.startsWith("(+")) {
				if (fresh.length > 0) fresh.push(line);
				continue;
			}
			if (this.recordFreshAdvisory(rel, line)) fresh.push(line);
		}
		return fresh.length > 0 ? `NOTE ${rel} (near-limit advisory): ${fresh.join("; ")}` : null;
	}

	formatTestEdit(
		rel: string,
		src: string,
		baseline: BaselineResult,
		current: QualityReport,
		referenceConfig: QualityReferenceConfig | undefined,
	): string | null {
		const parts: string[] = [];
		const violations = collectGuardViolations(baseline.base, current, true, null);
		this.recordFixState(rel, violations.length > 0);
		if (violations.length > 0) parts.push(violationNote(rel, current.summary, violations, ""));
		const advisoryNote = this.unseenAdvisoryNote(rel, guardAdvisories(baseline.base, current, referenceConfig));
		recordUnseenNotes(parts, [advisoryNote, testCaseNote(rel, baseline.baseSrc, src)], this.emittedNotes);
		return parts.length > 0 ? parts.join("\n- ") : null;
	}

	formatProdEdit(
		rel: string,
		src: string,
		targetBase: string,
		baseline: BaselineResult,
		current: QualityReport,
		referenceConfig: QualityReferenceConfig | undefined,
	): string | null {
		const parts: string[] = [];
		const slicingDelta = computeSlicingDelta(baseline, current, targetBase, this.unitLiveFiles);
		const topology = buildTopologyOptions(baseline, slicingDelta);
		const violations = collectGuardViolations(baseline.base, current, false, slicingDelta, topology);
		this.recordFixState(rel, violations.length > 0);
		if (violations.length > 0) {
			parts.push(violationNote(rel, current.summary, violations, prodLineInfo(baseline, src)));
		}
		const advisoryNote = this.unseenAdvisoryNote(
			rel,
			guardAdvisories(baseline.base, current, { ...referenceConfig, topology }),
		);
		const extraNotes = prodEditNotes(rel, baseline, current, slicingDelta, src);
		recordUnseenNotes(parts, [advisoryNote, ...extraNotes], this.emittedNotes);
		return parts.length > 0 ? parts.join("\n- ") : null;
	}
}

interface BaselineResult {
	base: QualityReport | null;
	unitCacheKey?: string;
	unitReport?: QualityReport | null;
	baseLines?: number;
	baseSrc?: string;
	error?: string;
}

interface UnitBaseline {
	report: QualityReport | null;
	files: Map<string, string>;
	error?: string;
}

const unitBaseCache = new Map<string, UnitBaseline>();

async function resolveHeadSha(pi: ExtensionAPI, repoRoot: string): Promise<string | null> {
	const res = await pi
		.exec("git", ["rev-parse", "HEAD"], { cwd: repoRoot })
		.catch(() => ({ code: 1, stdout: "", stderr: "" }));
	if (res.code !== 0) return null;
	return res.stdout.trim() || null;
}

async function resolveSessionBaseSha(
	pi: ExtensionAPI,
	repoRoot: string,
	sessionBaseByRepo: Map<string, string>,
): Promise<string | null> {
	const existing = sessionBaseByRepo.get(repoRoot);
	if (existing) return existing;
	const sha = await resolveHeadSha(pi, repoRoot);
	if (sha) sessionBaseByRepo.set(repoRoot, sha);
	return sha;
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

function snapshotSpecsFor(
	adapter: LanguageAdapter,
	repoRoot: string,
	unitRel: string,
	targetBase?: string,
): UnitSnapshotSpec[] {
	const specByKey = new Map<string, UnitSnapshotSpec>();
	const extraBase = targetBase && !targetBase.includes(".") ? targetBase : null;
	for (const spec of adapterReferenceSpecs(adapter, repoRoot, unitRel)) {
		const includeBasenames =
			extraBase && spec.relDir === unitRel
				? [...new Set([...(spec.includeBasenames ?? []), extraBase])]
				: spec.includeBasenames;
		const next = includeBasenames ? { ...spec, includeBasenames } : spec;
		specByKey.set(`${next.relDir}|${next.shallow ? "shallow" : "full"}|${next.extensions.join(",")}`, next);
	}
	return [...specByKey.values()];
}

function matchesTargetFile(file: string, targetBase: string): boolean {
	return file === targetBase || file.endsWith(`/${targetBase}`);
}

function scopeBaseReportForFile(unitBase: QualityReport, targetBase: string): QualityReport {
	const fileFuncs = unitBase.functions.filter(fn => matchesTargetFile(fn.file, targetBase));
	const scoped = makeQualityReport({
		productionLines: unitBase.summary.productionLines,
		metadata: unitBase.metadata,
		prodTypes: unitBase.prodTypes,
		functions: fileFuncs,
		testFunctions: unitBase.testFunctions,
		singleUse: unitBase.singleUse.filter(s => matchesTargetFile(s.file, targetBase)),
		spacedSubtests: unitBase.spacedSubtests.filter(s => matchesTargetFile(s.file, targetBase)),
		suppressions: unitBase.suppressions.filter(s => matchesTargetFile(s.file, targetBase)),
		testSkips: unitBase.testSkips.filter(s => matchesTargetFile(s.file, targetBase)),
		deadPrivate: unitBase.deadPrivate.filter(d => matchesTargetFile(d.file, targetBase)),
		ruleFindings: unitBase.ruleFindings,
	});
	return { ...scoped, functions: unitBase.functions };
}

function readUnitSnapshotFiles(unitDir: string, adapter: LanguageAdapter): Map<string, string> {
	const files = new Map<string, string>();
	if (!existsSync(unitDir)) return files;
	for (const entry of readdirSync(unitDir, { withFileTypes: true })) {
		const absEntry = join(unitDir, entry.name);
		if (!entry.isFile() || !adapter.handlesFile(absEntry)) continue;
		files.set(entry.name, readFileSync(absEntry, "utf8"));
	}
	return files;
}

async function computeUnitBaseline(
	pi: ExtensionAPI,
	adapter: LanguageAdapter,
	repoRoot: string,
	unitRel: string,
	baseSha: string,
	targetBase?: string,
): Promise<UnitBaseline> {
	const referenceConfig = loadReferenceConfig(repoRoot);
	let snapshot: { root: string; cleanup: () => void };
	try {
		snapshot = await snapshotUnits(
			pi,
			repoRoot,
			{ kind: "rev", rev: baseSha },
			snapshotSpecsFor(adapter, repoRoot, unitRel, targetBase),
		);
	} catch (err) {
		return { report: null, files: new Map(), error: errorMessage(err) };
	}
	try {
		const unitDir = unitRel === "." ? snapshot.root : join(snapshot.root, ...unitRel.split("/"));
		const pkgDir = unitRel === "." ? repoRoot : join(repoRoot, ...unitRel.split("/"));
		const files = readUnitSnapshotFiles(unitDir, adapter);
		if (files.size === 0) return { report: null, files };
		const isUnit = referenceConfig.corpus === "unit";
		const req: AnalyzeRequest = {
			unitDir,
			cwd: pkgDir,
			repoRoot: isUnit ? repoRoot : snapshot.root,
			referenceRoot: isUnit ? undefined : snapshot.root,
			referenceCorpus: referenceConfig.corpus,
		};
		const report = await adapter.analyze(pi, req);
		return { report, files };
	} catch (err) {
		return { report: null, files: new Map(), error: errorMessage(err) };
	} finally {
		snapshot.cleanup();
	}
}

async function loadHeadBaseline(
	pi: ExtensionAPI,
	adapter: LanguageAdapter,
	repoRoot: string,
	repoRel: string,
	baseSha: string | null,
): Promise<BaselineResult> {
	if (!baseSha) return { base: null };
	const unitRel = repoRel.includes("/") ? repoRel.slice(0, repoRel.lastIndexOf("/")) : ".";
	const targetBase = basename(repoRel);
	const extraKey = !targetBase.includes(".") ? `|${targetBase}` : "";
	const cacheKey = `${repoRoot}|${baseSha}|${unitRel}${extraKey}`;
	let unit = unitBaseCache.get(cacheKey);
	if (!unit) {
		unit = await computeUnitBaseline(pi, adapter, repoRoot, unitRel, baseSha, targetBase);
		if (!unit.error) unitBaseCache.set(cacheKey, unit);
	}
	if (unit.error) return { base: null, error: unit.error };
	const baseSrc = unit.files.get(targetBase);
	return {
		base: unit.report ? scopeBaseReportForFile(unit.report, targetBase) : null,
		unitCacheKey: cacheKey,
		unitReport: unit.report,
		baseSrc,
		baseLines: baseSrc !== undefined ? countLines(baseSrc) : undefined,
	};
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
	sessionBaseByRepo: Map<string, string>,
): Promise<BaselineResult> {
	if (!repoRoot) return { base: null };
	const repoRel = relative(repoRoot, realAbs).replace(/\\/g, "/");
	if (repoRel.startsWith("..")) return { base: null };
	const baseSha = await resolveSessionBaseSha(pi, repoRoot, sessionBaseByRepo);
	return loadHeadBaseline(pi, adapter, repoRoot, repoRel, baseSha);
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

function isUnrootedTempScratch(realAbs: string, repoRoot: string | null): boolean {
	if (repoRoot) return false;
	try {
		const tmpRoot = realpathSync(tmpdir());
		return realAbs === tmpRoot || realAbs.startsWith(`${tmpRoot}/`);
	} catch {
		return false;
	}
}

async function loadEditReports(
	pi: ExtensionAPI,
	adapter: LanguageAdapter,
	realAbs: string,
	rel: string,
	sessionBaseByRepo: Map<string, string>,
): Promise<{ current: QualityReport; baseline: BaselineResult; referenceConfig?: QualityReferenceConfig } | { error: string | null }> {
	const pkgDir = dirname(realAbs);
	const targetBase = basename(realAbs);
	const repoRoot = await gitRootOf(pi, pkgDir);
	if (isUnrootedTempScratch(realAbs, repoRoot)) return { error: null };
	const referenceConfig = repoRoot ? loadReferenceConfig(repoRoot) : undefined;
	let current: QualityReport;
	try {
		current = await analyzeCurrent(pi, adapter, pkgDir, targetBase, repoRoot, referenceConfig);
	} catch (err) {
		return { error: `ERROR ${rel}: ${errorMessage(err)}` };
	}
	const baseline = await baselineFor(pi, adapter, repoRoot, realAbs, sessionBaseByRepo);
	if (baseline.error) {
		return { error: `ERROR ${rel}: HEAD baseline failed (${baseline.error}); skipping diff check` };
	}
	const effectiveCurrent = referenceConfig
		? await adjudicateGuardReport(baseline.base, current, {
			config: referenceConfig.adjudicator,
			snapshotDir: pkgDir,
			fallbackDir: repoRoot ?? undefined,
		})
		: current;
	return { current: effectiveCurrent, baseline, referenceConfig };
}

function recordUnseenNotes(parts: string[], candidates: Array<string | null>, emittedNotes: Set<string>): void {
	for (const note of candidates) {
		if (note && !emittedNotes.has(note)) {
			emittedNotes.add(note);
			parts.push(note);
		}
	}
}

function seedUnitFileTotals(report: QualityReport): Map<string, FileComplexityTotals> {
	const totals = new Map<string, FileComplexityTotals>();
	for (const fn of report.functions) {
		const file = basename(fn.file);
		const prev = totals.get(file) ?? { cyc: 0, cog: 0, funcs: 0, hotspots: 0 };
		totals.set(file, {
			cyc: prev.cyc + fn.cyclomatic,
			cog: prev.cog + fn.cognitive,
			funcs: prev.funcs + 1,
			hotspots: prev.hotspots + (isComplexityHotspot(fn) ? 1 : 0),
		});
	}
	return totals;
}

function computeSlicingDelta(
	baseline: BaselineResult,
	current: QualityReport,
	targetBase: string,
	unitLiveFiles: Map<string, Map<string, FileComplexityTotals>>,
): SlicingDelta | null {
	if (baseline.unitCacheKey && baseline.unitReport) {
		let liveFiles = unitLiveFiles.get(baseline.unitCacheKey);
		if (!liveFiles) {
			liveFiles = seedUnitFileTotals(baseline.unitReport);
			unitLiveFiles.set(baseline.unitCacheKey, liveFiles);
		}
		liveFiles.set(targetBase, {
			cyc: current.summary.totalCyclomatic,
			cog: current.summary.totalCognitive,
			funcs: current.summary.funcCount,
			hotspots: current.summary.hotspotCount,
		});
		let liveCyc = 0;
		let liveCog = 0;
		let liveFuncs = 0;
		let liveHotspots = 0;
		for (const totals of liveFiles.values()) {
			liveCyc += totals.cyc;
			liveCog += totals.cog;
			liveFuncs += totals.funcs;
			liveHotspots += totals.hotspots;
		}
		return {
			cycDelta: liveCyc - baseline.unitReport.summary.totalCyclomatic,
			cogDelta: liveCog - baseline.unitReport.summary.totalCognitive,
			funcDelta: liveFuncs - baseline.unitReport.summary.funcCount,
			hotspotDelta: liveHotspots - baseline.unitReport.summary.hotspotCount,
		};
	}
	if (!baseline.base) return null;
	return {
		cycDelta: current.summary.totalCyclomatic - baseline.base.summary.totalCyclomatic,
		cogDelta: current.summary.totalCognitive - baseline.base.summary.totalCognitive,
		funcDelta: current.summary.funcCount - baseline.base.summary.funcCount,
		hotspotDelta: current.summary.hotspotCount - baseline.base.summary.hotspotCount,
	};
}

function runawaySlicingViolation(slicingDelta: SlicingDelta | null): string | null {
	if (!slicingDelta || slicingDelta.cogDelta > 0 || slicingDelta.funcDelta < 10) return null;
	const hardMax = maxRefactorCyclomaticDelta(slicingDelta.cogDelta, slicingDelta.hotspotDelta);
	if (slicingDelta.cycDelta <= hardMax + 10) return null;
	return `runaway helper slicing: total_cyclomatic grew +${slicingDelta.cycDelta} (+${slicingDelta.funcDelta} funcs vs commit hard max +${hardMax}); unify shared logic into ONE shared helper/scope across callers and combine small step-helper pairs into cohesive cyc<=9/cog<=14 helpers instead of per-caller helper chains`;
}

function buildTopologyOptions(
	baseline: BaselineResult,
	slicingDelta: SlicingDelta | null,
): TopologyOptions | undefined {
	const baseHotspots = baseline.unitReport?.summary.hotspotCount ?? baseline.base?.summary.hotspotCount;
	if (baseHotspots === undefined && !slicingDelta) return undefined;
	return {
		...(baseHotspots !== undefined ? { baseHotspots } : {}),
		...(slicingDelta
			? {
				slicingBudget: {
					cycDelta: slicingDelta.cycDelta,
					cogDelta: slicingDelta.cogDelta,
					hotspotDelta: slicingDelta.hotspotDelta,
					hardMax: maxRefactorCyclomaticDelta(slicingDelta.cogDelta, slicingDelta.hotspotDelta),
					softMax: softRefactorCyclomaticDelta(slicingDelta.cogDelta),
				},
			}
			: {}),
	};
}

function collectGuardViolations(
	base: QualityReport | null,
	current: QualityReport,
	isTestFile: boolean,
	slicingDelta: SlicingDelta | null,
	topology?: TopologyOptions,
): string[] {
	const violations = guardViolations(base, current, isTestFile, topology);
	const runaway = runawaySlicingViolation(slicingDelta);
	if (runaway) violations.push(runaway);
	return violations;
}

function droppedRationaleNotes(rel: string, baseSrc: string | undefined, src: string): string[] {
	if (baseSrc === undefined) return [];
	const dropped = findDroppedRationaleComments(rel, baseSrc, extractAllCommentWordSets(rel, src));
	return dropped.map(
		item => `NOTE ${rel}: domain/rationale comment from HEAD was removed ("${item.preview}") — preserve non-obvious invariant/why comments when refactoring`,
	);
}

function deferredBagNote(rel: string, base: QualityReport | null, current: QualityReport): string | null {
	const names = midEditDeferredBagNames(base, current);
	if (names.length === 0) return null;
	return `NOTE ${rel}: single-use / 1-method parameter-bag struct(s) in unit (${names.join(", ")}) — wire remaining callers/methods across files or pass values directly before commit`;
}

function prodEditNotes(
	rel: string,
	baseline: BaselineResult,
	current: QualityReport,
	slicingDelta: SlicingDelta | null,
	src: string,
): Array<string | null> {
	const redundantReceivers = midEditDeferredRuleNames(baseline.base, current, "redundant-receiver-param");
	const receiverNote =
		redundantReceivers.length > 0
			? `NOTE ${rel}: redundant-receiver-param on ${redundantReceivers.join(", ")} — update signature and callers before commit`
			: null;
	const fragmentFiles = midEditDeferredRuleNames(baseline.base, current, "fragment-file");
	const fragmentNote =
		fragmentFiles.length > 0
			? `NOTE ${rel}: fragment-file on ${fragmentFiles.join(", ")} (private-only file below min cognitive=12 with 0 types/exports) — merge into an existing shared helper file or inline into caller file(s) before commit`
			: null;
	return [
		cyclomaticSlicingNote(rel, baseline.base, current, slicingDelta),
		deadPrivateNote(rel, baseline.base, current),
		deferredBagNote(rel, baseline.base, current),
		fragmentNote,
		receiverNote,
		...droppedRationaleNotes(rel, baseline.baseSrc, src),
	];
}

async function processEditedPath(
	pi: ExtensionAPI,
	cwd: string,
	rel: string,
	session: GuardSession,
): Promise<string | null> {
	const absPath = resolve(cwd, rel);
	if (!existsSync(absPath)) return null;
	const realAbs = realpathSync(absPath);
	const adapter = adapterForPath(realAbs);
	if (!adapter) return null;
	const loaded = await loadEditReports(pi, adapter, realAbs, rel, session.sessionBaseByRepo);
	if ("error" in loaded) return loaded.error;

	const { current: rawCurrent, baseline, referenceConfig } = loaded;
	const targetBase = basename(realAbs);
	const src = readFileSync(realAbs, "utf8");
	if (adapter.isTestFile(targetBase)) {
		return session.formatTestEdit(rel, src, baseline, rawCurrent, referenceConfig);
	}
	return session.formatProdEdit(rel, src, targetBase, baseline, rawCurrent, referenceConfig);
}

function cyclomaticSlicingNote(
	rel: string,
	base: QualityReport | null,
	current: QualityReport,
	slicingDelta: SlicingDelta | null,
): string | null {
	if (!slicingDelta || slicingDelta.cogDelta >= 0 || runawaySlicingViolation(slicingDelta)) return null;
	const { cycDelta, cogDelta } = slicingDelta;
	const softMax = softRefactorCyclomaticDelta(cogDelta);
	if (cycDelta <= softMax) return null;
	const hardMax = maxRefactorCyclomaticDelta(cogDelta, slicingDelta.hotspotDelta);
	const funcNote = base ? ` (${current.summary.funcCount} funcs vs ${base.summary.funcCount})` : "";
	return `NOTE ${rel}: total_cyclomatic grew +${cycDelta} vs HEAD${funcNote} while total_cognitive dropped ${cogDelta} (soft limit +${softMax}, commit hard max +${hardMax}) — prefer unifying duplicate branches over slicing into single-caller micro-helpers`;
}

function deadPrivateNote(
	rel: string,
	base: QualityReport | null,
	current: QualityReport,
): string | null {
	if (!base || current.deadPrivate.length === 0) return null;
	const baseFiles = new Set(base.functions.map(fn => fn.file));
	const baseDead = new Set(base.deadPrivate.map(d => d.name));
	const names = current.deadPrivate
		.filter(d => baseFiles.has(d.file) && !baseDead.has(d.name))
		.map(d => d.name);
	if (names.length === 0) return null;
	return `NOTE ${rel}: unused private function(s) in unit (${names.join(", ")}) — wire caller or delete before commit`;
}

function testCaseNote(rel: string, baseSrc: string | undefined, src: string): string | null {
	if (baseSrc === undefined) return null;
	const tcSummary = formatTestCaseDiff(diffTestCases(extractTestCases(rel, baseSrc), extractTestCases(rel, src)));
	if (!tcSummary) return null;
	return `NOTE ${rel}: test cases changed vs HEAD (${tcSummary}) — double-check that every removed or edited test case is intentional and behavior is still covered`;
}

async function handleGuardToolResult(
	pi: ExtensionAPI,
	event: { isError?: boolean; toolName: string; input?: unknown },
	ctx: { cwd: string; hasUI?: boolean },
	session: GuardSession,
): Promise<{ additionalContext: string } | undefined> {
	if (event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return undefined;
	const paths = [...new Set(collectEditedPaths(event.toolName, event.input as Record<string, unknown>))].filter(
		p => adapterForPath(p) !== null,
	);
	if (paths.length === 0) return undefined;
	const notes: string[] = [];
	for (const rel of paths) {
		const note = await processEditedPath(pi, ctx.cwd, rel, session);
		if (note) notes.push(note);
	}
	if (notes.length === 0) return undefined;
	const hasFix = notes.some(n => n.startsWith("FIX ") || n.includes("\n- FIX "));
	const headlessFooter =
		!ctx.hasUI && hasFix
			? "\n(headless mode: do not stop or ask the user; resolve - FIX structural/complexity violations in your production files BEFORE writing new test files or running full test suites, because git commit will hard-block on them; merge parallel structs into ONE shared struct, keep unexported structs <=10 fields by passing per-call args to methods, and unify duplicate branches)"
			: "";
	return {
		additionalContext: `[astcheck-guard]\n${notes.map(n => `- ${n}`).join("\n")}${headlessFooter}`,
	};
}

export default function astcheckGuard(pi: ExtensionAPI): void {
	const session = new GuardSession();

	pi.on("session_start", async () => {
		session.reset();
	});

	pi.on("tool_result", async (event, ctx) => handleGuardToolResult(pi, event, ctx, session));

	pi.on("session_stop", async (_event, ctx) => session.checkHeadlessStop(ctx));
}
