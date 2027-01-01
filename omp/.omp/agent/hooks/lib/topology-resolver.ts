import type { FunctionMetric, ProdTypeInfo, QualityReport, RuleFinding } from "./quality.ts";

export interface SlicingBudgetContext {
	cycDelta: number;
	cogDelta: number;
	hotspotDelta: number;
	hardMax: number;
	softMax: number;
}

export interface TopologyOptions {
	baseHotspots?: number;
	slicingBudget?: SlicingBudgetContext;
}

type ResolvedPrivateType = Omit<ProdTypeInfo, "exported" | "statusFields" | "bases"> & {
	statusFields: string[];
	bases: string[];
	multiFile: boolean;
};

const EXEMPT_TYPE_SUFFIX_RE = /(?:Options|Config|Props|Error)$/;

const IGNORED_OVERLAP_METHODS = new Set([
	"__init__",
	"__repr__",
	"__str__",
	"__eq__",
	"__hash__",
	"__enter__",
	"__exit__",
	"constructor",
	"string",
	"error",
	"len",
	"less",
	"swap",
	"read",
	"write",
	"close",
	"marshaljson",
	"unmarshaljson",
	"marshaltext",
	"unmarshaltext",
	"servehttp",
	"unwrap",
	"scan",
	"value",
	"tojson",
	"valueof",
	"dispose",
]);

const APPLY_METHOD_NAMES = new Set(["apply", "writeback", "write_back", "commit"]);

const INVERSE_METHOD_SUFFIXES = new Set([
	"add|delete",
	"add|remove",
	"after|before",
	"begin|end",
	"close|open",
	"dec|inc",
	"decode|encode",
	"down|up",
	"enter|exit",
	"first|last",
	"format|parse",
	"from|to",
	"get|set",
	"head|tail",
	"in|out",
	"left|right",
	"load|save",
	"load|store",
	"lock|unlock",
	"marshal|unmarshal",
	"max|min",
	"pop|push",
	"read|write",
	"start|stop",
]);

function normalizeMethodReceiver(fnName: string): { recv: string; method: string } | null {
	const dot = fnName.indexOf(".");
	if (dot <= 0) return null;
	const recv = fnName.slice(0, dot).replace(/^\(\*?|\)$/g, "");
	const method = fnName.slice(dot + 1);
	return recv && method ? { recv, method } : null;
}

function isPrivateTypeName(name: string): boolean {
	return /^[a-z_]/.test(name) && !(name.startsWith("__") && name.endsWith("__"));
}

function uniqueStrings(items: string[] | undefined): string[] {
	return items && items.length > 0 ? [...new Set(items)] : [];
}

function uniqueSortedStrings(items: string[] | undefined): string[] {
	return uniqueStrings(items).sort();
}

function mergePrivateType(existing: ResolvedPrivateType, incoming: ResolvedPrivateType): void {
	if (existing.file !== incoming.file || incoming.multiFile) existing.multiFile = true;
	if (incoming.fields > existing.fields) existing.fields = incoming.fields;
	if (incoming.methods.length > 0) {
		existing.methods = uniqueSortedStrings([...existing.methods, ...incoming.methods]);
	}
	if (incoming.statusFields.length > 0) {
		existing.statusFields = uniqueStrings([...existing.statusFields, ...incoming.statusFields]);
	}
	if (incoming.bases.length > 0) {
		existing.bases = uniqueSortedStrings([...existing.bases, ...incoming.bases]);
	}
}

function upsertPrivateType(
	out: Map<string, ResolvedPrivateType>,
	name: string,
	file: string,
	line: number,
	extra?: { fields?: number; methods?: string[]; statusFields?: string[]; bases?: string[]; multiFile?: boolean },
): void {
	const candidate: ResolvedPrivateType = {
		name,
		file,
		line,
		fields: extra?.fields ?? 0,
		methods: uniqueSortedStrings(extra?.methods),
		statusFields: uniqueStrings(extra?.statusFields),
		bases: uniqueSortedStrings(extra?.bases),
		multiFile: Boolean(extra?.multiFile),
	};
	const existing = out.get(name);
	if (!existing) {
		out.set(name, candidate);
		return;
	}
	mergePrivateType(existing, candidate);
}

