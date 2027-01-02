import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readdirSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import {
	boundedDeadlineTimeout,
	buildUnitFileStats,
	execExternalTool,
	executableDetail,
	isDeadlineBelow,
	normalizePath,
	resolveExecutable,
	shouldRunExternalSource,
	type AnalyzeRequest,
	type LanguageAdapter,
	type SnapshotSettings,
} from "../adapters.ts";
import { isExecTimeout } from "../index-compile.ts";
import {
	AnalysisError,
	emptyQualityReport,
	makeQualityReport,
	type DirectiveItem,
	type FunctionMetric,
	type QualityReport,
	type QualitySummary,
	type RuleFinding,
	type SingleUseItem,
	type SubtestItem,
	type SymbolItem,
} from "../quality.ts";
import { loadReferenceConfig, referenceSpecsForUnit, type QualityReferenceConfig } from "../reference.ts";
import { isShellScriptPath } from "../shebang.ts";
import { canonicalize } from "../snapshot.ts";

const SH_EXTENSIONS = [".sh", ".bash", ".bats"];
const SH_IGNORE_SEGMENTS = [
	".git",
	"node_modules",
	"vendor",
	"third_party",
	"site-packages",
	"dist",
	"out",
	".venv",
	"venv",
	"__pycache__",
	"testdata",
];

const SH_TEST_FILE_RE = /^(?:.+\.bats|test_.+\.(?:sh|bash)|.+_test\.(?:sh|bash))$/i;
const SKIPPED_SHELLCHECK_CODES = new Set([1071, 1072, 1073]);
const ERROR_SHELLCHECK_CODES = new Set([2068, 2086, 2115, 2155, 2164, 2044, 2045, 2030, 2031, 2162]);

interface RawShellcheckComment {
	file?: string;
	line?: number;
	level?: string;
	code?: number;
	message?: string;
}

interface RawShellcheckReport {
	comments?: RawShellcheckComment[];
}

