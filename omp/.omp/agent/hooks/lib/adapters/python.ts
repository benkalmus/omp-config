import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readdirSync } from "node:fs";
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
	normalizeDelegatesTo,
	normalizeSymbolRefs,
	type FunctionMetric,
	type ProdTypeInfo,
	type QualityReport,
	type QualitySummary,
	type RuleFinding,
	type SymbolItem,
} from "../quality.ts";
import { loadReferenceConfig, referenceSpecsForUnit, type QualityReferenceConfig } from "../reference.ts";
import { canonicalize } from "../snapshot.ts";

const PYTHON_IGNORE_SEGMENTS = [
	".git",
	"node_modules",
	"vendor",
	"third_party",
	"site-packages",
	"testdata",
	".venv",
	"venv",
	"__pycache__",
	".tox",
	".eggs",
	"eggs",
];
const DEFAULT_RUFF_RULES = ["E722", "B006", "S110", "F401", "F841", "PT006"];
const STRICT_RUFF_RULES = [
	...DEFAULT_RUFF_RULES,
	"B008",
	"B905",
	"F403",
	"F405",
	"S112",
	"RUF100",
	"UP006",
];

interface RawRuffFinding {
	code?: string;
	name?: string;
	filename?: string;
	location?: { row?: number };
	message?: string;
}

interface RawPyrightDiagnostic {
	file?: string;
	severity?: string;
	message?: string;
	rule?: string;
	range?: { start?: { line?: number } };
}

interface RawPyrightReport {
	generalDiagnostics?: RawPyrightDiagnostic[];
}

