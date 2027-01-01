import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { posix } from "node:path";
import { boundedDeadlineTimeout, normalizePath, resolveExecutable, type LanguageAdapter, type AnalyzeRequest, type RawFuncMetric, type SnapshotSettings } from "../adapters.ts";
import { isExecTimeout } from "../index-compile.ts";
import {
	AnalysisError,
	makeQualityReport,
	type FileBudgetStat,
	type QualityReport,
	type FunctionMetric,
	type ProdTypeInfo,
	type SingleUseItem,
	type SubtestItem,
	type DirectiveItem,
	type SymbolItem,
	type RuleFinding,
} from "../quality.ts";

const IGNORE_SEGMENTS = [".git", "vendor", "node_modules", "testdata"];

interface RawSingleUse {
	file: string;
	line: number;
	name: string;
	sig_refs?: number;
}

interface RawSpacedSubtest {
	file: string;
	line: number;
	name: string;
}

interface RawSymbol {
	file: string;
	line: number;
	name: string;
}

type RawReport = Record<string, unknown> & {
	production_lines?: number;
	file_stats?: Record<string, FileBudgetStat>;
	functions?: RawFuncMetric[];
	test_functions?: RawSymbol[];
	single_use_structs?: RawSingleUse[];
	spaced_subtests?: RawSpacedSubtest[];
	nolints?: DirectiveItem[];
	test_skips?: DirectiveItem[];
	dead_unexported?: RawSymbol[];
	rule_findings?: RuleFinding[];
};

const goAdapter: LanguageAdapter = {
	id: "go",
	recursiveUnits: false,
	extensions: [".go"],

	ignores(path: string): boolean {
		const segments = normalizePath(path).split("/");
		return segments.some(seg => IGNORE_SEGMENTS.includes(seg));
	},

	handlesFile(path: string): boolean {
		const norm = normalizePath(path);
		return norm.endsWith(".go") && !this.ignores(norm);
	},

	collectUnits(touchedPaths: string[]): string[] {
		const units = new Set<string>();
		for (const raw of touchedPaths) {
			const norm = normalizePath(raw);
			if (!norm.endsWith(".go") || this.ignores(norm)) continue;
			units.add(posix.dirname(norm));
		}
		return [...units];
	},

	isTestFile(path: string): boolean {
		return normalizePath(path).endsWith("_test.go");
	},

	snapshotSpec(): SnapshotSettings {
		return {
			extensions: [".go"],
			shallow: true,
			ignoreSegments: [...IGNORE_SEGMENTS],
		};
	},

	async analyze(pi: ExtensionAPI, req: AnalyzeRequest): Promise<QualityReport> {
		const args = ["-dir", req.unitDir, "-shallow"];
		if (req.referenceConfig) {
			args.push(`-dup-interfaces=${req.referenceConfig.dupInterfaces}`);
			args.push(`-dup-configs=${req.referenceConfig.dupConfigs}`);
			args.push(`-min-file-cog=${req.referenceConfig.minNewFileCognitive}`);
			args.push(`-split-file-cog=${req.referenceConfig.splitFileCognitive}`);
			if (req.referenceConfig.dupInterfaceExcludeDirs.length > 0) {
				args.push("-dup-iface-exclude", req.referenceConfig.dupInterfaceExcludeDirs.join(","));
			}
		}
		if (req.fileFilter) args.push("-file", req.fileFilter);
		const timeout = boundedDeadlineTimeout(req.deadlineMs, req.referenceConfig?.analysisTimeoutMs ?? 30_000);
		const startedAt = Date.now();
		let res: { code: number; stdout: string; stderr?: string };
		try {
			res = await pi.exec(resolveExecutable("astcheck") ?? "astcheck", args, { cwd: req.cwd, timeout });
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			throw new AnalysisError("astcheck", detail, "astcheck analyze", undefined, isExecTimeout(-1, detail, Date.now() - startedAt, timeout));
		}
		if (res.code !== 0 || !res.stdout) {
			const stderr = typeof res.stderr === "string" ? res.stderr.trim() : "";
			const detail = stderr || res.stdout.trim().split("\n")[0] || `exit code ${res.code}`;
			throw new AnalysisError("astcheck", detail, "astcheck analyze", res.code, isExecTimeout(res.code, detail, Date.now() - startedAt, timeout));
		}
		return mapReport(parseGoReport(res.stdout));
	},
};

