import {
	annotateFallbackFindings,
	collectFunctionSymbols,
	collectLegacyCompatShimFindings,
	collectTestPinnedDeadCodeFindings,
} from "./fallback-rules.ts";
import {
	collectTopologyFindings,
	dirOfRelFile,
	resolveParamViolationAdvice,
	resolveRuleTensions,
	type SlicingBudgetContext,
	type TopologyOptions,
} from "./topology-resolver.ts";

export type { SlicingBudgetContext, TopologyOptions };
export type GateMode = "advisory" | "strict" | "refactor" | "off";
export type ReferenceCorpus = "unit" | "package" | "repo";

export interface AnalyzerMetadata {
	language: string;
	analyzer: string;
	analyzerVersion: string;
	fileScope: string;
	referenceCorpus: ReferenceCorpus;
	diagnosticProfile?: string;
	durationMs?: number;
	filesLoaded?: number;
	skippedChecks?: string[];
}
export type Severity = "universal" | "refactor" | "advisory";

export interface GateFinding {
	pkg: string;
	severity: Severity;
	category?: string;
	message: string;
	details?: string[];
}

export class AnalysisError extends Error {
	readonly tool: string;
	readonly detail: string;
	readonly exitCode?: number;
	readonly command?: string;
	readonly timedOut: boolean;

	constructor(tool: string, detail: string, command?: string, exitCode?: number, timedOut = false) {
		const suffix = exitCode === undefined ? "" : ` exit=${exitCode}`;
		const prefix = command ? `${tool} failed (${detail}; command=${command}${suffix})` : `${tool} failed (${detail})`;
		super(prefix);
		this.name = "AnalysisError";
		this.tool = tool;
		this.detail = detail;
		this.command = command;
		this.exitCode = exitCode;
		this.timedOut = timedOut;
	}
}

interface DelegatesToInfo {
	target: string;
	injectsDefaults: boolean;
}

export interface SymbolRefItem {
	file: string;
	line: number;
	name: string;
	kind: "func" | "method" | "type";
	exported: boolean;
	prodRefs: number;
	testRefs: number;
	completeness: "exact" | "open";
	testRefSite?: string;
}

export interface FunctionMetric {
	file: string;
	name: string;
	line: number;
	lines?: number;
	cyclomatic: number;
	cognitive: number;
	paramCount: number;
	exported: boolean;
	passThrough: boolean;
	callDepth?: number;
	callees?: number;
	closures?: number;
	maxDepth?: number;
	maxNestingDepth?: number;
	delegatesTo?: DelegatesToInfo;
}

export interface SingleUseItem {
	file: string;
	line: number;
	name: string;
	refs: number;
}

export interface SubtestItem {
	file: string;
	line: number;
	name: string;
}

export interface DirectiveItem {
	file: string;
	line: number;
	text: string;
	source?: string;
}

export interface SymbolItem {
	file: string;
	line: number;
	name: string;
}

export interface ProdTypeInfo {
	file: string;
	line: number;
	name: string;
	exported: boolean;
	fields: number;
	methods: string[];
	statusFields?: string[];
	bases?: string[];
}

export interface FindingSpan {
	file: string;
	startLine: number;
	endLine: number;
}

interface FallbackProvenance {
	primary: "HEAD" | "NEW" | "UNKNOWN";
	secondary: "HEAD" | "NEW" | "UNKNOWN";
	relocatedMatch: boolean;
}

export interface RuleFinding {
	rule: string;
	file: string;
	line: number;
	message: string;
	source?: string;
	severity?: "error" | "advisory" | "commit-hint";
	symbol?: string;
	caller?: string;
	value?: number;
	spanA?: FindingSpan;
	spanB?: FindingSpan;
	fallbackProvenance?: FallbackProvenance;
}

export interface AdvisoryDisplayOptions {
	advisoryMinScore?: number;
	advisoryMaxItems?: number;
	maxFileCognitive?: number;
	splitFileCognitive?: number;
	topology?: TopologyOptions;
}

export interface ScoredAdvisoryItem {
	key: string;
	score: number;
	line: string;
	relPaths?: string[];
}

export interface FileBudgetStat {
	lines: number;
	cognitive: number;
}

export interface QualitySummary {
	productionLines: number;
	totalCognitive: number;
	totalCyclomatic: number;
	funcCount: number;
	maxCyclomatic: number;
	maxCognitive: number;
	passThroughCount: number;
	singleUseCount: number;
	spacedSubtestCount: number;
	suppressionCount: number;
	testSkipCount: number;
	deadPrivateCount: number;
	hotspotCount: number;
}

export interface QualityReport {
	metadata?: AnalyzerMetadata;
	summary: QualitySummary;
	fileStats?: Record<string, FileBudgetStat>;
	prodTypes?: ProdTypeInfo[];
	symbolRefs?: SymbolRefItem[];
	functions: FunctionMetric[];
	testFunctions?: SymbolItem[];
	singleUse: SingleUseItem[];
	spacedSubtests: SubtestItem[];
	suppressions: DirectiveItem[];
	testSkips: DirectiveItem[];
	deadPrivate: SymbolItem[];
	ruleFindings: RuleFinding[];
}

export type QualityReportInput = Omit<QualityReport, "summary"> & {
	productionLines: number;
};

export interface DeltaSummary {
	production_lines: number;
	total_cognitive: number;
	total_cyclomatic: number;
	pass_through_count: number;
	single_use_count: number;
	spaced_subtest_count: number;
	suppression_count: number;
	test_skip_count: number;
	dead_private_count: number;
	hotspot_count: number;
}

export interface FunctionChange {
	before: FunctionMetric;
	after: FunctionMetric;
}

export interface QualityDelta {
	delta: DeltaSummary;
	added_suppressions: DirectiveItem[];
	added_test_skips: DirectiveItem[];
	added_dead_private: SymbolItem[];
	added_single_use: SingleUseItem[];
	added_spaced_subtests: SubtestItem[];
	added_rule_findings: RuleFinding[];
	file_cognitive_growth: Array<{ file: string; before: number; after: number }>;
	functions: {
		added: FunctionMetric[];
		removed: FunctionMetric[];
		changed: FunctionChange[];
	};
}

const GUARD_MAX_CYCLOMATIC = 10;
const GUARD_MAX_COGNITIVE = 15;
const GUARD_MAX_PARAMS = 6;
const HOTSPOT_COGNITIVE = 15;
const HOTSPOT_CYCLOMATIC = 15;

export function isComplexityHotspot(fn: Pick<FunctionMetric, "cyclomatic" | "cognitive">): boolean {
	return fn.cognitive >= HOTSPOT_COGNITIVE || fn.cyclomatic >= HOTSPOT_CYCLOMATIC;
}
const REFACTOR_MAX_COGNITIVE_DELTA = 5;
const DEFAULT_MAX_FILE_COGNITIVE = 120;
const DEFAULT_SPLIT_FILE_COGNITIVE = 60;
const SPLIT_FILE_MAX_LINES = 450;
const FILE_GROWTH_MIN_DELTA = 15;
const SIGNAL_RATIO_RE = /\b(?:jaccard|overlap)=([0-9]+(?:\.[0-9]+)?)/;
const CALLER_FILES_RE = /caller file\(s\)\s+(.+?)\s+are below split budget/;
const MID_EDIT_SUPPRESSED_RULES = new Set([
	"fragment-file",
	"premature-file-split",
	"redundant-receiver-param",
	"test-pinned-dead-code",
	"legacy-compat-shim",
]);

function isMidEditDeferredBagRule(item: RuleFinding): boolean {
	if (item.source?.endsWith(":unpack-return-bag")) return false;
	return item.rule === "type-lifetime" && item.value !== undefined && item.value <= 1;
}

function isMidEditSuppressedRule(item: RuleFinding): boolean {
	return MID_EDIT_SUPPRESSED_RULES.has(item.rule) || isMidEditDeferredBagRule(item);
}

