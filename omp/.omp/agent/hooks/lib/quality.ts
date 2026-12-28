export type GateMode = "advisory" | "strict" | "refactor" | "off";
export type Severity = "universal" | "refactor";

export interface GateFinding {
	pkg: string;
	severity: Severity;
	message: string;
}

export class AnalysisError extends Error {
	readonly tool: string;
	readonly detail: string;

	constructor(tool: string, detail: string) {
		super(`${tool} failed (${detail})`);
		this.name = "AnalysisError";
		this.tool = tool;
		this.detail = detail;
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

export function evaluateGateDelta(pkg: string, diff: QualityDelta): GateFinding[] {
	const findings: GateFinding[] = [];
	const d = diff.delta;
	if (d.hotspot_count > 0) {
		findings.push({ pkg, severity: "universal", message: `+${d.hotspot_count} complexity hotspot(s) (cog>=15 or cyc>=15)` });
	}
	if (d.pass_through_count > 0) {
		findings.push({ pkg, severity: "universal", message: `+${d.pass_through_count} pass-through wrapper(s)` });
	}
	if (d.single_use_count > 0) {
		findings.push({ pkg, severity: "universal", message: `+${d.single_use_count} single-use parameter-bag type(s)` });
	}
	if (d.spaced_subtest_count > 0) {
		findings.push({ pkg, severity: "universal", message: `+${d.spaced_subtest_count} spaced subtest(s)` });
	}
	if (diff.added_suppressions.length > 0) {
		findings.push({ pkg, severity: "universal", message: `+${diff.added_suppressions.length} new suppression directive(s)` });
	}
	if (diff.added_test_skips.length > 0) {
		findings.push({ pkg, severity: "universal", message: `+${diff.added_test_skips.length} new test skip(s)` });
	}
	if (diff.added_dead_private.length > 0) {
		const names = diff.added_dead_private.map(s => s.name).join(", ");
		findings.push({ pkg, severity: "universal", message: `unused private function(s): ${names}` });
	}
	if (diff.added_rule_findings.length > 0) {
		const rules = [...new Set(diff.added_rule_findings.map(f => f.rule))].sort().join(", ");
		findings.push({
			pkg,
			severity: "universal",
			message: `+${diff.added_rule_findings.length} new rule finding(s) (${rules})`,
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
		findings.push({ pkg: label, severity: "refactor", message: `production_lines grew (+${totalLines})` });
	}
	if (totalCog > 0) {
		findings.push({ pkg: label, severity: "refactor", message: `total_cognitive grew (+${totalCog})` });
	}
	return findings;
}

export function guardViolations(
	base: QualityReport | null,
	current: QualityReport,
	isTestFile: boolean,
): string[] {
	const violations: string[] = [];
	const baseFuncs = new Map<string, FunctionMetric[]>();
	for (const fn of base?.functions ?? []) {
		const list = baseFuncs.get(fn.name);
		if (list) {
			list.push(fn);
		} else {
			baseFuncs.set(fn.name, [fn]);
		}
	}
	const baseSingleUse = new Set((base?.singleUse ?? []).map(s => s.name));
	const baseDead = new Set((base?.deadPrivate ?? []).map(d => d.name));
	const baseSpacedCounts = countByName(base?.spacedSubtests ?? []);
	const baseSuppressionCounts = countByText(base?.suppressions ?? []);
	const baseSkipCounts = countByText(base?.testSkips ?? []);
	const baseRuleCounts = countRuleFindings(base?.ruleFindings ?? []);

	if (!isTestFile) {
		const seenFuncs = new Map<string, number>();
		for (const fn of current.functions) {
			const occ = seenFuncs.get(fn.name) ?? 0;
			seenFuncs.set(fn.name, occ + 1);
			const prev = baseFuncs.get(fn.name)?.[occ];
			const cycBad =
				fn.cyclomatic > GUARD_MAX_CYCLOMATIC &&
				(!prev || prev.cyclomatic <= GUARD_MAX_CYCLOMATIC || fn.cyclomatic > prev.cyclomatic);
			const cogBad =
				fn.cognitive > GUARD_MAX_COGNITIVE &&
				(!prev || prev.cognitive <= GUARD_MAX_COGNITIVE || fn.cognitive > prev.cognitive);
			if (cycBad || cogBad) {
				violations.push(`${fn.name}@L${fn.line} (cyc=${fn.cyclomatic}, cog=${fn.cognitive})`);
			}
			if (fn.passThrough && !prev?.passThrough) {
				violations.push(`${fn.name}@L${fn.line} (pass-through wrapper)`);
			}
			if (
				!fn.exported &&
				fn.paramCount > GUARD_MAX_PARAMS &&
				(!prev || prev.paramCount <= GUARD_MAX_PARAMS || fn.paramCount > prev.paramCount)
			) {
				violations.push(
					`${fn.name}@L${fn.line} (params=${fn.paramCount}, max 6; use cohesive scope struct or Options/Config struct)`,
				);
			}
		}
		for (const s of current.singleUse) {
			if (!baseSingleUse.has(s.name)) {
				violations.push(
					`${s.name}@L${s.line} (single-use type with 0 methods and ${s.refs} sig ref; remove one-shot parameter bag or give it cohesive methods)`,
				);
			}
		}
		for (const d of current.deadPrivate) {
			if (!baseDead.has(d.name)) {
				violations.push(`${d.name}@L${d.line} (unused private function in unit)`);
			}
		}
	}

	const seenRule = new Map<string, number>();
	for (const hit of current.ruleFindings ?? []) {
		const key = ruleFindingKey(hit);
		const count = (seenRule.get(key) ?? 0) + 1;
		seenRule.set(key, count);
		if (count > (baseRuleCounts.get(key) ?? 0)) {
			violations.push(`L${hit.line} ${hit.rule}: ${hit.message}`);
		}
	}

	const seenSuppression = new Map<string, number>();
	for (const hit of current.suppressions) {
		const count = (seenSuppression.get(hit.text) ?? 0) + 1;
		seenSuppression.set(hit.text, count);
		if (count > (baseSuppressionCounts.get(hit.text) ?? 0)) {
			violations.push(`L${hit.line} new suppression (${hit.text})`);
		}
	}
	const seenSkip = new Map<string, number>();
	for (const hit of current.testSkips) {
		const count = (seenSkip.get(hit.text) ?? 0) + 1;
		seenSkip.set(hit.text, count);
		if (count > (baseSkipCounts.get(hit.text) ?? 0)) {
			violations.push(`L${hit.line} new test skip (${hit.text})`);
		}
	}
	const seenSpaced = new Map<string, number>();
	for (const s of current.spacedSubtests) {
		const count = (seenSpaced.get(s.name) ?? 0) + 1;
		seenSpaced.set(s.name, count);
		if (count > (baseSpacedCounts.get(s.name) ?? 0)) {
			violations.push(`L${s.line} spaced subtest ${JSON.stringify(s.name)}`);
		}
	}
	return violations;
}

export function formatFindings(findings: GateFinding[]): string {
	return findings.map(f => `- [${f.severity}] ${f.pkg}: ${f.message}`).join("\n");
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
