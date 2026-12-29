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
}
export type Severity = "universal" | "refactor";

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

	constructor(tool: string, detail: string, command?: string, exitCode?: number) {
		const suffix = exitCode === undefined ? "" : ` exit=${exitCode}`;
		const prefix = command ? `${tool} failed (${detail}; command=${command}${suffix})` : `${tool} failed (${detail})`;
		super(prefix);
		this.name = "AnalysisError";
		this.tool = tool;
		this.detail = detail;
		this.command = command;
		this.exitCode = exitCode;
	}
}

export interface FunctionMetric {
	file: string;
	name: string;
	line: number;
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

export interface RuleFinding {
	rule: string;
	file: string;
	line: number;
	message: string;
	source?: string;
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
	functions: FunctionMetric[];
	singleUse: SingleUseItem[];
	spacedSubtests: SubtestItem[];
	suppressions: DirectiveItem[];
	testSkips: DirectiveItem[];
	deadPrivate: SymbolItem[];
	ruleFindings: RuleFinding[];
}

export interface QualityReportInput {
	productionLines: number;
	metadata?: AnalyzerMetadata;
	functions: FunctionMetric[];
	singleUse: SingleUseItem[];
	spacedSubtests: SubtestItem[];
	suppressions: DirectiveItem[];
	testSkips: DirectiveItem[];
	deadPrivate: SymbolItem[];
	ruleFindings?: RuleFinding[];
}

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
		if (fn.cognitive >= HOTSPOT_COGNITIVE || fn.cyclomatic >= HOTSPOT_CYCLOMATIC) hotspotCount++;
	}
	return {
		metadata: input.metadata,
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
		singleUse: input.singleUse,
		spacedSubtests: input.spacedSubtests,
		suppressions: input.suppressions,
		testSkips: input.testSkips,
		deadPrivate: input.deadPrivate,
		ruleFindings: input.ruleFindings ?? [],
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
	if (mode === "refactor") return true;
	return findings.some(f => f.severity === "universal");
}

export function diffReports(before: QualityReport, after: QualityReport): QualityDelta {
	const b = before.summary;
	const a = after.summary;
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
		added_suppressions: diffDirectives(before.suppressions, after.suppressions),
		added_test_skips: diffDirectives(before.testSkips, after.testSkips),
		added_dead_private: diffDeadPrivate(before.deadPrivate, after.deadPrivate),
		added_single_use: diffSingleUse(before.singleUse, after.singleUse),
		added_spaced_subtests: diffSubtests(before.spacedSubtests, after.spacedSubtests),
		added_rule_findings: diffRuleFindings(before.ruleFindings, after.ruleFindings),
		functions: diffFunctions(before.functions, after.functions),
	};
}

function addedOrChangedProblemFunctions(functions: QualityDelta["functions"]): FunctionMetric[] {
	const before = new Map(functions.changed.map(change => [functionKey(change.before), change.before]));
	const problems = [...functions.added];
	for (const change of functions.changed) {
		const previous = before.get(functionKey(change.after));
		const hotspotNow = change.after.cyclomatic >= HOTSPOT_CYCLOMATIC || change.after.cognitive >= HOTSPOT_COGNITIVE;
		const hotspotBefore = previous ? previous.cyclomatic >= HOTSPOT_CYCLOMATIC || previous.cognitive >= HOTSPOT_COGNITIVE : false;
		const wrapperBefore = previous?.passThrough ?? false;
		if ((hotspotNow && !hotspotBefore) || (change.after.passThrough && !wrapperBefore)) problems.push(change.after);
	}
	return problems;
}