const STATIC_RULE_SCORES: Record<string, number> = {
	"exact-body": 100,
	"sh-syntax": 95,
	"ts:syntax": 95,
	"duplicate-error": 95,
	"duplicate-mock": 95,
	"unsafe-rm-or-eval": 92,
	"parallel-method-structs": 91,
	"no-hardcoded-credential": 92,
	"fragment-file": 90,
	"no-hardcoded-path": 90,
	"test-pinned-dead-code": 90,
	"legacy-compat-shim": 89,
	"untouched-named-hotspot": 90,
	"fallback-error-catch": 86,
	"fallback-dual-field": 86,
	"dead-param-fallback": 85,
	"zero-diff-coverage-test": 89,
	"residual-touched-hotspot": 89,
	"redundant-helper-fanin": 89,
	"missing-strict-shell": 88,
	"under-tested-refactor": 88,
	"redundant-layer-test": 88,
	"wide-return-tuple": 85,
	"duplicate-test-matrix": 88,
	"redundant-helper-test": 87,
	"inline-script-blob": 86,
	"unscoped-func-var": 86,
	"curl-without-fail": 86,
	"weak-test-assertion": 86,
	"untested-caller-package": 86,
	"relative-source-path": 85,
	"untracked-temp-path": 85,
	"branching-table-test": 85,
	"premature-file-split": 85,
	"large-string-literal": 85,
	"redundant-receiver-param": 85,
	"unpack-return-bag": 84,
	"unguarded-xtrace": 84,
	"tautological-mock-matrix": 84,
	"e2e-error-matrix": 84,
	"low-yield-test-bloat": 84,
	"eager-error-arg": 84,
	"unmerged-target-tests": 83,
	"dropped-rationale-comment": 83,
	"uncovered-diff-blocks": 83,
	"struct-field-bloat": 89,
	"parallel-twin-methods": 89,
	"no-test-sleep": 82,
	"intra-table-duplicate-row": 82,
	"duplicate-standalone-test": 82,
	"two-phase-slice": 81,
	"slicing-tight": 74,
	"subsumed-subtest-row": 68,
	"repeated-literal": 78,
	"swallowed-error": 76,
	"file-complexity-growth": 76,
	"no-hardcoded-port": 72,
	"shared-skeleton": 72,
	"repeated-case": 72,
	"repeated-block": 66,
	"shared-callees": 60,
	"similar-struct": 60,
	"param-bag-mirror": 45,
	"single-caller-leaf": 40,
};

type DynamicRuleScorer = (item: RuleFinding) => number;

const DYNAMIC_RULE_SCORES: Record<string, DynamicRuleScorer> = {
	"duplicate-struct": item => Math.min(95, Math.round(70 + (parseSignalRatio(item.message) ?? 0.6) * 25)),
	"parallel-method": item => (item.severity === "error" || (parseSignalRatio(item.message) ?? 0) >= 0.60 ? 88 : 65),
	"duplicate-interface": item =>
		item.severity === "error" ? 95 : Math.min(89, Math.round(65 + (parseSignalRatio(item.message) ?? 0.7) * 25)),
	"duplicate-enum": item =>
		item.severity === "error" ? 95 : Math.min(89, Math.round(65 + (parseSignalRatio(item.message) ?? 0.7) * 25)),
	"parallel-method-structs": item => (item.severity === "error" ? 91 : 84),
	"new-struct-sprawl": item => (item.severity === "error" ? 89 : 88),
	"mode-param": item => (item.severity === "error" ? 85 : 84),
	"type-lifetime": item => (item.severity === "error" ? 82 : item.message.includes("unpacked by callers") ? 84 : 60),
	"similar-function": item =>
		item.spanA && item.spanB && item.spanA.file !== item.spanB.file && dirOfRelFile(item.spanA.file) === dirOfRelFile(item.spanB.file)
			? 83
			: 78,
	"no-hardcoded-endpoint": item => (item.severity === "error" ? 90 : 74),
	"infinite-poll-loop": item => (item.severity === "error" ? 86 : 75),
	"shellcheck": item => (item.severity === "error" ? 86 : 68),
	"shared-block": item => 48 + ((parseSignalRatio(item.message) ?? 0) >= 0.8 ? 10 : 0),
	"repeated-guard": item => 42 + ((item.value ?? 0) >= 3 ? 10 : 0),
};

function parseSignalRatio(message: string): number | undefined {
	const match = SIGNAL_RATIO_RE.exec(message);
	return match ? Number(match[1]) : undefined;
}

function baseRuleScore(item: RuleFinding): number {
	const suffix = item.source?.split(":").pop();
	for (const key of [suffix, item.rule]) {
		if (!key) continue;
		if (key in STATIC_RULE_SCORES) return STATIC_RULE_SCORES[key];
		const dynamic = DYNAMIC_RULE_SCORES[key];
		if (dynamic) return dynamic(item);
	}
	return item.severity === "advisory" || item.severity === "commit-hint" ? 55 : 80;
}

export function scoreRuleFinding(item: RuleFinding): number {
	let score = baseRuleScore(item);
	if (item.rule === "test-pinned-dead-code" && item.severity === "advisory") return 88;
	if (item.rule === "legacy-compat-shim" && item.severity === "advisory") return 87;
	if (item.rule === "dup-code" && item.severity === "advisory" && item.value !== undefined && item.value >= 3) {
		score += Math.min(15, (item.value - 2) * 5);
	}
	return Math.max(0, Math.min(100, Math.round(score)));
}

export function normalizeDelegatesTo(raw: unknown): DelegatesToInfo | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as Record<string, unknown>;
	const target = typeof obj.target === "string" ? obj.target.trim() : "";
	if (!target) return undefined;
	return {
		target,
		injectsDefaults: Boolean(obj.injectsDefaults ?? obj.injects_defaults),
	};
}

function numField(obj: Record<string, unknown>, primary: string, alt: string, fallback = 0): number {
	const raw = obj[primary] ?? obj[alt];
	return typeof raw === "number" ? raw : fallback;
}

export function normalizeFindingSpan(raw: unknown): FindingSpan | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as Record<string, unknown>;
	const file = typeof obj.file === "string" ? obj.file : "";
	const startLine = numField(obj, "startLine", "start_line");
	const endLine = numField(obj, "endLine", "end_line");
	if (!file || startLine <= 0 || endLine < startLine) return undefined;
	return { file, startLine, endLine };
}

function toSymbolRefKind(raw: unknown): SymbolRefItem["kind"] {
	if (raw === "method" || raw === "type") return raw;
	return "func";
}

function strField(obj: Record<string, unknown>, primary: string, alt?: string): string {
	const raw = alt ? (obj[primary] ?? obj[alt]) : obj[primary];
	return typeof raw === "string" ? raw : "";
}

function toSymbolRefItem(raw: unknown): SymbolRefItem | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	const name = strField(obj, "name");
	if (!name) return null;
	const testRefSite = strField(obj, "testRefSite", "test_ref_site");
	const item: SymbolRefItem = {
		file: strField(obj, "file"),
		line: numField(obj, "line", "line", 1),
		name,
		kind: toSymbolRefKind(obj.kind),
		exported: Boolean(obj.exported),
		prodRefs: numField(obj, "prodRefs", "prod_refs"),
		testRefs: numField(obj, "testRefs", "test_refs"),
		completeness: obj.completeness === "exact" ? "exact" : "open",
	};
	if (testRefSite) item.testRefSite = testRefSite;
	return item;
}

export function normalizeSymbolRefs(raw: unknown): SymbolRefItem[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: SymbolRefItem[] = [];
	for (const entry of raw) {
		const item = toSymbolRefItem(entry);
		if (item) out.push(item);
	}
	return out;
}

function compareScoredFindings(
	a: RuleFinding & { score: number },
	b: RuleFinding & { score: number },
): number {
	if (b.score !== a.score) return b.score - a.score;
	if (a.file !== b.file) return a.file < b.file ? -1 : 1;
	return a.line - b.line;
}

function rankRuleFindings(findings: RuleFinding[]): Array<RuleFinding & { score: number }> {
	return findings
		.map(item => ({ ...item, score: scoreRuleFinding(item) }))
		.sort(compareScoredFindings);
}