function populateFromProdTypes(prodTypes: ProdTypeInfo[] | undefined, out: Map<string, ResolvedPrivateType>): void {
	for (const pt of prodTypes ?? []) {
		if (pt.exported) continue;
		upsertPrivateType(out, pt.name, pt.file, pt.line, {
			fields: pt.fields,
			methods: pt.methods,
			statusFields: pt.statusFields,
			bases: pt.bases,
		});
	}
}

function populateFromFunctions(functions: FunctionMetric[], out: Map<string, ResolvedPrivateType>): void {
	for (const fn of functions) {
		const parsed = normalizeMethodReceiver(fn.name);
		if (parsed && isPrivateTypeName(parsed.recv)) {
			upsertPrivateType(out, parsed.recv, fn.file, fn.line, { methods: [parsed.method] });
		}
	}
}

function isPrivateLifetimeFinding(rf: RuleFinding): boolean {
	if (rf.rule !== "type-lifetime" || !rf.symbol || rf.symbol.includes(".")) return false;
	return isPrivateTypeName(rf.symbol) || rf.message.includes("unexported") || rf.message.includes("private");
}

function populateFromLegacyFindings(report: QualityReport, out: Map<string, ResolvedPrivateType>): void {
	for (const item of report.singleUse ?? []) {
		upsertPrivateType(out, item.name, item.file, item.line);
	}
	for (const rf of report.ruleFindings ?? []) {
		if (isPrivateLifetimeFinding(rf)) {
			upsertPrivateType(out, rf.symbol!, rf.file, rf.line, { multiFile: (rf.value ?? 1) > 1 });
		}
	}
}

function collectPrivateTypes(report: QualityReport | null): Map<string, ResolvedPrivateType> {
	const out = new Map<string, ResolvedPrivateType>();
	if (!report) return out;
	if (report.prodTypes !== undefined) {
		populateFromProdTypes(report.prodTypes, out);
		return out;
	}
	populateFromFunctions(report.functions, out);
	populateFromLegacyFindings(report, out);
	return out;
}

function collectAddedPrivateTypes(before: QualityReport | null, after: QualityReport): ResolvedPrivateType[] {
	const beforeNames = new Set(collectPrivateTypes(before).keys());
	for (const pt of before?.prodTypes ?? []) beforeNames.add(pt.name);
	return [...collectPrivateTypes(after).values()].filter(
		t => !beforeNames.has(t.name) && !EXEMPT_TYPE_SUFFIX_RE.test(t.name),
	);
}

function sharedMethodOverlap(a: string[], b: string[]): { shared: string[]; jaccard: number } {
	const setB = new Set(b);
	const shared = a.filter(m => setB.has(m));
	const unionSize = new Set([...a, ...b]).size;
	return { shared, jaccard: unionSize > 0 ? shared.length / unionSize : 0 };
}

function buildParallelStructFinding(
	a: ResolvedPrivateType,
	b: ResolvedPrivateType,
	shared: string[],
	severity: "error" | "advisory",
): RuleFinding {
	return {
		rule: "parallel-method-structs",
		file: b.file,
		line: b.line,
		severity,
		source: "quality:parallel-method-structs",
		symbol: `pair:${a.name}|${b.name}`,
		value: shared.length,
		message: `newly added unexported types ${a.name} (${a.file}:${a.line}) and ${b.name} (${b.file}:${b.line}) implement parallel methods [${shared.join(", ")}]; collapse into ONE shared struct with cohesive methods and pass per-caller differences as method parameters`,
	};
}

function arePolymorphicPeers(a: ResolvedPrivateType, b: ResolvedPrivateType): boolean {
	if (a.bases.includes(b.name) || b.bases.includes(a.name)) return true;
	return a.bases.some(base => b.bases.includes(base));
}

function evaluateMethodPair(
	left: { type: ResolvedPrivateType; methods: string[] },
	right: { type: ResolvedPrivateType; methods: string[] },
	totalAdded: number,
): RuleFinding | null {
	if (arePolymorphicPeers(left.type, right.type)) return null;
	const { shared, jaccard } = sharedMethodOverlap(left.methods, right.methods);
	if (shared.length >= 2 || (shared.length >= 1 && jaccard >= 0.5 && totalAdded >= 3)) {
		return buildParallelStructFinding(left.type, right.type, shared, "error");
	}
	if (shared.length >= 1 && jaccard >= 0.5) {
		return buildParallelStructFinding(left.type, right.type, shared, "advisory");
	}
	return null;
}