function listShellFiles(unitDir: string, fileFilter?: string): string[] {
	let entries;
	try {
		entries = readdirSync(unitDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const names: string[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		if (fileFilter && entry.name !== fileFilter) continue;
		if (!shAdapter.handlesFile(join(unitDir, entry.name))) continue;
		names.push(entry.name);
	}
	names.sort();
	return names.map(name => join(unitDir, name));
}

function shellcheckSeverity(level: string | undefined, code: number): "error" | "advisory" | null {
	if (SKIPPED_SHELLCHECK_CODES.has(code)) return null;
	if (level === "error" || ERROR_SHELLCHECK_CODES.has(code)) return "error";
	if (level === "warning") return "advisory";
	return null;
}

function mapShellcheckComment(
	item: RawShellcheckComment,
	unitRoot: string,
	cwd: string,
	ownedRmLines?: ReadonlySet<string>,
): RuleFinding | null {
	const code = item.code ?? 0;
	const severity = shellcheckSeverity(item.level, code);
	if (!severity || !item.file) return null;
	const normalized = item.file.replace(/\\/g, "/");
	const abs = isAbsolute(normalized) ? normalized : resolve(cwd, normalized);
	const rel = relative(unitRoot, canonicalize(abs)).replace(/\\/g, "/");
	if (rel.startsWith("..")) return null;
	const line = item.line ?? 1;
	if (code === 2115 && ownedRmLines?.has(`${rel}:${line}`)) return null;
	return {
		rule: `shellcheck:SC${code}`,
		file: rel,
		line,
		severity,
		message: (item.message ?? "").replace(/\s+/g, " ").trim(),
		source: "sh:shellcheck",
	};
}

export function parseShellcheckFindings(
	stdout: string,
	unitDir: string,
	cwd: string,
	ownedRmLines?: ReadonlySet<string>,
): RuleFinding[] {
	if (!stdout.trim()) return [];
	let parsed: RawShellcheckReport;
	try {
		parsed = JSON.parse(stdout) as RawShellcheckReport;
	} catch {
		throw new AnalysisError("shellcheck", "returned invalid JSON");
	}
	const unitRoot = canonicalize(unitDir);
	const findings: RuleFinding[] = [];
	for (const item of parsed.comments ?? []) {
		const finding = mapShellcheckComment(item, unitRoot, cwd, ownedRmLines);
		if (finding) findings.push(finding);
	}
	return findings;
}

async function execShellcheck(
	pi: ExtensionAPI,
	req: AnalyzeRequest,
	files: string[],
	skippedChecks: string[],
): Promise<string | null> {
	if (!shouldRunExternalSource(req, "sh:shellcheck")) return null;
	if (isDeadlineBelow(req.deadlineMs, 1_500)) {
		skippedChecks.push("sh:shellcheck");
		return null;
	}
	const bin = resolveExecutable("shellcheck") ?? "shellcheck";
	const args = ["-f", "json1", "-S", "info", ...files];
	const timeout = boundedDeadlineTimeout(req.deadlineMs, 12_000);
	const startedAt = Date.now();
	const res = await execExternalTool(pi, bin, args, req.cwd, timeout);
	if (res.code !== 0 && res.code !== 1) {
		const detail = executableDetail(res);
		if (res.threw || res.code === 127 || isExecTimeout(res.code, detail, Date.now() - startedAt, timeout)) {
			skippedChecks.push("sh:shellcheck");
			return null;
		}
		throw new AnalysisError("shellcheck", detail, "shellcheck -f json1 -S info", res.code);
	}
	return res.stdout;
}

function shcheckArgs(
	referenceRoot: string,
	unit: string,
	corpus: string,
	fileFilter: string | undefined,
	config: Pick<
		QualityReferenceConfig,
		| "analysisTimeoutMs"
		| "dupConfigs"
		| "minNewFileCognitive"
		| "splitFileCognitive"
		| "testSkipWrappers"
	>,
): string[] {
	const args = [
		"-dir",
		referenceRoot,
		"-unit",
		unit,
		"-reference",
		corpus,
	];
	if (corpus === "unit") args.push("-shallow");
	args.push(
		"-timeout-ms",
		String(config.analysisTimeoutMs),
		`-dup-configs=${config.dupConfigs}`,
		`-min-file-cog=${config.minNewFileCognitive}`,
		`-split-file-cog=${config.splitFileCognitive}`,
	);
	if (config.testSkipWrappers.length > 0) {
		args.push("-test-skip-wrappers", config.testSkipWrappers.join(","));
	}
	if (fileFilter) args.push("-file", fileFilter);
	return args;
}

function requiredArray<T>(raw: Record<string, unknown>, key: string): T[] {
	const value = raw[key];
	if (Array.isArray(value)) return value as T[];
	throw new AnalysisError("shcheck", `missing required report field (${key})`);
}

function mapDirectives(
	items: Array<{ file: string; line: number; directive?: string; text?: string; source?: string }>,
	fallbackSource: string,
): DirectiveItem[] {
	return items.map(hit => ({
		file: hit.file,
		line: hit.line,
		text: hit.text ?? hit.directive ?? "",
		source: hit.source ?? fallbackSource,
	}));
}

function parseShcheckReport(stdout: string): { report: QualityReport; elapsedMs?: number; filesLoaded?: number } {
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(stdout) as Record<string, unknown>;
	} catch {
		throw new AnalysisError("shcheck", "returned invalid JSON");
	}
	if (!parsed || typeof parsed !== "object" || !parsed.summary || typeof parsed.summary !== "object") {
		throw new AnalysisError("shcheck", "returned invalid JSON");
	}
	const summary = parsed.summary as QualitySummary & { elapsedMs?: number; filesLoaded?: number };
	const functions = requiredArray<FunctionMetric>(parsed, "functions").map(fn => ({
		...fn,
		maxNestingDepth: fn.maxDepth ?? 0,
	}));
	const report = makeQualityReport({
		productionLines: summary.productionLines ?? 0,
		functions,
		testFunctions: Array.isArray(parsed.testFunctions) ? (parsed.testFunctions as SymbolItem[]) : [],
		singleUse: requiredArray<SingleUseItem>(parsed, "singleUse"),
		spacedSubtests: requiredArray<SubtestItem>(parsed, "spacedSubtests"),
		suppressions: mapDirectives(requiredArray(parsed, "suppressions"), "shcheck:suppression"),
		testSkips: mapDirectives(requiredArray(parsed, "testSkips"), "shcheck:test-skip"),
		deadPrivate: requiredArray<SymbolItem>(parsed, "deadPrivate"),
		ruleFindings: requiredArray<RuleFinding>(parsed, "ruleFindings"),
	});
	return { report, elapsedMs: summary.elapsedMs, filesLoaded: summary.filesLoaded };
}

async function runShcheck(
	pi: ExtensionAPI,
	req: AnalyzeRequest,
	config: QualityReferenceConfig,
): Promise<{ report: QualityReport; elapsedMs?: number; filesLoaded?: number }> {
	const referenceRoot = req.referenceRoot ?? req.unitDir;
	const unit = relative(referenceRoot, req.unitDir).replace(/\\/g, "/") || ".";
	const corpus = req.referenceCorpus ?? "unit";
	const analyzerTimeout = boundedDeadlineTimeout(req.deadlineMs, config.analysisTimeoutMs);
	const execTimeout = analyzerTimeout + 1_000;
	const args = shcheckArgs(referenceRoot, unit, corpus, req.fileFilter, {
		...config,
		analysisTimeoutMs: analyzerTimeout,
	});
	const startedAt = Date.now();
	let res;
	try {
		res = await pi.exec(resolveExecutable("shcheck") ?? "shcheck", args, { cwd: req.cwd, timeout: execTimeout });
	} catch (err) {
		const raw = err instanceof Error ? err.message : String(err);
		const timedOut = isExecTimeout(-1, raw, Date.now() - startedAt, execTimeout);
		throw new AnalysisError(
			"shcheck",
			`missing executable; install or refresh shcheck with make install-tools in omp-config, or put $(go env GOPATH)/bin on PATH. ${raw}`,
			"shcheck analyze",
			undefined,
			timedOut,
		);
	}
	if (res.code !== 0 || !res.stdout.trim()) {
		const detail = executableDetail(res);
		throw new AnalysisError(
			"shcheck",
			detail,
			"shcheck analyze",
			res.code,
			isExecTimeout(res.code, detail, Date.now() - startedAt, execTimeout),
		);
	}
	return parseShcheckReport(res.stdout);
}

export const shAdapter: LanguageAdapter = {
	id: "sh",
	recursiveUnits: false,
	extensions: SH_EXTENSIONS,

	ignores(path: string): boolean {
		const segments = normalizePath(path).split("/");
		return segments.some(seg => SH_IGNORE_SEGMENTS.includes(seg));
	},

	handlesFile(path: string): boolean {
		return !this.ignores(path) && isShellScriptPath(path);
	},

	collectUnits(touchedPaths: string[]): string[] {
		const units = new Set<string>();
		for (const raw of touchedPaths) {
			if (!this.handlesFile(raw)) continue;
			units.add(posix.dirname(normalizePath(raw)));
		}
		return [...units];
	},

	isTestFile(path: string): boolean {
		const name = posix.basename(normalizePath(path));
		return SH_TEST_FILE_RE.test(name);
	},

	snapshotSpec(): SnapshotSettings {
		return {
			extensions: [...SH_EXTENSIONS],
			shallow: true,
			ignoreSegments: [...SH_IGNORE_SEGMENTS],
		};
	},

	referenceSpecs(repoRoot: string, unitRel: string) {
		return referenceSpecsForUnit(repoRoot, unitRel, [".omp-quality.json"], SH_EXTENSIONS, SH_IGNORE_SEGMENTS, true);
	},

	async analyze(pi: ExtensionAPI, req: AnalyzeRequest): Promise<QualityReport> {
		const fullCorpus = req.referenceCorpus !== undefined && req.referenceCorpus !== "unit";
		const unitFiles = listShellFiles(req.unitDir, req.fileFilter);
		if (unitFiles.length === 0) return emptyQualityReport();
		const config = req.referenceConfig ?? loadReferenceConfig(req.cwd);
		const skippedChecks: string[] = [];
		const { report, elapsedMs, filesLoaded } = await runShcheck(pi, req, config);
		const ownedRmLines = new Set(
			report.ruleFindings.filter(f => f.rule === "unsafe-rm-or-eval").map(f => `${f.file}:${f.line}`),
		);
		const shellcheckStdout = await execShellcheck(pi, req, unitFiles, skippedChecks);
		const shellcheckFindings =
			shellcheckStdout === null ? [] : parseShellcheckFindings(shellcheckStdout, req.unitDir, req.cwd, ownedRmLines);
		return {
			...report,
			fileStats: buildUnitFileStats(req.unitDir, unitFiles, report.functions),
			metadata: {
				language: "sh",
				analyzer: "shcheck",
				analyzerVersion: "1",
				fileScope: fullCorpus ? "unit-filtered-corpus" : "direct-files",
				referenceCorpus: req.referenceCorpus ?? "unit",
				diagnosticProfile: "shcheck+shellcheck",
				durationMs: elapsedMs,
				filesLoaded,
				...(skippedChecks.length > 0 ? { skippedChecks } : {}),
			},
			ruleFindings: [...report.ruleFindings, ...shellcheckFindings],
		};
	},
};