export function rankAndCapAdvisories(
	findings: RuleFinding[],
	options?: AdvisoryDisplayOptions,
): { shown: Array<RuleFinding & { score: number }>; omitted: number } {
	const minScore = options?.advisoryMinScore ?? 50;
	const maxItems = options?.advisoryMaxItems ?? 5;
	const shown = rankRuleFindings(findings)
		.filter(item => item.score >= minScore)
		.slice(0, maxItems);
	return { shown, omitted: findings.length - shown.length };
}

export function emptyQualityReport(): QualityReport {
	return makeQualityReport({
		productionLines: 0,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [],
	});
}

export function makeQualityReport(input: QualityReportInput): QualityReport {
	const functions = input.functions;
	const totalCognitive = functions.reduce((sum, fn) => sum + fn.cognitive, 0);
	const totalCyclomatic = functions.reduce((sum, fn) => sum + fn.cyclomatic, 0);
	let maxCyclomatic = 0;
	let maxCognitive = 0;
	let passThroughCount = 0;
	let hotspotCount = 0;
	for (const fn of functions) {
		if (fn.cyclomatic > maxCyclomatic) maxCyclomatic = fn.cyclomatic;
		if (fn.cognitive > maxCognitive) maxCognitive = fn.cognitive;
		if (fn.passThrough) passThroughCount++;
		if (isComplexityHotspot(fn)) hotspotCount++;
	}
	return {
		metadata: input.metadata,
		fileStats: input.fileStats,
		...(input.prodTypes !== undefined ? { prodTypes: input.prodTypes } : {}),
		...(input.symbolRefs !== undefined ? { symbolRefs: input.symbolRefs } : {}),
		summary: {
			productionLines: input.productionLines,
			totalCognitive,
			totalCyclomatic,
			funcCount: functions.length,
			maxCyclomatic,
			maxCognitive,
			passThroughCount,
			singleUseCount: input.singleUse.length,
			spacedSubtestCount: input.spacedSubtests.length,
			suppressionCount: input.suppressions.length,
			testSkipCount: input.testSkips.length,
			deadPrivateCount: input.deadPrivate.length,
			hotspotCount,
		},
		functions,
		testFunctions: input.testFunctions ?? [],
		singleUse: input.singleUse,
		spacedSubtests: input.spacedSubtests,
		suppressions: input.suppressions,
		testSkips: input.testSkips,
		deadPrivate: input.deadPrivate,
		ruleFindings: input.ruleFindings,
	};
}

export function parseGateMode(raw: string): GateMode | null {
	const norm = raw.trim().toLowerCase();
	if (norm === "advisory" || norm === "strict" || norm === "refactor" || norm === "off") {
		return norm;
	}
	return null;
}

export function shouldBlock(mode: GateMode, findings: GateFinding[]): boolean {
	if (mode === "off" || mode === "advisory" || findings.length === 0) return false;
	if (mode === "refactor") return findings.some(f => f.severity !== "advisory");
	return findings.some(f => f.severity === "universal");
}

function defaultTopologyOptions(
	before: QualityReport,
	after: QualityReport,
	explicit?: TopologyOptions,
): TopologyOptions {
	if (explicit?.slicingBudget) return explicit;
	const cogDelta = after.summary.totalCognitive - before.summary.totalCognitive;
	const cycDelta = after.summary.totalCyclomatic - before.summary.totalCyclomatic;
	const hotspotDelta = after.summary.hotspotCount - before.summary.hotspotCount;
	return {
		baseHotspots: explicit?.baseHotspots ?? before.summary.hotspotCount,
		slicingBudget: {
			cycDelta,
			cogDelta,
			hotspotDelta,
			hardMax: maxRefactorCyclomaticDelta(cogDelta, hotspotDelta),
			softMax: softRefactorCyclomaticDelta(cogDelta),
		},
	};
}

function promoteNewHelperModeParams(addedFuncs: FunctionMetric[], findings: RuleFinding[]): RuleFinding[] {
	const newUnexported = collectFunctionSymbols(addedFuncs.filter(fn => !fn.exported));
	if (newUnexported.size === 0) return findings;
	return findings.map(rf => {
		const baseSym = rf.symbol?.split(":")[0] ?? "";
		return rf.rule === "mode-param" && rf.severity === "advisory" && baseSym && newUnexported.has(baseSym)
			? { ...rf, severity: "error" }
			: rf;
	});
}

function promoteRefactorEagerErrorArgs(addedFuncs: FunctionMetric[], findings: RuleFinding[]): RuleFinding[] {
	const newSymbols = collectFunctionSymbols(addedFuncs);
	if (newSymbols.size === 0) return findings;
	return findings.map(rf => {
		const baseSym = rf.symbol?.split(":")[0] ?? "";
		return rf.rule === "eager-error-arg" && rf.severity === "commit-hint" && baseSym && newSymbols.has(baseSym)
			? { ...rf, severity: "advisory" }
			: rf;
	});
}

function exceedsGuardFunctionLimits(fn: FunctionMetric): boolean {
	return fn.cyclomatic > GUARD_MAX_CYCLOMATIC || fn.cognitive > GUARD_MAX_COGNITIVE;
}

function isSevereIncompleteHotspot(before: FunctionMetric, after: FunctionMetric): boolean {
	if (after.cyclomatic >= 14 || after.cognitive >= 20) return true;
	return after.cyclomatic >= before.cyclomatic && after.cognitive >= before.cognitive;
}

function formatBlockingHotspotMessage(before: FunctionMetric, after: FunctionMetric): string {
	const unreduced = after.cyclomatic >= before.cyclomatic && after.cognitive >= before.cognitive;
	if (unreduced) {
		return `edited function ${after.name} modified body without reducing complexity (cyc ${before.cyclomatic}->${after.cyclomatic}, cog ${before.cognitive}->${after.cognitive}) while above guard limits (max cyc<=10, cog<=15); unify shared branches and flatten ${after.name} to cyc<=10, cog<=15`;
	}
	return `edited function ${after.name} (cyc ${before.cyclomatic}->${after.cyclomatic}, cog ${before.cognitive}->${after.cognitive}) still far exceeds guard limits (cyc>=14 or cog>=20; max cyc<=10, cog<=15); unify duplicated branches into one shared helper/method until <= 10/15`;
}

function formatAdvisoryHotspotMessage(before: FunctionMetric, after: FunctionMetric): string {
	return `edited function ${after.name} reduced complexity (cyc ${before.cyclomatic}->${after.cyclomatic}, cog ${before.cognitive}->${after.cognitive}) but still exceeds hotspot limits (max cyc<=10, cog<=15); double-check whether core duplicated branches inside ${after.name} can be unified rather than only extracting leaf helpers`;
}

function collectResidualHotspotFindings(functions: QualityDelta["functions"], cogDelta: number): RuleFinding[] {
	const findings: RuleFinding[] = [];
	for (const { before, after } of functions.changed) {
		if (!hasFunctionBodyChange(before, after) || !exceedsGuardFunctionLimits(before)) continue;
		if (cogDelta < 0 && exceedsGuardFunctionLimits(after) && isSevereIncompleteHotspot(before, after)) {
			findings.push({
				rule: "residual-touched-hotspot",
				file: after.file,
				line: after.line,
				severity: "error",
				source: "quality:residual-touched-hotspot",
				symbol: after.name,
				value: Math.max(after.cyclomatic, after.cognitive),
				message: formatBlockingHotspotMessage(before, after),
			});
			continue;
		}
		const reduced = after.cognitive < before.cognitive || after.cyclomatic < before.cyclomatic;
		if (!reduced || !isComplexityHotspot(after)) continue;
		findings.push({
			rule: "residual-touched-hotspot",
			file: after.file,
			line: after.line,
			severity: "advisory",
			source: "quality:residual-touched-hotspot",
			symbol: after.name,
			value: after.cognitive,
			message: formatAdvisoryHotspotMessage(before, after),
		});
	}
	return findings;
}

function collectBodyModifiedKeys(functions: QualityDelta["functions"]): Set<string> {
	const keys = new Set<string>();
	for (const { before, after } of functions.changed) {
		if (hasFunctionBodyChange(before, after)) keys.add(`${after.file}|${after.name}`);
	}
	return keys;
}