export function evaluateGateDelta(pkg: string, diff: QualityDelta): GateFinding[] {
	const findings: GateFinding[] = [];
	const d = diff.delta;
	const problemFunctions = addedOrChangedProblemFunctions(diff.functions);
	const hotspotDetails = problemFunctions.filter(fn => fn.cyclomatic >= HOTSPOT_CYCLOMATIC || fn.cognitive >= HOTSPOT_COGNITIVE);
	const wrapperDetails = problemFunctions.filter(fn => fn.passThrough);
	if (d.hotspot_count > 0) {
		findings.push({ pkg, severity: "universal", category: "complexity", message: `+${d.hotspot_count} complexity hotspot(s) (cog>=15 or cyc>=15)`, details: hotspotDetails.map(fn => `${fn.file}:${fn.line} ${fn.name} (cyc=${fn.cyclomatic}, cog=${fn.cognitive})`) });
	}
	if (d.pass_through_count > 0) {
		findings.push({ pkg, severity: "universal", category: "pass-through", message: `+${d.pass_through_count} pass-through wrapper(s)`, details: wrapperDetails.map(fn => `${fn.file}:${fn.line} ${fn.name}`) });
	}
	if (d.single_use_count > 0) {
		findings.push({ pkg, severity: "universal", category: "single-use", message: `+${d.single_use_count} single-use parameter-bag type(s)`, details: diff.added_single_use.map(item => `${item.file}:${item.line} ${item.name} (refs=${item.refs})`) });
	}
	if (d.spaced_subtest_count > 0) {
		findings.push({ pkg, severity: "universal", category: "spaced-subtest", message: `+${d.spaced_subtest_count} spaced subtest(s)`, details: diff.added_spaced_subtests.map(item => `${item.file}:${item.line} ${JSON.stringify(item.name)}`) });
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
	if (diff.added_rule_findings.length > 0) {
		const rules = [...new Set(diff.added_rule_findings.map(f => f.rule))].sort().join(", ");
		findings.push({
			pkg,
			severity: "universal",
			category: "rule",
			message: `+${diff.added_rule_findings.length} new rule finding(s) (${rules})`,
			details: diff.added_rule_findings.map(item => `${item.file}:${item.line} ${item.rule}: ${item.message}${item.source ? ` [${item.source}]` : ""}`),
		});
	}
	return findings;
}

export function evaluateCombinedRefactorDelta(
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): GateFinding[] {
	if (reports.length === 0) return [];
	let totalLines = 0;
	let totalCog = 0;
	for (const { diff } of reports) {
		totalLines += diff.delta.production_lines;
		totalCog += diff.delta.total_cognitive;
	}
	const label = reports.length === 1 ? reports[0].pkg : `combined (${reports.length} pkgs)`;
	const findings: GateFinding[] = [];
	if (totalLines > 0) {
		findings.push({ pkg: label, severity: "refactor", message: `production_lines grew (+${totalLines})`, details: reports.filter(({ diff }) => diff.delta.production_lines > 0).map(({ pkg, diff }) => `${pkg}: +${diff.delta.production_lines} production line(s)`) });
	}
	if (totalCog > 0) {
		findings.push({ pkg: label, severity: "refactor", message: `total_cognitive grew (+${totalCog})`, details: reports.filter(({ diff }) => diff.delta.total_cognitive > 0).map(({ pkg, diff }) => `${pkg}: +${diff.delta.total_cognitive} cognitive-complexity point(s)`) });
	}
	return findings;
}

export function guardViolations(
	base: QualityReport | null,
	current: QualityReport,
	isTestFile: boolean,
): string[] {
	const violations: string[] = [];
	if (!isTestFile) {
		violations.push(...productionViolations(base, current));
	}
	violations.push(
		...countKeyViolations(current.ruleFindings ?? [], countRuleFindings(base?.ruleFindings ?? []), ruleFindingKey, hit => `${hit.file}:${hit.line} ${hit.rule}: ${hit.message}${hit.source ? ` [${hit.source}]` : ""}`),
		...countKeyViolations(current.suppressions, countByText(base?.suppressions ?? []), hit => hit.text, hit => `${hit.file}:${hit.line} new suppression (${hit.text})${hit.source ? ` [${hit.source}]` : ""}`),
		...countKeyViolations(current.testSkips, countByText(base?.testSkips ?? []), hit => hit.text, hit => `${hit.file}:${hit.line} new test skip (${hit.text})${hit.source ? ` [${hit.source}]` : ""}`),
		...countKeyViolations(current.spacedSubtests, countByName(base?.spacedSubtests ?? []), s => s.name, s => `${s.file}:${s.line} spaced subtest ${JSON.stringify(s.name)}`),
	);
	return violations;
}

function productionViolations(base: QualityReport | null, current: QualityReport): string[] {
	return [
		...functionViolations(current.functions, indexFunctionsByName(base?.functions ?? [])),
		...newNamedViolations(current.singleUse, new Set((base?.singleUse ?? []).map(s => s.name)), s =>
			`${s.file}:${s.line} ${s.name} (single-use type with 0 methods and ${s.refs} sig ref; remove one-shot parameter bag or give it cohesive methods)`,
		),
		...newNamedViolations(current.deadPrivate, new Set((base?.deadPrivate ?? []).map(d => d.name)), d =>
			`${d.file}:${d.line} ${d.name} (unused private function in unit)`,
		),
	];
}

function indexFunctionsByName(functions: FunctionMetric[]): Map<string, FunctionMetric[]> {
	const map = new Map<string, FunctionMetric[]>();
	for (const fn of functions) {
		const list = map.get(fn.name);
		if (list) {
			list.push(fn);
		} else {
			map.set(fn.name, [fn]);
		}
	}
	return map;
}

function functionViolations(functions: FunctionMetric[], baseFuncs: Map<string, FunctionMetric[]>): string[] {
	const violations: string[] = [];
	const seen = new Map<string, number>();
	for (const fn of functions) {
		const occ = seen.get(fn.name) ?? 0;
		seen.set(fn.name, occ + 1);
		violations.push(...metricViolations(fn, baseFuncs.get(fn.name)?.[occ]));
	}
	return violations;
}

function metricViolations(fn: FunctionMetric, prev: FunctionMetric | undefined): string[] {
	const violations: string[] = [];
	if (complexityExceeded(fn, prev)) {
		violations.push(`${fn.file}:${fn.line} ${fn.name} (cyc=${fn.cyclomatic}, cog=${fn.cognitive})`);
	}
	if (fn.passThrough && !prev?.passThrough) {
		violations.push(`${fn.file}:${fn.line} ${fn.name} (pass-through wrapper)`);
	}
	if (paramsExceeded(fn, prev)) {
		violations.push(
			`${fn.file}:${fn.line} ${fn.name} (params=${fn.paramCount}, max 6; use cohesive scope struct or Options/Config struct)`,
		);
	}
	return violations;
}

function complexityExceeded(fn: FunctionMetric, prev: FunctionMetric | undefined): boolean {
	const cycBad =
		fn.cyclomatic > GUARD_MAX_CYCLOMATIC &&
		(!prev || prev.cyclomatic <= GUARD_MAX_CYCLOMATIC || fn.cyclomatic > prev.cyclomatic);
	const cogBad =
		fn.cognitive > GUARD_MAX_COGNITIVE &&
		(!prev || prev.cognitive <= GUARD_MAX_COGNITIVE || fn.cognitive > prev.cognitive);
	return cycBad || cogBad;
}

function paramsExceeded(fn: FunctionMetric, prev: FunctionMetric | undefined): boolean {
	return (
		!fn.exported &&
		fn.paramCount > GUARD_MAX_PARAMS &&
		(!prev || prev.paramCount <= GUARD_MAX_PARAMS || fn.paramCount > prev.paramCount)
	);
}

function newNamedViolations<T extends { name: string; line: number }>(
	items: T[],
	baseNames: Set<string>,
	format: (item: T) => string,
): string[] {
	const violations: string[] = [];
	for (const item of items) {
		if (!baseNames.has(item.name)) violations.push(format(item));
	}
	return violations;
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
	].includes(category);
}

