import type {
	FunctionMetric,
	QualityDelta,
	QualityReport,
	RuleFinding,
	SymbolRefItem,
} from "./quality.ts";

type DiffProvenance = "NEW" | "HEAD" | "UNKNOWN";

export function collectFunctionSymbols(funcs: FunctionMetric[]): Set<string> {
	const out = new Set<string>();
	for (const fn of funcs) {
		out.add(fn.name);
		const dot = fn.name.lastIndexOf(".");
		if (dot >= 0) out.add(fn.name.slice(dot + 1));
	}
	return out;
}

function hasSymbolMatch(symbols: ReadonlySet<string>, candidate: string): boolean {
	if (symbols.has(candidate)) return true;
	const dot = candidate.lastIndexOf(".");
	return dot >= 0 && symbols.has(candidate.slice(dot + 1));
}

function buildTestPinnedDeadCodeFinding(prev: SymbolRefItem, cur: SymbolRefItem): RuleFinding {
	const site = cur.testRefSite ? ` (${cur.testRefSite})` : "";
	return {
		rule: "test-pinned-dead-code",
		source: "quality:test-pinned-dead-code",
		file: cur.file,
		line: cur.line,
		symbol: cur.name,
		value: cur.testRefs,
		severity: cur.completeness === "exact" ? "error" : "advisory",
		message: `${cur.kind} ${cur.name} lost all production callers (prod_refs ${prev.prodRefs}->0) and is kept alive only by test reference(s)${site}; delete ${cur.name} and remove or migrate its obsolete test`,
	};
}

export function collectTestPinnedDeadCodeFindings(
	before: QualityReport | null,
	after: QualityReport,
): RuleFinding[] {
	const beforeRefs = before?.symbolRefs;
	const afterRefs = after.symbolRefs;
	if (!beforeRefs?.length || !afterRefs?.length) return [];
	const byFileKey = new Map<string, SymbolRefItem>();
	const byKindKey = new Map<string, SymbolRefItem>();
	for (const item of beforeRefs) {
		byFileKey.set(`${item.file}|${item.kind}|${item.name}`, item);
		byKindKey.set(`${item.kind}|${item.name}`, item);
	}
	const findings: RuleFinding[] = [];
	for (const cur of afterRefs) {
		if (cur.prodRefs !== 0 || cur.testRefs < 1) continue;
		const prev = byFileKey.get(`${cur.file}|${cur.kind}|${cur.name}`) ?? byKindKey.get(`${cur.kind}|${cur.name}`);
		if (prev && prev.prodRefs >= 1) findings.push(buildTestPinnedDeadCodeFinding(prev, cur));
	}
	return findings;
}

function buildLegacyCompatShimFinding(
	prev: FunctionMetric,
	cur: FunctionMetric,
	addedNames: ReadonlySet<string>,
): RuleFinding | null {
	const hadLogic = prev.cognitive >= 2 || (prev.lines ?? 0) >= 5;
	const delegates = cur.delegatesTo;
	if (!hadLogic || prev.delegatesTo || !delegates?.injectsDefaults || !hasSymbolMatch(addedNames, delegates.target)) {
		return null;
	}
	return {
		rule: "legacy-compat-shim",
		source: "quality:legacy-compat-shim",
		file: cur.file,
		line: cur.line,
		symbol: cur.name,
		value: 1,
		severity: !cur.exported ? "error" : "advisory",
		message: `${cur.name} was hollowed out into a compatibility shim delegating to newly added ${delegates.target} with default arguments; migrate internal callers to ${delegates.target} (or update ${cur.name} in place) and delete the wrapper`,
	};
}

export function collectLegacyCompatShimFindings(fnDiff: QualityDelta["functions"]): RuleFinding[] {
	if (fnDiff.added.length === 0 || fnDiff.changed.length === 0) return [];
	const addedNames = collectFunctionSymbols(fnDiff.added);
	const findings: RuleFinding[] = [];
	for (const { before: prev, after: cur } of fnDiff.changed) {
		const finding = buildLegacyCompatShimFinding(prev, cur, addedNames);
		if (finding) findings.push(finding);
	}
	return findings;
}

function classifyFindingProvenance(
	token: string,
	addedSymbols: ReadonlySet<string>,
	beforeSymbols: ReadonlySet<string>,
): DiffProvenance {
	if (!token) return "UNKNOWN";
	if (hasSymbolMatch(addedSymbols, token)) return "NEW";
	return hasSymbolMatch(beforeSymbols, token) ? "HEAD" : "UNKNOWN";
}

function parseFallbackPairTokens(rf: RuleFinding): [string, string] | null {
	const raw = rf.symbol?.trim() ?? "";
	const arrowIdx = raw.indexOf("->");
	if (arrowIdx <= 0) return null;
	const left = raw.slice(0, arrowIdx);
	const right = raw.slice(arrowIdx + 2).trim();
	if (rf.rule === "fallback-dual-field") {
		const colonIdx = left.lastIndexOf(":");
		const primary = (colonIdx >= 0 ? left.slice(colonIdx + 1) : left).trim();
		return [primary, right];
	}
	return [left.trim(), right];
}

export function annotateFallbackFindings(
	before: QualityReport,
	fnDiff: QualityDelta["functions"],
	findings: RuleFinding[],
	removedBaseFindings: readonly RuleFinding[] = [],
): RuleFinding[] {
	const hasFallback = findings.some(
		rf => rf.rule === "fallback-error-catch" || rf.rule === "fallback-dual-field",
	);
	if (!hasFallback) return findings;
	const beforeSymbols = collectFunctionSymbols(before.functions);
	for (const ref of before.symbolRefs ?? []) beforeSymbols.add(ref.name);
	const removedFallbackCounts = new Map<string, number>();
	for (const brf of removedBaseFindings) {
		const bp = parseFallbackPairTokens(brf);
		if (!bp) continue;
		const key = `${brf.rule}|${bp[1]}`;
		removedFallbackCounts.set(key, (removedFallbackCounts.get(key) ?? 0) + 1);
	}
	const addedSymbols = collectFunctionSymbols(fnDiff.added);
	return findings.map(rf => {
		if (rf.rule !== "fallback-error-catch" && rf.rule !== "fallback-dual-field") return rf;
		if (rf.message.includes("[provenance:")) return rf;
		const pair = parseFallbackPairTokens(rf);
		if (!pair) return rf;
		const primary = classifyFindingProvenance(pair[0], addedSymbols, beforeSymbols);
		const secondary = classifyFindingProvenance(pair[1], addedSymbols, beforeSymbols);
		const key = `${rf.rule}|${pair[1]}`;
		const rem = removedFallbackCounts.get(key) ?? 0;
		const relocatedMatch = rem > 0;
		const relocated = relocatedMatch ? " relocated=HEAD" : "";
		if (relocatedMatch) removedFallbackCounts.set(key, rem - 1);
		return {
			...rf,
			message: `${rf.message} [provenance: primary=${primary} secondary=${secondary}${relocated}]`,
			fallbackProvenance: { primary, secondary, relocatedMatch },
		};
	});
}