function collectParallelMethodStructFindings(added: ResolvedPrivateType[]): RuleFinding[] {
	if (added.length < 2) return [];
	const withMethods = added
		.map(t => ({ type: t, methods: t.methods.filter(m => !IGNORED_OVERLAP_METHODS.has(m.toLowerCase())) }))
		.filter(entry => entry.methods.length > 0);
	const findings: RuleFinding[] = [];
	for (let i = 0; i < withMethods.length; i++) {
		for (let j = i + 1; j < withMethods.length; j++) {
			const hit = evaluateMethodPair(withMethods[i], withMethods[j], added.length);
			if (hit) findings.push(hit);
		}
	}
	return findings;
}

function groupMethodStemsBySuffix(methods: string[]): Map<string, Set<string>> {
	const bySuffix = new Map<string, Set<string>>();
	for (const method of methods) {
		if (IGNORED_OVERLAP_METHODS.has(method.toLowerCase())) continue;
		const tokens = method
			.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
			.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
			.split(/_+/)
			.filter(Boolean);
		if (tokens.length < 2) continue;
		const stem = tokens.slice(0, -1).map(tok => tok.toLowerCase()).join("_");
		const suffix = tokens[tokens.length - 1]!.toLowerCase();
		let stems = bySuffix.get(suffix);
		if (!stems) {
			stems = new Set();
			bySuffix.set(suffix, stems);
		}
		stems.add(stem);
	}
	return bySuffix;
}

function findTwinSuffixStems(
	bySuffix: Map<string, Set<string>>,
): { sufA: string; sufB: string; shared: string[] } | null {
	const suffixes = [...bySuffix.keys()].sort();
	for (let i = 0; i < suffixes.length; i++) {
		for (let j = i + 1; j < suffixes.length; j++) {
			const sufA = suffixes[i]!;
			const sufB = suffixes[j]!;
			if (INVERSE_METHOD_SUFFIXES.has(`${sufA}|${sufB}`)) continue;
			const stemsB = bySuffix.get(sufB)!;
			const shared = [...bySuffix.get(sufA)!].filter(stem => stemsB.has(stem)).sort();
			if (shared.length === 2 && INVERSE_METHOD_SUFFIXES.has(`${shared[0]}|${shared[1]}`)) continue;
			if (shared.length >= 2) return { sufA, sufB, shared };
		}
	}
	return null;
}

function collectParallelTwinMethodFindings(added: ResolvedPrivateType[]): RuleFinding[] {
	const findings: RuleFinding[] = [];
	for (const t of added) {
		if (t.methods.length < 4) continue;
		const twin = findTwinSuffixStems(groupMethodStemsBySuffix(t.methods));
		if (!twin) continue;
		findings.push({
			rule: "parallel-twin-methods",
			file: t.file,
			line: t.line,
			severity: "error",
			source: "quality:parallel-twin-methods",
			symbol: `${t.name}:${twin.sufA}|${twin.sufB}`,
			value: twin.shared.length,
			message: `newly added unexported type ${t.name} (${t.file}:${t.line}) defines parallel *${twin.sufA}/*${twin.sufB} twin methods across [${twin.shared.join(", ")}]; collapse shared setup/branching into ONE cohesive method per concern and pass caller-varying values as arguments (without a bool mode flag)`,
		});
	}
	return findings;
}

function buildSprawlFinding(
	file: string,
	line: number,
	count: number,
	severity: "error" | "advisory",
	message: string,
): RuleFinding {
	return {
		rule: "new-struct-sprawl",
		file,
		line,
		severity,
		source: "quality:new-struct-sprawl",
		symbol: "new-struct-sprawl",
		value: count,
		message,
	};
}

function isCognitiveReduction(
	before: QualityReport | null,
	after: QualityReport,
	opts?: TopologyOptions,
): boolean {
	if (opts?.slicingBudget !== undefined) return opts.slicingBudget.cogDelta < 0;
	return before !== null && after.summary.totalCognitive < before.summary.totalCognitive;
}