function listPythonFiles(unitDir: string, fileFilter?: string): string[] {
	let entries;
	try {
		entries = readdirSync(unitDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const names: string[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		if (!entry.name.endsWith(".py") && !entry.name.endsWith(".pyi")) continue;
		if (fileFilter && entry.name !== fileFilter) continue;
		names.push(entry.name);
	}
	names.sort();
	const paths: string[] = [];
	for (const name of names) paths.push(join(unitDir, name));
	return paths;
}

function toUnitRel(filename: string, unitDir: string, cwd: string): string | null {
	const normalized = filename.replace(/\\/g, "/");
	const abs = isAbsolute(normalized) ? normalized : resolve(cwd, normalized);
	const rel = relative(canonicalize(unitDir), canonicalize(abs)).replace(/\\/g, "/");
	return rel.startsWith("..") ? null : rel;
}



function parseRuffFindings(stdout: string, req: AnalyzeRequest, cwd: string): RuleFinding[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		throw new AnalysisError("ruff", "returned invalid JSON");
	}
	if (!Array.isArray(parsed)) {
		throw new AnalysisError("ruff", "returned invalid JSON");
	}
	const findings: RuleFinding[] = [];
	for (const item of parsed as RawRuffFinding[]) {
		const file = toUnitRel(item.filename ?? "", req.unitDir, cwd);
		if (file === null) continue;
		const code = item.code ?? item.name ?? "unknown";
		findings.push({
			rule: `ruff:${code}`,
			file,
			line: item.location?.row ?? 1,
			message: (item.message ?? "").replace(/\s+/g, " ").trim(),
			source: "python:ruff",
		});
	}
	return findings;
}

async function runRuff(
	pi: ExtensionAPI,
	req: AnalyzeRequest,
	files: string[],
	config: QualityReferenceConfig,
	skippedChecks: string[],
): Promise<RuleFinding[]> {
	if (!shouldRunExternalSource(req, "python:ruff")) return [];
	if (isDeadlineBelow(req.deadlineMs, 1_500)) {
		skippedChecks.push("python:ruff");
		return [];
	}
	const cwd = req.cwd;
	const ruffRules = config.ruffProfile === "strict" ? STRICT_RUFF_RULES : DEFAULT_RUFF_RULES;
	const args = [
		"check",
		"--no-cache",
		"--output-format",
		"json",
		"--select",
		ruffRules.join(","),
		...files,
	];
	const timeout = boundedDeadlineTimeout(req.deadlineMs, 12_000);
	const startedAt = Date.now();
	const res = await execExternalTool(pi, "ruff", args, cwd, timeout);
	if (res.code !== 0 && res.code !== 1) {
		const detail = executableDetail(res);
		if (isExecTimeout(res.code, detail, Date.now() - startedAt, timeout)) {
			skippedChecks.push("python:ruff");
			return [];
		}
		if (res.threw) {
			throw new AnalysisError("ruff", `missing executable; install ruff and ensure it is on PATH (omp-config docs mention python -m pip install ruff or your package manager). ${detail}`, "ruff check");
		}
		throw new AnalysisError("ruff", detail, `ruff check --select ${ruffRules.join(",")}`, res.code);
	}
	if (!res.stdout.trim()) {
		throw new AnalysisError("ruff", executableDetail(res), `ruff check --select ${ruffRules.join(",")}`, res.code);
	}
	return parseRuffFindings(res.stdout, req, cwd);
}

function findVenvPython(repoRoot: string): string | null {
	const localCandidates = [
		join(repoRoot, ".venv", "bin", "python"),
		join(repoRoot, "venv", "bin", "python"),
		join(repoRoot, ".venv", "Scripts", "python.exe"),
	];
	for (const candidate of localCandidates) {
		if (existsSync(candidate)) return candidate;
	}
	const activeVenv = process.env.VIRTUAL_ENV;
	if (activeVenv) {
		const candidate = join(activeVenv, "bin", "python");
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

function toPyrightFinding(
	diag: RawPyrightDiagnostic,
	unitDir: string,
	cwd: string,
	profile: string,
): RuleFinding | null {
	const severity = diag.severity;
	if (severity !== "error" && !(profile === "strict" && severity === "warning")) return null;
	const file = toUnitRel(diag.file ?? "", unitDir, cwd);
	if (file === null) return null;
	const startLine = diag.range?.start?.line ?? 0;
	return {
		rule: `pyright:${diag.rule ?? "error"}`,
		file,
		line: startLine + 1,
		message: (diag.message ?? "").replace(/\s+/g, " ").trim(),
		source: "python:pyright",
	};
}

function parsePyrightFindings(stdout: string, req: AnalyzeRequest, cwd: string, profile: string): RuleFinding[] {
	let parsed: RawPyrightReport;
	try {
		parsed = JSON.parse(stdout) as RawPyrightReport;
	} catch {
		throw new AnalysisError("pyright", "returned invalid JSON");
	}
	const findings: RuleFinding[] = [];
	for (const diag of parsed.generalDiagnostics ?? []) {
		const finding = toPyrightFinding(diag, req.unitDir, cwd, profile);
		if (finding) findings.push(finding);
	}
	return findings;
}

async function runPyright(
	pi: ExtensionAPI,
	req: AnalyzeRequest,
	files: string[],
	config: QualityReferenceConfig,
	skippedChecks: string[],
): Promise<RuleFinding[]> {
	if (!shouldRunExternalSource(req, "python:pyright")) return [];
	if (isDeadlineBelow(req.deadlineMs, 1_500)) {
		skippedChecks.push("python:pyright");
		return [];
	}
	const cwd = req.cwd;
	const args = ["--outputjson"];
	if (req.repoRoot) {
		args.push("--project", req.repoRoot);
		const pythonPath = findVenvPython(req.repoRoot);
		if (pythonPath) args.push("--pythonpath", pythonPath);
	}
	args.push(...files);
	const timeout = boundedDeadlineTimeout(req.deadlineMs, 15_000);
	const startedAt = Date.now();
	const res = await execExternalTool(pi, "pyright", args, cwd, timeout);
	if (res.code !== 0 && res.code !== 1) {
		const detail = executableDetail(res);
		if (isExecTimeout(res.code, detail, Date.now() - startedAt, timeout)) {
			skippedChecks.push("python:pyright");
			return [];
		}
		if (res.threw) {
			throw new AnalysisError("pyright", `missing executable; install pyright and ensure it is on PATH (omp-config docs mention npm install -g pyright or your package manager). ${detail}`, "pyright --outputjson");
		}
		throw new AnalysisError("pyright", detail, "pyright --outputjson", res.code);
	}
	return parsePyrightFindings(res.stdout, req, cwd, config.pyrightProfile);
}

function pycheckArgs(
	referenceRoot: string,
	unit: string,
	fileFilter: string | undefined,
	config: Pick<
		QualityReferenceConfig,
		| "analysisTimeoutMs"
		| "corpus"
		| "roots"
		| "dupInterfaces"
		| "dupConfigs"
		| "dupInterfaceExcludeDirs"
		| "minNewFileCognitive"
		| "splitFileCognitive"
	>,
): string[] {
	const args = [
		"-dir",
		referenceRoot,
		"-unit",
		unit,
		"-timeout-ms",
		String(config.analysisTimeoutMs),
		`--dup-interfaces=${config.dupInterfaces}`,
		`--dup-configs=${config.dupConfigs}`,
		`--min-file-cog=${config.minNewFileCognitive}`,
		`--split-file-cog=${config.splitFileCognitive}`,
	];
	if (config.dupInterfaceExcludeDirs.length > 0) {
		args.push("--dup-iface-exclude", config.dupInterfaceExcludeDirs.join(","));
	}
	if (config.corpus === "repo" && config.roots.length > 0) {
		for (const root of config.roots) args.push("-reference-roots", root);
	}
	if (fileFilter) args.push("-file", fileFilter);
	return args;
}

function requiredArray<T>(raw: Record<string, unknown>, key: string): T[] {
	const value = raw[key];
	if (Array.isArray(value)) return value as T[];
	throw new AnalysisError("pycheck", `missing required report field (${key})`);
}

function normalizePyFunction(fn: FunctionMetric & { delegates_to?: unknown }): FunctionMetric {
	const delegatesTo = normalizeDelegatesTo(fn.delegatesTo ?? fn.delegates_to);
	if (!delegatesTo) return fn;
	const { delegates_to: _ignored, ...rest } = fn;
	return { ...rest, delegatesTo };
}

function parsePycheckReport(stdout: string): QualityReport {
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(stdout) as Record<string, unknown>;
	} catch {
		throw new AnalysisError("pycheck", "returned invalid JSON");
	}
	if (!parsed || typeof parsed !== "object" || !parsed.summary || typeof parsed.summary !== "object") {
		throw new AnalysisError("pycheck", "returned invalid JSON");
	}
	const symbolRefs = normalizeSymbolRefs(parsed.symbolRefs ?? parsed.symbol_refs);
	return {
		summary: parsed.summary as QualitySummary,
		...(Array.isArray(parsed.prodTypes) ? { prodTypes: parsed.prodTypes as ProdTypeInfo[] } : {}),
		...(symbolRefs !== undefined ? { symbolRefs } : {}),
		functions: requiredArray<FunctionMetric & { delegates_to?: unknown }>(parsed, "functions").map(normalizePyFunction),
		testFunctions: Array.isArray(parsed.testFunctions) ? (parsed.testFunctions as SymbolItem[]) : [],
		singleUse: requiredArray(parsed, "singleUse"),
		spacedSubtests: requiredArray(parsed, "spacedSubtests"),
		suppressions: requiredArray(parsed, "suppressions"),
		testSkips: requiredArray(parsed, "testSkips"),
		deadPrivate: requiredArray(parsed, "deadPrivate"),
		ruleFindings: requiredArray(parsed, "ruleFindings"),
	};
}

async function runPycheck(
	pi: ExtensionAPI,
	req: AnalyzeRequest,
	config: QualityReferenceConfig,
): Promise<QualityReport> {
	const referenceRoot = req.referenceRoot ?? req.unitDir;
	const unit = relative(referenceRoot, req.unitDir).replace(/\\/g, "/") || ".";
	const analyzerTimeout = boundedDeadlineTimeout(req.deadlineMs, config.analysisTimeoutMs);
	const execTimeout = analyzerTimeout + 1_000;
	const args = pycheckArgs(referenceRoot, unit, req.fileFilter, { ...config, analysisTimeoutMs: analyzerTimeout });
	const startedAt = Date.now();
	let res;
	try {
		res = await pi.exec(resolveExecutable("pycheck") ?? "pycheck", args, { cwd: req.cwd, timeout: execTimeout });
	} catch (err) {
		const raw = err instanceof Error ? err.message : String(err);
		const timedOut = isExecTimeout(-1, raw, Date.now() - startedAt, execTimeout);
		throw new AnalysisError("pycheck", `missing executable; install or refresh pycheck with make install-tools in omp-config, or put $(go env GOPATH)/bin on PATH. ${raw}`, "pycheck analyze", undefined, timedOut);
	}
	if (res.code !== 0 || !res.stdout.trim()) {
		const detail = executableDetail(res);
		throw new AnalysisError("pycheck", detail, "pycheck analyze", res.code, isExecTimeout(res.code, detail, Date.now() - startedAt, execTimeout));
	}
	return parsePycheckReport(res.stdout);
}

export const pythonAdapter: LanguageAdapter = {
	id: "python",
	recursiveUnits: true,
	extensions: [".py", ".pyi"],

	ignores(path: string): boolean {
	const segments = normalizePath(path).split("/");
	return segments.some(seg => PYTHON_IGNORE_SEGMENTS.includes(seg));
	},

	handlesFile(path: string): boolean {
		const norm = normalizePath(path);
		return norm.endsWith(".py") && !this.ignores(norm);
	},

	collectUnits(touchedPaths: string[]): string[] {
		const units = new Set<string>();
		for (const raw of touchedPaths) {
			const norm = normalizePath(raw);
			if (!norm.endsWith(".py") || this.ignores(norm)) continue;
			units.add(posix.dirname(norm));
		}
		return [...units];
	},

	isTestFile(path: string): boolean {
		const name = posix.basename(normalizePath(path));
		return name.startsWith("test_") || name.endsWith("_test.py") || name === "conftest.py";
	},

	snapshotSpec(): SnapshotSettings {
		return {
			extensions: [".py", ".pyi"],
			shallow: false,
			ignoreSegments: [...PYTHON_IGNORE_SEGMENTS],
		};
	},

	referenceSpecs(repoRoot: string, unitRel: string): SnapshotSettings[] {
		return referenceSpecsForUnit(repoRoot, unitRel, ["pyproject.toml", "setup.py", "setup.cfg"], [".py", ".pyi"], PYTHON_IGNORE_SEGMENTS, false);
	},

	async analyze(pi: ExtensionAPI, req: AnalyzeRequest): Promise<QualityReport> {
		const fullCorpus = req.referenceCorpus !== undefined && req.referenceCorpus !== "unit";
		const unitFiles = listPythonFiles(req.unitDir, req.fileFilter);
		if (unitFiles.length === 0) return emptyQualityReport();
		const config = req.referenceConfig ?? loadReferenceConfig(req.cwd);
		const skippedChecks: string[] = [];
		const report = await runPycheck(pi, req, config);
		const ruffFindings = await runRuff(pi, req, unitFiles, config, skippedChecks);
		const pyrightFindings = await runPyright(pi, req, unitFiles, config, skippedChecks);
		const mappedFns = report.functions.map(fn => ({ ...fn, maxNestingDepth: fn.maxDepth ?? 0 }));
		return {
			...report,
			fileStats: buildUnitFileStats(req.unitDir, unitFiles, mappedFns),
			functions: mappedFns,
			metadata: {
				language: "python",
				analyzer: "pycheck",
				analyzerVersion: "2",
				fileScope: fullCorpus ? "unit-filtered-corpus" : "direct-files",
				referenceCorpus: req.referenceCorpus ?? "unit",
				diagnosticProfile: `pyright-${config.pyrightProfile}+ruff-${config.ruffProfile}`,
				durationMs: (report.summary as QualitySummary & { elapsedMs?: number }).elapsedMs,
				filesLoaded: (report.summary as QualitySummary & { filesLoaded?: number }).filesLoaded,
				...(skippedChecks.length > 0 ? { skippedChecks } : {}),
			},
			ruleFindings: [...report.ruleFindings, ...ruffFindings, ...pyrightFindings],
		};
	},
};