function parseGoReport(stdout: string): RawReport {
	try {
		return JSON.parse(stdout) as RawReport;
	} catch {
		throw new AnalysisError("astcheck", "returned invalid JSON");
	}
}

function mapReport(parsed: RawReport): QualityReport {
	const functions: FunctionMetric[] = (parsed.functions ?? []).map(fn => ({
		file: fn.file,
		name: fn.name,
		line: fn.line,
		...(fn.lines !== undefined ? { lines: fn.lines } : {}),
		cyclomatic: fn.cyclomatic ?? 0,
		cognitive: fn.cognitive ?? 0,
		paramCount: fn.param_count ?? 0,
		exported: Boolean(fn.exported),
		passThrough: Boolean(fn.pass_through),
		callDepth: fn.call_depth ?? 0,
		callees: fn.callees ?? 0,
		closures: fn.closures ?? 0,
		maxDepth: fn.max_depth ?? 0,
		maxNestingDepth: fn.max_depth ?? 0,
	}));
	const singleUse: SingleUseItem[] = (parsed.single_use_structs ?? []).map(s => ({
		file: s.file,
		line: s.line,
		name: s.name,
		refs: s.sig_refs ?? 0,
	}));
	const spacedSubtests: SubtestItem[] = (parsed.spaced_subtests ?? []).map(s => ({
		file: s.file,
		line: s.line,
		name: s.name,
	}));
	const suppressions: DirectiveItem[] = (parsed.nolints ?? []).map(hit => ({
		file: hit.file,
		line: hit.line,
		text: hit.text,
		source: "astcheck:nolint",
	}));
	const testSkips: DirectiveItem[] = (parsed.test_skips ?? []).map(hit => ({
		file: hit.file,
		line: hit.line,
		text: `t.${hit.text}()`,
		source: "astcheck:test-skip",
	}));
	const testFunctions: SymbolItem[] = (parsed.test_functions ?? []).map(sym => ({
		file: sym.file,
		line: sym.line,
		name: sym.name,
	}));
	const deadPrivate: SymbolItem[] = (parsed.dead_unexported ?? []).map(sym => ({
		file: sym.file,
		line: sym.line,
		name: sym.name,
	}));
	const ruleFindings: RuleFinding[] = (parsed.rule_findings ?? []).map(item => ({
		file: item.file,
		line: item.line,
		rule: item.rule,
		message: item.message,
		source: item.source,
		severity: item.severity,
		symbol: item.symbol,
		caller: item.caller,
		value: item.value,
		...(item.spanA ? { spanA: item.spanA } : {}),
		...(item.spanB ? { spanB: item.spanB } : {}),
	}));
	return {
		...makeQualityReport({
			productionLines: parsed.production_lines ?? 0,
			fileStats: parsed.file_stats,
			prodTypes: mapRawProdTypes(parsed.prod_types),
			metadata: {
				language: "go",
				analyzer: "astcheck",
				analyzerVersion: "1",
				fileScope: "direct-files",
				referenceCorpus: "unit",
				diagnosticProfile: "astcheck",
			},
			functions,
			testFunctions,
			singleUse,
			spacedSubtests,
			suppressions,
			testSkips,
			deadPrivate,
			ruleFindings,
		}),
	};
}

function optionalStringList(val: unknown): string[] | undefined {
	return Array.isArray(val) && val.length > 0 ? (val as string[]) : undefined;
}

function toProdTypeInfo(item: Record<string, unknown>): ProdTypeInfo {
	const statusFields = optionalStringList(item.status_fields);
	const bases = optionalStringList(item.bases);
	return {
		file: String(item.file ?? ""),
		line: Number(item.line ?? 1),
		name: String(item.name ?? ""),
		exported: Boolean(item.exported),
		fields: Number(item.fields ?? 0),
		methods: Array.isArray(item.methods) ? (item.methods as string[]) : [],
		...(statusFields ? { statusFields } : {}),
		...(bases ? { bases } : {}),
	};
}

function mapRawProdTypes(raw: unknown): ProdTypeInfo[] | undefined {
	return Array.isArray(raw) ? raw.map(toProdTypeInfo) : undefined;
}
export { goAdapter };