function collectAdaptiveStructSprawlFindings(
	before: QualityReport | null,
	after: QualityReport,
	added: ResolvedPrivateType[],
	opts?: TopologyOptions,
): RuleFinding[] {
	if (!isCognitiveReduction(before, after, opts)) return [];
	const singleFile = added.filter(t => !t.multiFile);
	const names = added.slice(0, 6).map(t => t.name).join(", ");
	if (added.length >= 4 && singleFile.length >= 2) {
		const msg = `refactor added ${added.length} new unexported types (${names}; ${singleFile.length} single-file); share ONE cohesive scope/builder struct (${added[0].name} at ${added[0].file}:${added[0].line}) across sibling files instead of minting parallel per-file types`;
		return [buildSprawlFinding(added[0].file, added[0].line, added.length, "error", msg)];
	}
	const baseHotspots = opts?.baseHotspots ?? before!.summary.hotspotCount;
	if (after.prodTypes !== undefined && baseHotspots <= 3 && added.length >= 2 && singleFile.length >= 1) {
		const msg = `unit with ${baseHotspots} baseline hotspot(s) added ${added.length} new unexported types (${names}); reuse ${added[0].name} (${added[0].file}:${added[0].line}) or flat package helpers instead of minting multiple scope/result structs`;
		return [buildSprawlFinding(added[1].file, added[1].line, added.length, "advisory", msg)];
	}
	return [];
}

function isTrackableExportedType(pt: ProdTypeInfo): boolean {
	return pt.exported && !EXEMPT_TYPE_SUFFIX_RE.test(pt.name);
}

function indexExportedTypeFields(prodTypes: ProdTypeInfo[]): Map<string, number> {
	const map = new Map<string, number>();
	for (const pt of prodTypes) {
		if (isTrackableExportedType(pt)) map.set(`${pt.file}::${pt.name}`, pt.fields);
	}
	return map;
}

function collectExportedStructBloatFindings(
	before: QualityReport | null,
	after: QualityReport,
	opts?: TopologyOptions,
): RuleFinding[] {
	if (!before?.prodTypes || !after.prodTypes || !isCognitiveReduction(before, after, opts)) return [];
	const beforeFields = indexExportedTypeFields(before.prodTypes);
	const findings: RuleFinding[] = [];
	for (const pt of after.prodTypes) {
		const prev = isTrackableExportedType(pt) ? beforeFields.get(`${pt.file}::${pt.name}`) : undefined;
		if (prev === undefined || pt.fields - prev < 3) continue;
		findings.push({
			rule: "struct-field-bloat",
			file: pt.file,
			line: pt.line,
			severity: "error",
			source: "quality:struct-field-bloat",
			symbol: pt.name,
			value: pt.fields,
			message: `exported type ${pt.name} grew by +${pt.fields - prev} fields (${prev} -> ${pt.fields}) during refactor; do NOT stash build/task inputs on existing exported types (breaks struct-equality tests and bloats type lifetime) — keep shared inputs on ONE unexported scope struct instead`,
		});
	}
	return findings;
}

function hasTwoPhaseShape(t: ResolvedPrivateType): boolean {
	if (t.statusFields.length > 0) return true;
	return t.methods.some(m => APPLY_METHOD_NAMES.has(m.toLowerCase()));
}

function collectTwoPhaseSliceFindings(
	before: QualityReport | null,
	after: QualityReport,
	added: ResolvedPrivateType[],
	opts?: TopologyOptions,
): RuleFinding[] {
	if (!isCognitiveReduction(before, after, opts)) return [];
	const findings: RuleFinding[] = [];
	for (const t of added) {
		if (!hasTwoPhaseShape(t)) continue;
		const trigger = t.statusFields.length > 0 ? `status field(s) [${t.statusFields.join(", ")}]` : "Apply/write-back method";
		findings.push({
			rule: "two-phase-slice",
			file: t.file,
			line: t.line,
			severity: "advisory",
			source: "quality:two-phase-slice",
			symbol: t.name,
			value: t.fields,
			message: `newly added unexported type ${t.name} carries two-phase ${trigger}; check whether the helper can apply or accumulate results directly at each match site (eliminating intermediate result-slice plumbing and caller write-back loops) unless callers sit in separate layers`,
		});
	}
	return findings;
}

export function collectTopologyFindings(
	before: QualityReport | null,
	after: QualityReport,
	opts?: TopologyOptions,
): RuleFinding[] {
	const bloat = collectExportedStructBloatFindings(before, after, opts);
	const added = collectAddedPrivateTypes(before, after);
	if (added.length === 0) return bloat;
	return [
		...collectParallelMethodStructFindings(added),
		...collectParallelTwinMethodFindings(added),
		...collectAdaptiveStructSprawlFindings(before, after, added, opts),
		...collectTwoPhaseSliceFindings(before, after, added, opts),
		...bloat,
	];
}

