import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { adjudicateGuardReport } from "../lib/adjudicator.ts";
import { adapterForPath, adapterReferenceSpecs, listAdapters, type AnalyzeRequest, type LanguageAdapter } from "../lib/adapters.ts";
import {
	guardAdvisories,
	guardViolations,
	isComplexityHotspot,
	makeQualityReport,
	maxRefactorCyclomaticDelta,
	midEditDeferredBagNames,
	midEditDeferredDiffFindings,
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

function canonicalRelPath(rawPath: string, baseDir?: string): string {
	const rel = baseDir ? relative(baseDir, resolve(baseDir, rawPath)) : rawPath;
	return posix.normalize(rel.replace(/\\/g, "/") || ".");
}

class GuardSession {
	readonly sessionBaseByRepo = new Map<string, string>();
	readonly emittedNotes = new Set<string>();
	readonly emittedAdvisories = new Set<string>();
	readonly emittedRefactorMaps = new Set<string>();
	readonly unitLiveFiles = new Map<string, Map<string, FileComplexityTotals>>();
	readonly unitEditedFiles = new Map<string, Set<string>>();
	readonly activeFixFiles = new Set<string>();
	stopContinuations = 0;

	reset(): void {
		this.sessionBaseByRepo.clear();
		this.emittedNotes.clear();
		this.emittedAdvisories.clear();
		this.emittedRefactorMaps.clear();
		this.unitLiveFiles.clear();
		this.unitEditedFiles.clear();
		this.activeFixFiles.clear();
		this.stopContinuations = 0;
	}

	recordFixState(rel: string, hasFix: boolean): void {
		const key = canonicalRelPath(rel);
		if (hasFix) this.activeFixFiles.add(key);
		else this.activeFixFiles.delete(key);
	}

	recordUnitEditedFile(unitCacheKey: string | undefined, targetBase: string): Set<string> {
		if (!unitCacheKey) return new Set([targetBase]);
		let edited = this.unitEditedFiles.get(unitCacheKey);
		if (!edited) {
			edited = new Set();
			this.unitEditedFiles.set(unitCacheKey, edited);
		}
		edited.add(targetBase);
		return edited;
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
		const editedFiles = this.recordUnitEditedFile(baseline.unitCacheKey, targetBase);
		const slicingDelta = computeSlicingDelta(baseline, current, targetBase, this.unitLiveFiles);
		const topology = buildTopologyOptions(baseline, slicingDelta);
		const allViolations = collectGuardViolations(baseline.base, current, false, slicingDelta, topology);
		const { active: violations, deferred: deferredSprawl } = hasUneditedSevereHotspotsInOtherFiles(
			baseline,
			targetBase,
			editedFiles,
		)
			? splitNewStructSprawlViolations(allViolations)
			: { active: allViolations, deferred: [] };
		this.recordFixState(rel, violations.length > 0);
		if (violations.length > 0) {
			parts.push(violationNote(rel, current.summary, violations, prodLineInfo(baseline, src)));
		}
		const advisoryNote = this.unseenAdvisoryNote(
			rel,
			guardAdvisories(baseline.base, current, { ...referenceConfig, topology }),
		);
		const sprawlNote =
			deferredSprawl.length > 0
				? `NOTE ${rel}: deferred mid-edit while other files still have unedited hotspots (will hard-block at commit): ${deferredSprawl.join("; ")}`
				: null;
		const extraNotes = prodEditNotes(rel, baseline, current, slicingDelta, src);
		recordUnseenNotes(parts, [advisoryNote, sprawlNote, ...extraNotes], this.emittedNotes);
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

function scopeBaseReportForFile(unitBase: QualityReport, targetBase: string): QualityReport {
	const suffix = `/${targetBase}`;
	const fileFuncs = unitBase.functions.filter(fn => fn.file === targetBase || fn.file.endsWith(suffix));
	const scoped = makeQualityReport({
		productionLines: unitBase.summary.productionLines,
		metadata: unitBase.metadata,
		prodTypes: unitBase.prodTypes,
		functions: fileFuncs,
		testFunctions: unitBase.testFunctions,
		singleUse: unitBase.singleUse.filter(s => s.file === targetBase || s.file.endsWith(suffix)),
		spacedSubtests: unitBase.spacedSubtests.filter(s => s.file === targetBase || s.file.endsWith(suffix)),
		suppressions: unitBase.suppressions.filter(s => s.file === targetBase || s.file.endsWith(suffix)),
		testSkips: unitBase.testSkips.filter(s => s.file === targetBase || s.file.endsWith(suffix)),
		deadPrivate: unitBase.deadPrivate.filter(d => d.file === targetBase || d.file.endsWith(suffix)),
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
): Promise<{ current: QualityReport; baseline: BaselineResult; referenceConfig?: QualityReferenceConfig; repoRoot: string | null } | { error: string | null }> {
	const pkgDir = dirname(realAbs);
	const targetBase = basename(realAbs);
	const rawGitRoot = await resolveGitRoot(pi, pkgDir);
	const repoRoot = rawGitRoot ? canonicalize(rawGitRoot) : null;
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
	return { current: effectiveCurrent, baseline, referenceConfig, repoRoot };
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
	const report = baseline.unitReport ? baseline.unitReport : baseline.base;
	const baseHotspots = report?.summary.hotspotCount;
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

function hasUneditedSevereHotspotsInOtherFiles(
	baseline: BaselineResult,
	targetBase: string,
	editedFiles: ReadonlySet<string>,
): boolean {
	if (!baseline.unitReport) return false;
	return baseline.unitReport.functions.some(fn => {
		const file = basename(fn.file);
		return file !== targetBase && !editedFiles.has(file) && (fn.cyclomatic >= 14 || fn.cognitive >= 20);
	});
}

function splitNewStructSprawlViolations(violations: string[]): { active: string[]; deferred: string[] } {
	const active: string[] = [];
	const deferred: string[] = [];
	for (const line of violations) {
		if (line.includes("] new-struct-sprawl:")) deferred.push(line);
		else active.push(line);
	}
	return { active, deferred };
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

function prodEditNotes(
	rel: string,
	baseline: BaselineResult,
	current: QualityReport,
	slicingDelta: SlicingDelta | null,
	src: string,
): Array<string | null> {
	const deferredBags = midEditDeferredBagNames(baseline.base, current);
	const deferredBag =
		deferredBags.length > 0
			? `NOTE ${rel}: single-use / 1-method parameter-bag struct(s) in unit (${deferredBags.join(", ")}) — wire remaining callers/methods across files or pass values directly before commit`
			: null;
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
	const deferredDiffNotes = midEditDeferredDiffFindings(baseline.base, current).map(
		rf => `NOTE ${rel}: ${rf.rule} on ${rf.symbol || `${rf.file}:${rf.line}`} (deferred mid-edit; will hard-block at commit) — ${rf.message}`,
	);
	return [
		cyclomaticSlicingNote(rel, baseline.base, current, slicingDelta),
		deadPrivateNote(rel, baseline.base, current),
		deferredBag,
		fragmentNote,
		receiverNote,
		...deferredDiffNotes,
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

	const { current: rawCurrent, baseline, referenceConfig, repoRoot } = loaded;
	const canonRel = canonicalRelPath(realAbs, repoRoot ?? canonicalize(cwd));
	const targetBase = basename(realAbs);
	const src = readFileSync(realAbs, "utf8");
	if (adapter.isTestFile(targetBase)) {
		return session.formatTestEdit(canonRel, src, baseline, rawCurrent, referenceConfig);
	}
	return session.formatProdEdit(canonRel, src, targetBase, baseline, rawCurrent, referenceConfig);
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

const QUALITY_SCAN_CMD_RE = /\b(astcheck|pycheck|tscheck(?:\.js)?)\b[^;\n]*\s-dir\s+(?:"([^"]+)"|'([^']+)'|(\S+))/;
const CROSS_FN_DUP_RE = /:(?:shared-block|parallel-method|shared-skeleton|similar-function|duplicate-struct)$/;
const SCAN_TOOL_TO_ADAPTER: Record<string, string> = {
	astcheck: "go",
	pycheck: "python",
	tscheck: "ts",
	"tscheck.js": "ts",
};

function extractToolText(event: { content?: unknown; output?: unknown }): string {
	if (typeof event.output === "string") return event.output;
	if (typeof event.content === "string") return event.content;
	const parts = Array.isArray(event.content) ? event.content : [];
	return parts
		.map(part => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : ""))
		.filter(Boolean)
		.join("\n");
}

function parseBaselineJsonSlice(raw: string): Record<string, unknown> | null {
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		const parsed = JSON.parse(raw.slice(start, end + 1));
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function formatRefactorMapLines(
	hotspots: Array<{ file: string; line: number; name: string; cyc: number; cog: number }>,
	dupLines: string[],
): string | null {
	if (hotspots.length < 2) return null;
	const hsText = hotspots.slice(0, 8).map(h => `${h.file}:${h.line} ${h.name} (cyc=${h.cyc}, cog=${h.cog})`).join("; ");
	const maxNewStructs = hotspots.length <= 3 ? 1 : 3;
	const lines = [
		`[refactor-map] Multi-hotspot unit (${hotspots.length} functions > 10/15) — unify shared logic BEFORE Edit #1:`,
		`- Hotspots to flatten to cyc<=10, cog<=15: ${hsText}`,
	];
	if (dupLines.length > 0) lines.push(`- Cross-function duplicates to unify FIRST: ${dupLines.join(" | ")}`);
	lines.push(
		`- Topology rule: max ${maxNewStructs} new unexported struct(s) for this ${hotspots.length}-hotspot unit; share ONE cohesive unexported struct (<= 10 fields) or helper across callers (softMax = max(10, ceil(|ΔCog|*0.35))) — do NOT mint parallel per-file *Scope/*Setup structs or chains of 1-caller leaf helpers.`,
	);
	return lines.join("\n");
}

function buildRefactorMapDigestFromReport(report: QualityReport): string | null {
	const hotspots = report.functions
		.filter(fn => fn.name && (fn.cyclomatic > 10 || fn.cognitive > 15))
		.map(fn => ({ file: fn.file, line: fn.line, name: fn.name, cyc: fn.cyclomatic, cog: fn.cognitive }))
		.sort((a, b) => b.cog - a.cog || b.cyc - a.cyc);
	const dupLines = report.ruleFindings
		.filter(rf => CROSS_FN_DUP_RE.test(rf.source ?? ""))
		.slice(0, 5)
		.map(rf => `${rf.file}:${rf.line} ${rf.message.slice(0, 140)}`);
	return formatRefactorMapLines(hotspots, dupLines);
}

export function buildRefactorMapDigest(rawOutput: string): string | null {
	const parsed = parseBaselineJsonSlice(rawOutput);
	const rawFns = Array.isArray(parsed?.functions) ? (parsed.functions as Array<Record<string, unknown>>) : [];
	const hotspots = rawFns
		.map(fn => ({
			file: String(fn.file ?? ""),
			line: Number(fn.line ?? 0),
			name: String(fn.name ?? ""),
			cyc: Number(fn.cyclomatic ?? 0),
			cog: Number(fn.cognitive ?? 0),
		}))
		.filter(fn => fn.name && (fn.cyc > 10 || fn.cog > 15))
		.sort((a, b) => b.cog - a.cog || b.cyc - a.cyc);
	const rawRules = Array.isArray(parsed?.rule_findings ?? parsed?.ruleFindings)
		? ((parsed?.rule_findings ?? parsed?.ruleFindings) as Array<Record<string, unknown>>)
		: [];
	const dupLines = rawRules
		.filter(rf => CROSS_FN_DUP_RE.test(String(rf.source ?? "")))
		.slice(0, 5)
		.map(rf => `${String(rf.file ?? "")}:${Number(rf.line ?? 0)} ${String(rf.message ?? "").slice(0, 140)}`);
	return formatRefactorMapLines(hotspots, dupLines);
}

async function analyzeBaselineDirForDigest(
	pi: ExtensionAPI,
	cwd: string,
	toolName: string,
	targetDir: string,
): Promise<string | null> {
	const adapterId = SCAN_TOOL_TO_ADAPTER[toolName];
	const adapter = adapterId ? listAdapters().find(a => a.id === adapterId) : undefined;
	const absDir = resolve(cwd, targetDir);
	if (!adapter || !existsSync(absDir)) return null;
	try {
		const report = await adapter.analyze(pi, { unitDir: absDir, cwd: absDir });
		return buildRefactorMapDigestFromReport(report);
	} catch {
		return null;
	}
}

function parseBaselineScanCommand(event: {
	isError?: boolean;
	toolName: string;
	input?: unknown;
}): { toolName: string; targetDir: string } | null {
	if (event.isError || event.toolName !== "bash") return null;
	const cmd = String((event.input as { command?: unknown } | undefined)?.command ?? "");
	if (/\s-root\b/.test(cmd)) return null;
	const match = QUALITY_SCAN_CMD_RE.exec(cmd);
	const toolName = match?.[1];
	const targetDir = match?.[2] || match?.[3] || match?.[4];
	return toolName && targetDir ? { toolName, targetDir } : null;
}

async function handleBaselineScanResult(
	pi: ExtensionAPI,
	cwd: string,
	event: { isError?: boolean; toolName: string; input?: unknown; content?: unknown; output?: unknown },
	session: GuardSession,
): Promise<{ additionalContext: string } | undefined> {
	const parsed = parseBaselineScanCommand(event);
	if (!parsed || session.emittedRefactorMaps.has(parsed.targetDir)) return undefined;
	const digest =
		buildRefactorMapDigest(extractToolText(event)) ??
		(await analyzeBaselineDirForDigest(pi, cwd, parsed.toolName, parsed.targetDir));
	if (!digest) return undefined;
	session.emittedRefactorMaps.add(parsed.targetDir);
	return { additionalContext: digest };
}

function formatGuardNotesPayload(
	notes: string[],
	ctx: { hasUI?: boolean },
): { additionalContext: string } | undefined {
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

async function handleGuardToolResult(
	pi: ExtensionAPI,
	event: { isError?: boolean; toolName: string; input?: unknown; content?: unknown; output?: unknown },
	ctx: { cwd: string; hasUI?: boolean },
	session: GuardSession,
): Promise<{ additionalContext: string } | undefined> {
	const scanDigest = await handleBaselineScanResult(pi, ctx.cwd, event, session);
	if (scanDigest) return scanDigest;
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
	return formatGuardNotesPayload(notes, ctx);
}

export default function astcheckGuard(pi: ExtensionAPI): void {
	const session = new GuardSession();

	pi.on("session_start", async () => {
		session.reset();
	});

	pi.on("tool_result", async (event, ctx) => handleGuardToolResult(pi, event, ctx, session));

	pi.on("session_stop", async (_event, ctx) => session.checkHeadlessStop(ctx));
}