function collectSurvivingReceiverFindings(
	after: QualityReport,
	functions: QualityDelta["functions"],
	existing: RuleFinding[],
	cogDelta: number,
): RuleFinding[] {
	const rules = after.ruleFindings ?? [];
	if (cogDelta >= 0 || rules.length === 0) return [];
	const bodyChanged = collectBodyModifiedKeys(functions);
	if (bodyChanged.size === 0) return [];
	const seen = new Set(existing.map(f => `${f.rule}|${f.file}|${f.symbol ?? ""}`));
	return rules
		.filter(rf => rf.rule === "redundant-receiver-param" && Boolean(rf.symbol))
		.filter(rf => bodyChanged.has(`${rf.file}|${rf.symbol!.split(":")[0]}`) && !seen.has(`${rf.rule}|${rf.file}|${rf.symbol}`))
		.map(rf => ({ ...rf, severity: "error" as const }));
}

export function midEditDeferredDiffFindings(base: QualityReport | null, current: QualityReport): RuleFinding[] {
	if (!base) return [];
	return [
		...collectTestPinnedDeadCodeFindings(base, current),
		...collectLegacyCompatShimFindings(diffFunctions(base.functions, current.functions)),
	];
}

export function diffReports(
	before: QualityReport,
	after: QualityReport,
	options?: AdvisoryDisplayOptions,
): QualityDelta {
	const b = before.summary;
	const a = after.summary;
	const cogDelta = a.totalCognitive - b.totalCognitive;
	const fnDiff = diffFunctions(before.functions, after.functions);
	const topology = defaultTopologyOptions(before, after, options?.topology);
	const newlyIntroduced = filterNewlyIntroducedRules(
		before,
		diffRuleFindings(before.ruleFindings, after.ruleFindings),
		options?.splitFileCognitive,
	);
	const modePromoted = promoteNewHelperModeParams(fnDiff.added, newlyIntroduced);
	const promoted =
		cogDelta < 0 && before.functions.length > 0
			? promoteRefactorEagerErrorArgs(fnDiff.added, modePromoted)
			: modePromoted;
	const removedBaseFindings = diffRuleFindings(after.ruleFindings, before.ruleFindings);
	const enriched = annotateFallbackFindings(before, fnDiff, promoted, removedBaseFindings);
	const rawFindings = [
		...enriched,
		...collectTestPinnedDeadCodeFindings(before, after),
		...collectLegacyCompatShimFindings(fnDiff),
		...collectSurvivingReceiverFindings(after, fnDiff, enriched, cogDelta),
		...collectResidualHotspotFindings(fnDiff, cogDelta),
		...collectTopologyFindings(before, after, topology),
	];
	return {
		delta: {
			production_lines: a.productionLines - b.productionLines,
			total_cognitive: a.totalCognitive - b.totalCognitive,
			total_cyclomatic: a.totalCyclomatic - b.totalCyclomatic,
			pass_through_count: a.passThroughCount - b.passThroughCount,
			single_use_count: a.singleUseCount - b.singleUseCount,
			spaced_subtest_count: a.spacedSubtestCount - b.spacedSubtestCount,
			suppression_count: a.suppressionCount - b.suppressionCount,
			test_skip_count: a.testSkipCount - b.testSkipCount,
			dead_private_count: a.deadPrivateCount - b.deadPrivateCount,
			hotspot_count: a.hotspotCount - b.hotspotCount,
		},
		added_suppressions: diffByFileAndField(before.suppressions, after.suppressions, "text"),
		added_test_skips: diffByFileAndField(before.testSkips, after.testSkips, "text"),
		added_dead_private: diffFileNamedItems(before.deadPrivate, after.deadPrivate),
		added_single_use: diffFileNamedItems(before.singleUse, after.singleUse),
		added_spaced_subtests: diffByFileAndField(before.spacedSubtests, after.spacedSubtests, "name"),
		added_rule_findings: resolveRuleTensions(before, after, rawFindings, topology),
		file_cognitive_growth: diffFileCognitiveGrowth(before.functions, after.functions),
		functions: fnDiff,
	};
}

function exceedsLimit(current: number, previous: number | undefined, limit: number): boolean {
	return current > limit && (previous === undefined || current > previous);
}

function recordFunctionFinding(
	fn: FunctionMetric,
	prev: FunctionMetric | undefined,
	out: { complexity: string[]; params: string[]; wrappers: string[] },
): void {
	const cycBad = exceedsLimit(fn.cyclomatic, prev?.cyclomatic, GUARD_MAX_CYCLOMATIC);
	const cogBad = exceedsLimit(fn.cognitive, prev?.cognitive, GUARD_MAX_COGNITIVE);
	if (cycBad || cogBad) {
		out.complexity.push(`${fn.file}:${fn.line} ${fn.name} (cyc=${fn.cyclomatic}/10, cog=${fn.cognitive}/15)`);
	}
	if (!fn.exported && exceedsLimit(fn.paramCount, prev?.paramCount, GUARD_MAX_PARAMS)) {
		out.params.push(`${fn.file}:${fn.line} ${fn.name} (params=${fn.paramCount}, max ${GUARD_MAX_PARAMS})`);
	}
	if (fn.passThrough && !prev?.passThrough) {
		out.wrappers.push(`${fn.file}:${fn.line} ${fn.name}`);
	}
}

function collectPerFunctionFindings(functions: QualityDelta["functions"]): {
	complexity: string[];
	params: string[];
	wrappers: string[];
} {
	const out = { complexity: [] as string[], params: [] as string[], wrappers: [] as string[] };
	const removedByName = new Map<string, FunctionMetric[]>();
	for (const fn of functions.removed) {
		const list = removedByName.get(fn.name) ?? [];
		list.push(fn);
		removedByName.set(fn.name, list);
	}
	for (const fn of functions.added) {
		const movedPrev = removedByName.get(fn.name)?.shift();
		recordFunctionFinding(fn, movedPrev, out);
	}
	for (const change of functions.changed) recordFunctionFinding(change.after, change.before, out);
	return out;
}

export function evaluateGateDelta(
	pkg: string,
	diff: QualityDelta,
	options?: AdvisoryDisplayOptions,
): GateFinding[] {
	const findings: GateFinding[] = [];
	const fnIssues = collectPerFunctionFindings(diff.functions);
	if (fnIssues.complexity.length > 0) {
		findings.push({ pkg, severity: "universal", category: "complexity", message: `+${fnIssues.complexity.length} complexity hotspot(s) exceeding limits (cyc>10 or cog>15)`, details: fnIssues.complexity });
	}
	if (fnIssues.params.length > 0) {
		findings.push({ pkg, severity: "universal", category: "params", message: `+${fnIssues.params.length} unexported function(s) exceed param limit (max ${GUARD_MAX_PARAMS})`, details: fnIssues.params });
	}
	if (fnIssues.wrappers.length > 0) {
		findings.push({ pkg, severity: "universal", category: "pass-through", message: `+${fnIssues.wrappers.length} pass-through wrapper(s)`, details: fnIssues.wrappers });
	}
	if (diff.added_single_use.length > 0) {
		findings.push({ pkg, severity: "universal", category: "single-use", message: `+${diff.added_single_use.length} single-use parameter-bag type(s)`, details: diff.added_single_use.map(item => `${item.file}:${item.line} ${item.name} (refs=${item.refs})`) });
	}
	if (diff.added_spaced_subtests.length > 0) {
		findings.push({ pkg, severity: "universal", category: "spaced-subtest", message: `+${diff.added_spaced_subtests.length} spaced subtest(s)`, details: diff.added_spaced_subtests.map(item => `${item.file}:${item.line} ${JSON.stringify(item.name)}`) });
	}
	if (diff.added_suppressions.length > 0) {
		findings.push({ pkg, severity: "universal", category: "suppression", message: `+${diff.added_suppressions.length} new suppression directive(s)`, details: diff.added_suppressions.map(item => `${item.file}:${item.line} ${item.text}${item.source ? ` [${item.source}]` : ""}`) });
	}
	if (diff.added_test_skips.length > 0) {
		findings.push({ pkg, severity: "universal", category: "test-skip", message: `+${diff.added_test_skips.length} new test skip(s)`, details: diff.added_test_skips.map(item => `${item.file}:${item.line} ${item.text}${item.source ? ` [${item.source}]` : ""}`) });
	}
	if (diff.added_dead_private.length > 0) {
		const names = diff.added_dead_private.map(s => s.name).join(", ");
		findings.push({ pkg, severity: "universal", category: "dead-private", message: `unused private function(s): ${names}`, details: diff.added_dead_private.map(item => `${item.file}:${item.line} ${item.name}`) });
	}
	findings.push(...collectRuleGateFindings(pkg, diff, options));
	return findings;
}