function collectDisqualifiedBagNames(after: QualityReport): Set<string> {
	const bad = new Set<string>();
	for (const item of after.singleUse ?? []) bad.add(item.name);
	for (const rf of after.ruleFindings ?? []) {
		if (rf.rule === "type-lifetime" && rf.severity !== "advisory" && rf.symbol && (rf.value ?? 1) <= 1) {
			bad.add(rf.symbol);
		}
	}
	return bad;
}

function selectPrimarySharedStruct(after: QualityReport, added: ResolvedPrivateType[]): ResolvedPrivateType | null {
	const bad = collectDisqualifiedBagNames(after);
	const viable = added.filter(t => !bad.has(t.name) && (t.methods.length >= 1 || t.multiFile));
	if (viable.length === 0) return null;
	viable.sort(
		(a, b) => Number(b.multiFile) - Number(a.multiFile) || b.methods.length - a.methods.length || a.line - b.line,
	);
	return viable[0] ?? null;
}

export function resolveParamViolationAdvice(
	before: QualityReport | null,
	after: QualityReport,
	opts?: TopologyOptions,
): string {
	const primary = selectPrimarySharedStruct(after, collectAddedPrivateTypes(before, after));
	if (!primary) {
		return "reuse an existing package struct or extract a cohesive scope struct with <= 10 fields and >= 1 method — no 0-method one-shot parameter bags";
	}
	const baseHotspots = opts?.baseHotspots ?? before?.summary.hotspotCount ?? 0;
	if (baseHotspots <= 3) {
		return `reuse existing ${primary.name} (${primary.file}:${primary.line}) or group natural domain parameters — do NOT mint another unexported struct in this unit`;
	}
	return `attach a cohesive method to shared ${primary.name} (${primary.file}:${primary.line}) and pass per-call inputs as arguments — do NOT mint a parallel per-file struct`;
}

function parallelPairKey(symbol: string | undefined): string | null {
	if (!symbol?.startsWith("pair:")) return null;
	const parts = symbol.slice(5).split("|").sort();
	return parts.length === 2 ? `${parts[0]}|${parts[1]}` : null;
}

function dirOfRelFile(file: string): string {
	const norm = file.replaceAll("\\", "/");
	const idx = norm.lastIndexOf("/");
	return idx >= 0 ? norm.slice(0, idx) : "";
}

function canShareAcrossFiles(primary: ResolvedPrivateType, targetFile: string): boolean {
	if (primary.multiFile || primary.file === targetFile) return true;
	return primary.file.endsWith(".go") && targetFile.endsWith(".go") && dirOfRelFile(primary.file) === dirOfRelFile(targetFile);
}

function rewriteWideReturnTuple(rf: RuleFinding, primary: ResolvedPrivateType | null): RuleFinding {
	if (!primary || rf.rule !== "wide-return-tuple" || !canShareAcrossFiles(primary, rf.file)) return rf;
	const sym = rf.symbol || "helper";
	const total = rf.value ?? 4;
	return {
		...rf,
		message: `unexported ${sym} returns ${total} positional values; attach this step as a method on shared ${primary.name} (${primary.file}:${primary.line}) instead of minting a new return-bag or parallel struct`,
	};
}

const HOTSPOT_DUP_SOURCE_RE = /:(?:similar-function|shared-skeleton|shared-block)$/;

function pairedSpanForFile(file: string, cand: RuleFinding): string | null {
	if (!cand.spanA || !cand.spanB) return null;
	if (cand.spanA.file === file) return `${cand.spanB.file}:${cand.spanB.startLine}`;
	return cand.spanB.file === file ? `${cand.spanA.file}:${cand.spanA.startLine}` : null;
}

function findPairedDupTarget(file: string, candidates: RuleFinding[]): string | null {
	for (const cand of candidates) {
		if (cand.rule !== "dup-code" || !HOTSPOT_DUP_SOURCE_RE.test(cand.source ?? "")) continue;
		const target = pairedSpanForFile(file, cand);
		if (target) return target;
	}
	return null;
}

