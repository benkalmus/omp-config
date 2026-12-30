import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { posix } from "node:path";
import type { LanguageAdapter, AnalyzeRequest, SnapshotSettings } from "../adapters.ts";
import {
	AnalysisError,
	makeQualityReport,
	type QualityReport,
	type FunctionMetric,
	type SingleUseItem,
	type SubtestItem,
	type DirectiveItem,
	type SymbolItem,
	type RuleFinding,
} from "../quality.ts";

const IGNORE_SEGMENTS = [".git", "vendor", "node_modules", "testdata"];

interface RawFuncMetric {
	file: string;
	name: string;
	line: number;
	cyclomatic?: number;
	cognitive?: number;
	param_count?: number;
	exported?: boolean;
	pass_through?: boolean;
	max_depth?: number;
	callees?: number;
	call_depth?: number;
	closures?: number;
}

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

interface RawDirective {
	file: string;
	line: number;
	text: string;
}

interface RawSymbol {
	file: string;
	line: number;
	name: string;
}

interface RawRuleFinding {
	file: string;
	line: number;
	rule: string;
	message: string;
	source?: string;
	severity?: "error" | "advisory" | "commit-hint";
	symbol?: string;
	value?: number;
}

interface RawReport {
	production_lines?: number;
	functions?: RawFuncMetric[];
	single_use_structs?: RawSingleUse[];
	spaced_subtests?: RawSpacedSubtest[];
	nolints?: RawDirective[];
	test_skips?: RawDirective[];
	dead_unexported?: RawSymbol[];
	rule_findings?: RawRuleFinding[];
}

function normalizePath(path: string): string {
	return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

const goAdapter: LanguageAdapter = {
	id: "go",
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
		if (req.fileFilter) args.push("-file", req.fileFilter);
		let res: { code: number; stdout: string; stderr?: string };
		try {
		res = await pi.exec("astcheck", args, { cwd: req.cwd });
	} catch (err) {
		throw new AnalysisError("astcheck", err instanceof Error ? err.message : String(err), "astcheck analyze");
	}
	if (res.code !== 0 || !res.stdout) {
		const stderr = typeof res.stderr === "string" ? res.stderr.trim() : "";
		const detail =
			stderr || res.stdout.trim().split("\n")[0] || `exit code ${res.code}`;
		throw new AnalysisError("astcheck", detail, "astcheck analyze", res.code);
	}
		let parsed: RawReport;
		try {
			parsed = JSON.parse(res.stdout) as RawReport;
		} catch {
			throw new AnalysisError("astcheck", "returned invalid JSON");
		}
		return mapReport(parsed);
	},
};

function mapReport(parsed: RawReport): QualityReport {
	const functions: FunctionMetric[] = (parsed.functions ?? []).map(fn => ({
		file: fn.file,
		name: fn.name,
		line: fn.line,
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
		value: item.value,
	}));
	return {
		...makeQualityReport({
			productionLines: parsed.production_lines ?? 0,
			metadata: {
				language: "go",
				analyzer: "astcheck",
				analyzerVersion: "1",
				fileScope: "direct-files",
				referenceCorpus: "unit",
				diagnosticProfile: "astcheck",
			},
			functions,
			singleUse,
			spacedSubtests,
			suppressions,
			testSkips,
			deadPrivate,
			ruleFindings,
		}),
	};
}

export { goAdapter };