function formatRuleDetails(items: Array<RuleFinding & { score: number }>): string[] {
	return items.map(
		item => `${item.file}:${item.line} [${item.score}%] ${item.rule}: ${item.message}${item.source ? ` [${item.source}]` : ""}`,
	);
}

function collectRuleGateFindings(
	pkg: string,
	diff: QualityDelta,
	options?: AdvisoryDisplayOptions,
): GateFinding[] {
	const findings: GateFinding[] = [];
	const added = diff.added_rule_findings;
	const redRules = rankRuleFindings(
		added.filter(item => item.severity !== "advisory" && item.severity !== "commit-hint"),
	);
	if (redRules.length > 0) {
		const rules = [...new Set(redRules.map(f => f.rule))].sort().join(", ");
		findings.push({
			pkg,
			severity: "universal",
			category: "rule",
			message: `+${redRules.length} new rule finding(s) (${rules})`,
			details: formatRuleDetails(redRules),
		});
	}
	const amberRules = clusterAdvisoryDupFindings(added.filter(item => item.severity === "advisory"));
	if (amberRules.length > 0) {
		const { shown, omitted } = rankAndCapAdvisories(amberRules, options);
		if (shown.length > 0) {
			const rules = [...new Set(shown.map(f => f.rule))].sort().join(", ");
			const details = formatRuleDetails(shown);
			if (omitted > 0) details.push(`(+${omitted} lower-priority advisories omitted)`);
			findings.push({
				pkg,
				severity: "advisory",
				category: "rule-advisory",
				message: `+${amberRules.length} near-limit advisory finding(s) (${rules})`,
				details,
			});
		}
	}
	const growthRules = fileComplexityGrowthFindings(
		diff.file_cognitive_growth ?? [],
		options?.maxFileCognitive ?? DEFAULT_MAX_FILE_COGNITIVE,
	);
	if (growthRules.length > 0) {
		findings.push({
			pkg,
			severity: "advisory",
			category: "file-complexity-growth",
			message: `+${growthRules.length} file complexity growth advisory(s)`,
			details: formatRuleDetails(rankRuleFindings(growthRules)),
		});
	}
	return findings;
}

function fileComplexityGrowthFindings(
	growth: QualityDelta["file_cognitive_growth"],
	maxFileCognitive: number,
): RuleFinding[] {
	const findings: RuleFinding[] = [];
	for (const entry of growth) {
		const delta = entry.after - entry.before;
		if (entry.after <= maxFileCognitive || delta < FILE_GROWTH_MIN_DELTA) continue;
		findings.push({
			rule: "file-complexity-growth",
			file: entry.file,
			line: 1,
			severity: "advisory",
			symbol: entry.file,
			value: delta,
			message: `file ${entry.file} grew by +${delta} cognitive complexity (${entry.before} -> ${entry.after}, ceiling ${maxFileCognitive}); extract a cohesive type or subsystem (>= 12 cognitive)`,
		});
	}
	return findings;
}

type AdvisoryDupKind = "struct" | "function";

interface AdvisoryDupEndpoint {
	key: string;
	label: string;
}

interface AdvisoryDupEdge {
	item: RuleFinding;
	a: AdvisoryDupEndpoint;
	b: AdvisoryDupEndpoint;
}

const DUP_ENDPOINT_RE = /([A-Za-z0-9_.$]+)\s+\(([^()\s]+)\)/g;

function extractDupFiles(message: string, a: string, b: string, fallback: string): [string, string] {
	let fileA = "";
	let fileB = "";
	for (const match of message.matchAll(DUP_ENDPOINT_RE)) {
		const name = match[1];
		const file = match[2];
		if (name === a && !fileA) {
			fileA = file;
		} else if (name === b && !fileB) {
			fileB = file;
		}
	}
	return [fileA || fallback, fileB || fallback];
}

function parseAdvisoryDupPair(item: RuleFinding): { kind: AdvisoryDupKind; edge: AdvisoryDupEdge } | null {
	if (item.rule !== "dup-code" || item.severity !== "advisory") return null;
	if (!item.symbol?.startsWith("pair:")) return null;
	const parts = item.symbol.slice(5).split("|");
	if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
	const [nameA, nameB] = parts;
	const [fileA, fileB] = extractDupFiles(item.message, nameA, nameB, item.file);
	const isStruct = item.source?.endsWith(":similar-struct") || item.source?.endsWith(":duplicate-struct");
	return {
		kind: isStruct ? "struct" : "function",
		edge: {
			item,
			a: { key: `${fileA}:${nameA}`, label: `${nameA} (${fileA})` },
			b: { key: `${fileB}:${nameB}`, label: `${nameB} (${fileB})` },
		},
	};
}

function addUndirectedEdge(adj: Map<string, Set<string>>, a: string, b: string): void {
	let setA = adj.get(a);
	if (!setA) {
		setA = new Set();
		adj.set(a, setA);
	}
	setA.add(b);
	let setB = adj.get(b);
	if (!setB) {
		setB = new Set();
		adj.set(b, setB);
	}
	setB.add(a);
}

function collectComponent(start: string, adj: Map<string, Set<string>>, visited: Set<string>): string[] {
	const nodes: string[] = [];
	const queue = [start];
	visited.add(start);
	while (queue.length > 0) {
		const cur = queue.shift()!;
		nodes.push(cur);
		for (const next of adj.get(cur) ?? []) {
			if (!visited.has(next)) {
				visited.add(next);
				queue.push(next);
			}
		}
	}
	return nodes.sort();
}

function clusterDupKind(edges: AdvisoryDupEdge[], kind: AdvisoryDupKind): RuleFinding[] {
	const adj = new Map<string, Set<string>>();
	const labels = new Map<string, string>();
	for (const edge of edges) {
		addUndirectedEdge(adj, edge.a.key, edge.b.key);
		labels.set(edge.a.key, edge.a.label);
		labels.set(edge.b.key, edge.b.label);
	}
	const out: RuleFinding[] = [];
	const visited = new Set<string>();
	const noun = kind === "struct" ? "structs" : "functions";
	for (const node of adj.keys()) {
		if (visited.has(node)) continue;
		const members = collectComponent(node, adj, visited);
		const memberSet = new Set(members);
		const group = edges.filter(e => memberSet.has(e.a.key)).map(e => e.item);
		if (members.length < 3) {
			out.push(...group);
			continue;
		}
		const formatted = members.map(k => labels.get(k) ?? k).sort();
		out.push({
			...group[0],
			message: `${members.length} ${noun} share duplicated pattern: ${formatted.join(", ")}`,
			symbol: `cluster:${members.join("|")}`,
			value: members.length,
		});
	}
	return out;
}

export function clusterAdvisoryDupFindings(findings: RuleFinding[]): RuleFinding[] {
	const out: RuleFinding[] = [];
	const byKind: Record<AdvisoryDupKind, AdvisoryDupEdge[]> = { function: [], struct: [] };
	for (const item of findings) {
		const parsed = parseAdvisoryDupPair(item);
		if (!parsed) {
			out.push(item);
			continue;
		}
		byKind[parsed.kind].push(parsed.edge);
	}
	if (byKind.function.length === 0 && byKind.struct.length === 0) return findings;
	out.push(...clusterDupKind(byKind.function, "function"));
	out.push(...clusterDupKind(byKind.struct, "struct"));
	return out;
}