function rewriteResidualHotspot(
	rf: RuleFinding,
	budget: SlicingBudgetContext | undefined,
	dupCandidates: RuleFinding[],
): RuleFinding {
	if (!budget || rf.rule !== "residual-touched-hotspot" || budget.cogDelta >= 0) return rf;
	const paired = findPairedDupTarget(rf.file, dupCandidates);
	const dupHint = paired ? ` (starting with duplicated block at ${paired})` : "";
	if (budget.hardMax - budget.cycDelta <= 2) {
		return {
			...rf,
			source: "quality:residual-touched-hotspot:slicing-tight",
			message: `${rf.symbol || "edited function"} still exceeds hotspot limits while total_cyclomatic is +${budget.cycDelta} near commit hard max +${budget.hardMax}; do NOT extract 1-caller leaf helpers — lower complexity ONLY by unifying duplicated blocks across sibling callers${dupHint} or simplifying inline branches`,
		};
	}
	return {
		...rf,
		message: `${rf.message} (unit cyc budget +${budget.cycDelta}/+${budget.hardMax}: unify duplicated blocks across sibling callers${dupHint} rather than extracting 1-caller leaves)`,
	};
}

function rewriteTypeLifetimeUnderSlicing(rf: RuleFinding, budget: SlicingBudgetContext | undefined): RuleFinding {
	if (!budget || rf.rule !== "type-lifetime" || budget.cogDelta >= 0 || budget.cycDelta <= budget.softMax) return rf;
	if (rf.message.includes("total_cyclomatic")) return rf;
	return {
		...rf,
		message: `${rf.message} (keep ONE shared struct and combine small step methods into cyc<=9/cog<=14 methods to stay within total_cyclomatic +${budget.hardMax})`,
	};
}

function collectCoveredParallelPairs(findings: RuleFinding[]): Set<string> {
	const covered = new Set<string>();
	for (const rf of findings) {
		if (rf.rule !== "parallel-method-structs") continue;
		const key = parallelPairKey(rf.symbol);
		if (key) covered.add(key);
	}
	return covered;
}

function isStructPairDupFinding(rf: RuleFinding): boolean {
	if (rf.rule !== "dup-code" || !rf.source) return false;
	return (
		rf.source.endsWith(":similar-struct") ||
		rf.source.endsWith(":duplicate-struct") ||
		rf.source.endsWith(":param-bag-mirror")
	);
}

function isSupersededByParallelRule(rf: RuleFinding, coveredPairs: Set<string>): boolean {
	if (coveredPairs.size === 0 || !isStructPairDupFinding(rf)) return false;
	const key = parallelPairKey(rf.symbol);
	return key !== null && coveredPairs.has(key);
}

export function resolveRuleTensions(
	before: QualityReport | null,
	after: QualityReport,
	findings: RuleFinding[],
	opts?: TopologyOptions,
): RuleFinding[] {
	if (findings.length === 0) return findings;
	const primary = selectPrimarySharedStruct(after, collectAddedPrivateTypes(before, after));
	const coveredPairs = collectCoveredParallelPairs(findings);
	const dupCandidates = [...findings, ...(after.ruleFindings ?? [])];
	const out: RuleFinding[] = [];
	for (const rf of findings) {
		if (isSupersededByParallelRule(rf, coveredPairs)) continue;
		const step1 = rewriteWideReturnTuple(rf, primary);
		const step2 = rewriteResidualHotspot(step1, opts?.slicingBudget, dupCandidates);
		out.push(rewriteTypeLifetimeUnderSlicing(step2, opts?.slicingBudget));
	}
	return out;
}

function addSymbolVariants(out: Set<string>, fnName: string): void {
	out.add(fnName);
	const parsed = normalizeMethodReceiver(fnName);
	if (parsed) {
		out.add(`${parsed.recv}.${parsed.method}`);
		out.add(`(*${parsed.recv}).${parsed.method}`);
	}
}

export function collectDiffAddedSymbols(
	before: QualityReport | null,
	after: QualityReport,
	addedFuncs?: FunctionMetric[],
): Set<string> {
	const out = new Set<string>();
	const baseFnKeys = new Set((before?.functions ?? []).map(fn => `${fn.file}::${fn.name}`));
	const newlyAddedFns = addedFuncs ?? after.functions.filter(fn => !baseFnKeys.has(`${fn.file}::${fn.name}`));
	for (const fn of newlyAddedFns) addSymbolVariants(out, fn.name);
	for (const t of collectAddedPrivateTypes(before, after)) out.add(t.name);
	const baseTypeNames = new Set((before?.prodTypes ?? []).map(t => t.name));
	for (const pt of after.prodTypes ?? []) {
		if (!baseTypeNames.has(pt.name)) out.add(pt.name);
	}
	return out;
}