function diffDirectives(before: DirectiveItem[], after: DirectiveItem[]): DirectiveItem[] {
	const counts = new Map<string, number>();
	for (const item of before) {
		const key = `${item.file}|${item.text}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const added: DirectiveItem[] = [];
	for (const item of after) {
		const key = `${item.file}|${item.text}`;
		const remaining = counts.get(key) ?? 0;
		if (remaining > 0) {
			counts.set(key, remaining - 1);
			continue;
		}
		added.push(item);
	}
	return added;
}

function diffDeadPrivate(before: SymbolItem[], after: SymbolItem[]): SymbolItem[] {
	const prev = new Set(before.map(item => `${item.file}:${item.name}`));
	return after.filter(item => !prev.has(`${item.file}:${item.name}`));
}

function diffSingleUse(before: SingleUseItem[], after: SingleUseItem[]): SingleUseItem[] {
	const prev = new Set(before.map(item => `${item.file}:${item.name}`));
	return after.filter(item => !prev.has(`${item.file}:${item.name}`));
}

function ruleFindingKey(item: RuleFinding): string {
	return `${item.file}|${item.rule}|${item.message}`;
}

function diffRuleFindings(before: RuleFinding[], after: RuleFinding[]): RuleFinding[] {
	const counts = new Map<string, number>();
	for (const item of before) {
		const key = ruleFindingKey(item);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const added: RuleFinding[] = [];
	for (const item of after) {
		const key = ruleFindingKey(item);
		const remaining = counts.get(key) ?? 0;
		if (remaining > 0) {
			counts.set(key, remaining - 1);
			continue;
		}
		added.push(item);
	}
	return added;
}

function countRuleFindings(items: RuleFinding[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const item of items) {
		const key = ruleFindingKey(item);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return counts;
}

function diffSubtests(before: SubtestItem[], after: SubtestItem[]): SubtestItem[] {
	const counts = new Map<string, number>();
	for (const item of before) {
		const key = `${item.file}|${item.name}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const added: SubtestItem[] = [];
	for (const item of after) {
		const key = `${item.file}|${item.name}`;
		const remaining = counts.get(key) ?? 0;
		if (remaining > 0) {
			counts.set(key, remaining - 1);
			continue;
		}
		added.push(item);
	}
	return added;
}

function diffFunctions(
	before: FunctionMetric[],
	after: FunctionMetric[],
): QualityDelta["functions"] {
	const beforeMap = new Map(before.map(fn => [functionKey(fn), fn]));
	const afterKeys = new Set(after.map(functionKey));
	const added: FunctionMetric[] = [];
	const changed: FunctionChange[] = [];
	for (const fn of after) {
		const prev = beforeMap.get(functionKey(fn));
		if (!prev) {
			added.push(fn);
			continue;
		}
		if (
			prev.cyclomatic !== fn.cyclomatic ||
			prev.cognitive !== fn.cognitive ||
			prev.paramCount !== fn.paramCount ||
			prev.passThrough !== fn.passThrough ||
			prev.exported !== fn.exported ||
			prev.line !== fn.line
		) {
			changed.push({ before: prev, after: fn });
		}
	}
	const removed = before.filter(fn => !afterKeys.has(functionKey(fn)));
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