export function maxRefactorCyclomaticDelta(totalCogDelta: number, hotspotDelta = 0): number {
	const base = Math.max(14, Math.ceil(Math.abs(Math.min(0, totalCogDelta)) * 0.5));
	const extraHotspots = Math.min(3, Math.max(0, -hotspotDelta - 3));
	return base + extraHotspots * 4;
}

export function softRefactorCyclomaticDelta(totalCogDelta: number): number {
	return Math.max(10, Math.ceil(Math.abs(Math.min(0, totalCogDelta)) * 0.35));
}

export function evaluateCombinedRefactorDelta(
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): GateFinding[] {
	if (reports.length === 0) return [];
	let totalCog = 0;
	let totalCyc = 0;
	let totalHotspots = 0;
	for (const { diff } of reports) {
		totalCog += diff.delta.total_cognitive;
		totalCyc += diff.delta.total_cyclomatic;
		totalHotspots += diff.delta.hotspot_count;
	}
	const label = reports.length === 1 ? reports[0].pkg : `combined (${reports.length} pkgs)`;
	const findings: GateFinding[] = [];
	if (totalCog > REFACTOR_MAX_COGNITIVE_DELTA) {
		findings.push({
			pkg: label,
			severity: "refactor",
			message: `total_cognitive grew (+${totalCog}, max +${REFACTOR_MAX_COGNITIVE_DELTA})`,
			details: reports
				.filter(({ diff }) => diff.delta.total_cognitive > 0)
				.map(({ pkg, diff }) => `${pkg}: +${diff.delta.total_cognitive} cognitive-complexity point(s)`),
		});
	}
	const slicing = evaluateSlicingFinding(label, totalCog, totalCyc, totalHotspots, reports);
	if (slicing) findings.push(slicing);
	return findings;
}

function evaluateLeafSlicingFinding(
	label: string,
	totalCyc: number,
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): GateFinding | null {
	if (totalCyc <= 10) return null;
	const leafFindings = reports.flatMap(({ diff }) =>
		diff.added_rule_findings.filter(f => f.rule === "single-caller-leaf"),
	);
	if (leafFindings.length < 5) return null;
	const details = leafFindings
		.slice(0, 8)
		.map(f => `${f.file}:${f.line} ${f.symbol || f.rule}: ${f.message}`);
	return {
		pkg: label,
		severity: "universal",
		category: "slicing",
		message: `micro-helper slicing: total_cyclomatic grew +${totalCyc} with ${leafFindings.length} new single-caller leaf helpers (max +10 cyc when >= 5 single-caller leaves are extracted; Allow-Slicing trailer cannot bypass — inline single-caller leaves or unify duplicate branches across callers)`,
		details,
	};
}

function evaluateSlicingFinding(
	label: string,
	totalCog: number,
	totalCyc: number,
	totalHotspots: number,
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): GateFinding | null {
	if (totalCog >= 0) return null;
	const leafBlock = evaluateLeafSlicingFinding(label, totalCyc, reports);
	if (leafBlock) return leafBlock;
	const hardMax = maxRefactorCyclomaticDelta(totalCog, totalHotspots);
	if (totalCyc <= hardMax) return null;
	const excess = totalCyc - hardMax;
	const added = reports.flatMap(({ diff }) => diff.functions.added);
	added.sort(
		(a, b) =>
			a.cyclomatic - b.cyclomatic ||
			(a.lines ?? Number.MAX_SAFE_INTEGER) - (b.lines ?? Number.MAX_SAFE_INTEGER),
	);
	const details = added.slice(0, 8).map(formatSlicingCandidate);
	return {
		pkg: label,
		severity: "universal",
		category: "slicing",
		message: `micro-helper slicing: total_cyclomatic grew +${totalCyc} (hard max +${hardMax} when total_cognitive drops ${totalCog}; every extracted function adds +1 base cyc and Allow-Slicing trailer cannot bypass — merge parallel structs/methods across sibling files into ONE shared struct/helper and combine pairs of small cyc<=4 step helpers into cohesive cyc<=9/cog<=14 helpers [each merged pair saves -2 total_cyc and lowers entrypoint cyc] to cut >= ${excess} cyclomatic points)`,
		...(details.length > 0 ? { details } : {}),
	};
}

function formatSlicingCandidate(fn: FunctionMetric): string {
	const callerAdd = Math.max(0, fn.cyclomatic - 1);
	const sizePart = fn.lines !== undefined ? `, ${fn.lines} lines` : "";
	if (callerAdd === 0) {
		return `${fn.file}:${fn.line} ${fn.name} (+${fn.cyclomatic} cyc${sizePart}; 0-branch wrapper — inline into caller to save -1 total_cyc with +0 caller cyc)`;
	}
	return `${fn.file}:${fn.line} ${fn.name} (+${fn.cyclomatic} cyc${sizePart}; combine with an adjacent step helper into one cyc<=9/cog<=14 helper to save -1..-2 total_cyc without raising entrypoint cyc [inlining adds +${callerAdd} cyc to caller])`;
}

export function midEditDeferredBagNames(base: QualityReport | null, current: QualityReport): string[] {
	const baseSingle = new Set((base?.singleUse ?? []).map(s => s.name));
	const names = new Set<string>();
	for (const item of current.singleUse) {
		if (!baseSingle.has(item.name)) names.add(item.name);
	}
	const curBags = (current.ruleFindings ?? []).filter(
		item => item.severity !== "advisory" && item.severity !== "commit-hint" && isMidEditDeferredBagRule(item),
	);
	const baseBags = (base?.ruleFindings ?? []).filter(
		item => item.severity !== "advisory" && item.severity !== "commit-hint" && isMidEditDeferredBagRule(item),
	);
	for (const item of filterNewlyIntroducedRules(base, diffRuleFindings(baseBags, curBags))) {
		if (item.symbol) names.add(item.symbol);
	}
	return [...names];
}

export function midEditDeferredRuleNames(
	base: QualityReport | null,
	current: QualityReport,
	rule: string,
): string[] {
	const curItems = (current.ruleFindings ?? []).filter(
		item => item.severity !== "advisory" && item.severity !== "commit-hint" && item.rule === rule,
	);
	const baseItems = (base?.ruleFindings ?? []).filter(
		item => item.severity !== "advisory" && item.severity !== "commit-hint" && item.rule === rule,
	);
	const names = new Set<string>();
	for (const item of filterNewlyIntroducedRules(base, diffRuleFindings(baseItems, curItems))) {
		names.add(item.symbol || `${item.file}:${item.line}`);
	}
	return [...names];
}

export function guardViolations(
	base: QualityReport | null,
	current: QualityReport,
	isTestFile: boolean,
	topology?: TopologyOptions,
): string[] {
	const violations: string[] = [];
	if (!isTestFile) {
		violations.push(...productionViolations(base, current, topology));
	}
	const addedFuncs = diffFunctions(base?.functions ?? [], current.functions).added;
	const promotedCur = promoteNewHelperModeParams(addedFuncs, current.ruleFindings ?? []);
	const currentRed = promotedCur.filter(
		item => item.severity !== "advisory" && item.severity !== "commit-hint" && !isMidEditSuppressedRule(item),
	);
	const baseRed = (base?.ruleFindings ?? []).filter(item => item.severity !== "advisory" && item.severity !== "commit-hint");
	const topoRed = isTestFile
		? []
		: collectTopologyFindings(base, current, topology).filter(item => item.severity === "error");
	const addedRed = resolveRuleTensions(
		base,
		current,
		[...filterNewlyIntroducedRules(base, diffRuleFindings(baseRed, currentRed)), ...topoRed],
		topology,
	);
	violations.push(
		...formatRuleDetails(rankRuleFindings(addedRed)),
		...countKeyViolations(current.suppressions, countByText(base?.suppressions ?? []), hit => hit.text, hit => `${hit.file}:${hit.line} new suppression (${hit.text})${hit.source ? ` [${hit.source}]` : ""}`),
		...countKeyViolations(current.testSkips, countByText(base?.testSkips ?? []), hit => hit.text, hit => `${hit.file}:${hit.line} new test skip (${hit.text})${hit.source ? ` [${hit.source}]` : ""}`),
		...countKeyViolations(current.spacedSubtests, countByName(base?.spacedSubtests ?? []), s => s.name, s => `${s.file}:${s.line} spaced subtest ${JSON.stringify(s.name)}`),
	);
	return violations;
}

function midEditSlicingAdvisory(base: QualityReport | null, current: QualityReport): string | null {
	if (base === null) return null;
	const cogDelta = current.summary.totalCognitive - base.summary.totalCognitive;
	const cycDelta = current.summary.totalCyclomatic - base.summary.totalCyclomatic;
	if (cogDelta > -8 || cycDelta < 5) return null;
	return `slicing-warning: total_cyclomatic grew +${cycDelta} while total_cognitive dropped ${cogDelta}; avoid micro-helper slicing (inline single-caller leaf helpers or unify duplicate branches instead)`;
}

export function guardAdvisories(
	base: QualityReport | null,
	current: QualityReport,
	options?: AdvisoryDisplayOptions,
): string[] {
	const currentAmber = (current.ruleFindings ?? []).filter(item => item.severity === "advisory");
	const baseAmber = (base?.ruleFindings ?? []).filter(item => item.severity === "advisory");
	const addedAmber = filterNewlyIntroducedRules(base, diffRuleFindings(baseAmber, currentAmber), options?.splitFileCognitive);
	if (base !== null) {
		addedAmber.push(
			...collectResidualHotspotFindings(diffFunctions(base.functions, current.functions)),
			...collectTopologyFindings(base, current, options?.topology).filter(item => item.severity === "advisory"),
		);
	}
	const resolvedAmber = resolveRuleTensions(base, current, addedAmber, options?.topology);
	const clustered = clusterAdvisoryDupFindings(resolvedAmber);
	const { shown, omitted } = rankAndCapAdvisories(clustered, options);
	const lines = shown.map(hit => `${hit.file}:${hit.line} [${hit.score}%] ${hit.rule}: ${hit.message}`);
	if (omitted > 0) lines.push(`(+${omitted} lower-priority advisories omitted)`);
	const slicingWarn = midEditSlicingAdvisory(base, current);
	if (slicingWarn) lines.push(slicingWarn);
	return lines;
}

function productionViolations(
	base: QualityReport | null,
	current: QualityReport,
	topology?: TopologyOptions,
): string[] {
	const diff = diffFunctions(base?.functions ?? [], current.functions);
	const pairs: Array<{ after: FunctionMetric; before?: FunctionMetric }> = [
		...diff.added.map(after => ({ after })),
		...diff.changed,
	].sort((a, b) => a.after.line - b.after.line);
	const paramAdvice = resolveParamViolationAdvice(base, current, topology);
	return pairs.flatMap(pair => metricViolations(pair.after, pair.before, paramAdvice));
}

function metricViolations(
	fn: FunctionMetric,
	prev: FunctionMetric | undefined,
	paramAdvice: string,
): string[] {
	const violations: string[] = [];
	if (complexityExceeded(fn, prev)) {
		violations.push(`${fn.file}:${fn.line} ${fn.name} (cyc=${fn.cyclomatic}, cog=${fn.cognitive})`);
	}
	if (fn.passThrough && !prev?.passThrough) {
		violations.push(`${fn.file}:${fn.line} ${fn.name} (pass-through wrapper)`);
	}
	if (paramsExceeded(fn, prev)) {
		violations.push(`${fn.file}:${fn.line} ${fn.name} (params=${fn.paramCount}, max 6; ${paramAdvice})`);
	}
	return violations;
}

function complexityExceeded(fn: FunctionMetric, prev: FunctionMetric | undefined): boolean {
	return (
		exceedsLimit(fn.cyclomatic, prev?.cyclomatic, GUARD_MAX_CYCLOMATIC) ||
		exceedsLimit(fn.cognitive, prev?.cognitive, GUARD_MAX_COGNITIVE)
	);
}

function paramsExceeded(fn: FunctionMetric, prev: FunctionMetric | undefined): boolean {
	return !fn.exported && exceedsLimit(fn.paramCount, prev?.paramCount, GUARD_MAX_PARAMS);
}


function countKeyViolations<T>(
	items: T[],
	baseCounts: Map<string, number>,
	keyOf: (item: T) => string,
	format: (item: T) => string,
): string[] {
	const violations: string[] = [];
	const seen = new Map<string, number>();
	for (const item of items) {
		const key = keyOf(item);
		const count = (seen.get(key) ?? 0) + 1;
		seen.set(key, count);
		if (count > (baseCounts.get(key) ?? 0)) violations.push(format(item));
	}
	return violations;
}

export function formatFindings(findings: GateFinding[]): string {
	return findings.flatMap(f => {
		const lines = [`- [${f.severity}] ${f.pkg}: ${f.message}`];
		for (const detail of f.details ?? []) lines.push(`  - ${detail}`);
		return lines;
	}).join("\n");
}

export function isAdvisoryCategory(category: string): boolean {
	return [
		"complexity",
		"pass-through",
		"single-use",
		"spaced-subtest",
		"suppression",
		"test-skip",
		"dead-private",
		"rule",
		"file-complexity-growth",
	].includes(category);
}

function diffFileCognitiveGrowth(
	before: FunctionMetric[],
	after: FunctionMetric[],
): QualityDelta["file_cognitive_growth"] {
	const totals = new Map<string, { before: number; after: number }>();
	for (const fn of before) {
		const entry = totals.get(fn.file) ?? { before: 0, after: 0 };
		entry.before += fn.cognitive;
		totals.set(fn.file, entry);
	}
	for (const fn of after) {
		const entry = totals.get(fn.file);
		if (entry) entry.after += fn.cognitive;
	}
	return [...totals.entries()]
		.filter(([, v]) => v.before > 0 && v.after > v.before)
		.map(([file, v]) => ({ file, before: v.before, after: v.after }))
		.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

function diffByFileAndField<T extends { file: string }, K extends keyof T>(
	before: T[],
	after: T[],
	field: K,
): T[] {
	const counts = new Map<string, number>();
	for (const item of before) {
		const key = `${item.file}|${String(item[field])}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const added: T[] = [];
	for (const item of after) {
		const key = `${item.file}|${String(item[field])}`;
		const remaining = counts.get(key) ?? 0;
		if (remaining > 0) {
			counts.set(key, remaining - 1);
			continue;
		}
		added.push(item);
	}
	return added;
}

function diffFileNamedItems<T extends { file: string; name: string }>(before: T[], after: T[]): T[] {
	const prev = new Set(before.map(item => `${item.file}:${item.name}`));
	return after.filter(item => !prev.has(`${item.file}:${item.name}`));
}

function ruleFindingKey(item: RuleFinding): string {
	if (item.rule === "dup-code" && item.symbol) return `${item.rule}|${item.symbol}`;
	if (item.symbol) return `${item.file}|${item.rule}|${item.symbol}`;
	return `${item.file}|${item.rule}|${item.message}`;
}

function collectAdvisoryRules(
	input: RuleFinding[] | Array<{ pkg: string; diff: QualityDelta }>,
): Array<{ pkg?: string; item: RuleFinding }> {
	const entries: Array<{ pkg?: string; item: RuleFinding }> = [];
	for (const elem of input) {
		if ("diff" in elem) {
			for (const item of elem.diff.added_rule_findings) {
				if (item.severity === "advisory") entries.push({ pkg: elem.pkg, item });
			}
		} else if (elem.severity === "advisory") {
			entries.push({ item: elem });
		}
	}
	return entries;
}

function prefixPkgPath(pkg: string | undefined, file: string): string {
	if (!pkg || pkg === "." || file.startsWith(`${pkg}/`)) return file;
	return `${pkg}/${file}`;
}

function collectAdvisoryRelPaths(pkg: string | undefined, item: RuleFinding): string[] {
	const paths = new Set<string>();
	if (item.file) paths.add(prefixPkgPath(pkg, item.file));
	if (item.spanA?.file) paths.add(prefixPkgPath(pkg, item.spanA.file));
	if (item.spanB?.file) paths.add(prefixPkgPath(pkg, item.spanB.file));
	return [...paths].sort();
}

export function extractHighConfidenceAdvisories(
	reportsOrFindings: RuleFinding[] | Array<{ pkg: string; diff: QualityDelta }>,
	minScore = 80,
): ScoredAdvisoryItem[] {
	const out: ScoredAdvisoryItem[] = [];
	const seen = new Set<string>();
	for (const { pkg, item } of collectAdvisoryRules(reportsOrFindings)) {
		const score = scoreRuleFinding(item);
		if (score < minScore) continue;
		const key = `${item.rule}|${item.symbol || `${item.file}:${item.line}`}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const prefix = pkg ? `[${pkg}] ` : "";
		const relPaths = collectAdvisoryRelPaths(pkg, item);
		out.push({
			key,
			score,
			line: `  - ${prefix}${item.file}:${item.line} [${score}%] ${item.rule}: ${item.message}`,
			relPaths,
		});
	}
	return out.sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const TEST_PAIR_RULE_PREFIXES: Record<string, string> = {
	"redundant-layer-test": "layer-test:",
	"duplicate-test-matrix": "test-matrix:",
};

function summarizeBaseFiles(before: QualityReport): Map<string, FileBudgetStat> {
	const stats = new Map<string, FileBudgetStat>();
	for (const fn of before.functions) {
		const prev = stats.get(fn.file) ?? { lines: 0, cognitive: 0 };
		stats.set(fn.file, { lines: prev.lines, cognitive: prev.cognitive + fn.cognitive });
	}
	for (const [file, fs] of Object.entries(before.fileStats ?? {})) {
		const prev = stats.get(file);
		stats.set(file, {
			lines: fs.lines,
			cognitive: Math.max(fs.cognitive, prev?.cognitive ?? 0),
		});
	}
	return stats;
}

function allCalmCallersExceededBaseBudget(
	message: string,
	stats: Map<string, FileBudgetStat>,
	splitBudget: number,
): boolean {
	const match = CALLER_FILES_RE.exec(message);
	if (!match) return false;
	const files = match[1].split(",").map(s => s.trim()).filter(Boolean);
	if (files.length === 0) return false;
	return files.every(file => {
		const st = stats.get(file);
		return Boolean(st && (st.cognitive >= splitBudget || st.lines >= SPLIT_FILE_MAX_LINES));
	});
}

function isNewlyIntroducedRule(
	item: RuleFinding,
	baseProdFiles: Set<string>,
	baseTests: Set<string>,
	baseStats: Map<string, FileBudgetStat>,
	splitBudget: number,
): boolean {
	if (item.rule === "fragment-file") {
		return !baseProdFiles.has(item.file);
	}
	if (item.rule === "premature-file-split") {
		return !baseProdFiles.has(item.file) && !allCalmCallersExceededBaseBudget(item.message, baseStats, splitBudget);
	}
	const prefix = TEST_PAIR_RULE_PREFIXES[item.rule];
	if (!prefix || !item.symbol?.startsWith(prefix)) return true;
	const [lhs, rhs] = item.symbol.slice(prefix.length).split("|");
	if (!lhs || !rhs || baseTests.has(lhs)) return false;
	if (item.rule === "redundant-layer-test") {
		return rhs.split(",").some(anc => Boolean(anc) && !baseTests.has(anc));
	}
	return !baseTests.has(rhs);
}

function filterNewlyIntroducedRules(
	before: QualityReport | null,
	added: RuleFinding[],
	splitFileCognitive = DEFAULT_SPLIT_FILE_COGNITIVE,
): RuleFinding[] {
	const baseTestList = before?.testFunctions ?? [];
	const hasFileStats = before?.fileStats !== undefined && Object.keys(before.fileStats).length > 0;
	if (!before || (before.functions.length === 0 && baseTestList.length === 0 && !hasFileStats)) {
		return added;
	}
	const baseProdFiles = new Set([
		...before.functions.map(fn => fn.file),
		...Object.keys(before.fileStats ?? {}),
	]);
	const baseTests = new Set(baseTestList.map(t => `${t.file}:${t.name}`));
	const baseStats = summarizeBaseFiles(before);
	return added.filter(item => isNewlyIntroducedRule(item, baseProdFiles, baseTests, baseStats, splitFileCognitive));
}

export function partitionBaselineRuleFindings(
	before: RuleFinding[],
	after: RuleFinding[],
): { matchedBaseline: RuleFinding[]; newlyAdded: RuleFinding[] } {
	const baseValues = new Map<string, number[]>();
	for (const item of before) {
		const key = ruleFindingKey(item);
		const list = baseValues.get(key) ?? [];
		list.push(item.value ?? 0);
		baseValues.set(key, list);
	}
	for (const list of baseValues.values()) list.sort((a, b) => b - a);
	const orderedAfter = [...after].sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
	const matchedBaseline: RuleFinding[] = [];
	const newlyAdded: RuleFinding[] = [];
	for (const item of orderedAfter) {
		const list = baseValues.get(ruleFindingKey(item));
		if (list?.length && (item.value ?? 0) <= list[0]) {
			list.shift();
			matchedBaseline.push(item);
			continue;
		}
		newlyAdded.push(item);
	}
	return { matchedBaseline, newlyAdded };
}

function diffRuleFindings(before: RuleFinding[], after: RuleFinding[]): RuleFinding[] {
	return partitionBaselineRuleFindings(before, after).newlyAdded;
}


export function hasFunctionBodyChange(prev: FunctionMetric, fn: FunctionMetric): boolean {
	return (
		!sameFunctionMetrics(prev, fn) ||
		prev.lines !== fn.lines ||
		prev.callees !== fn.callees ||
		prev.closures !== fn.closures ||
		prev.maxDepth !== fn.maxDepth ||
		prev.maxNestingDepth !== fn.maxNestingDepth
	);
}

function sameFunctionMetrics(a: FunctionMetric, b: FunctionMetric): boolean {
	return (
		a.cyclomatic === b.cyclomatic &&
		a.cognitive === b.cognitive &&
		a.paramCount === b.paramCount &&
		a.passThrough === b.passThrough &&
		a.exported === b.exported
	);
}

function matchExactFunctions(
	beforeLists: Map<string, FunctionMetric[]>,
	after: FunctionMetric[],
): { unmatched: FunctionMetric[]; changed: FunctionChange[] } {
	const unmatched: FunctionMetric[] = [];
	const changed: FunctionChange[] = [];
	for (const fn of after) {
		const list = beforeLists.get(functionKey(fn));
		const exactIdx = list ? list.findIndex(prev => sameFunctionMetrics(prev, fn)) : -1;
		if (exactIdx >= 0 && list) {
			const [prev] = list.splice(exactIdx, 1);
			if (prev.line !== fn.line) changed.push({ before: prev, after: fn });
			continue;
		}
		unmatched.push(fn);
	}
	return { unmatched, changed };
}

function diffFunctions(
	before: FunctionMetric[],
	after: FunctionMetric[],
): QualityDelta["functions"] {
	const beforeLists = new Map<string, FunctionMetric[]>();
	for (const fn of before) {
		const key = functionKey(fn);
		const list = beforeLists.get(key) ?? [];
		list.push(fn);
		beforeLists.set(key, list);
	}
	const { unmatched, changed } = matchExactFunctions(beforeLists, after);
	const added: FunctionMetric[] = [];
	for (const fn of unmatched) {
		const prev = beforeLists.get(functionKey(fn))?.shift();
		if (!prev) {
			added.push(fn);
			continue;
		}
		if (prev.line !== fn.line || hasFunctionBodyChange(prev, fn)) changed.push({ before: prev, after: fn });
	}
	const removed: FunctionMetric[] = [];
	for (const list of beforeLists.values()) removed.push(...list);
	return { added, removed, changed };
}

function functionKey(fn: FunctionMetric): string {
	return `${fn.file}:${fn.name}`;
}

function countByName(items: SubtestItem[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const item of items) {
		counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
	}
	return counts;
}

function countByText(items: DirectiveItem[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const item of items) {
		counts.set(item.text, (counts.get(item.text) ?? 0) + 1);
	}
	return counts;
}
