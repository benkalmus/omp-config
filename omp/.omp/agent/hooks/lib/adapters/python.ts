import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readdirSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import type { AnalyzeRequest, LanguageAdapter, SnapshotSettings } from "../adapters.ts";
import {
	AnalysisError,
	makeQualityReport,
	type FunctionMetric,
	type QualityReport,
	type RuleFinding,
} from "../quality.ts";
import { canonicalize } from "../snapshot.ts";

const PYTHON_IGNORE_SEGMENTS = [
	".git",
	"node_modules",
	"vendor",
	"testdata",
	".venv",
	"venv",
	"__pycache__",
	".tox",
];

const RUFF_RULES = ["E722", "B006", "S110", "F401", "F841", "PT006"];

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

function normalizePath(path: string): string {
	return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function listPythonFiles(unitDir: string, fileFilter?: string): string[] {
	let entries;
	try {
		entries = readdirSync(unitDir, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries
		.filter(entry => entry.isFile() && entry.name.endsWith(".py"))
		.map(entry => entry.name)
		.filter(name => !fileFilter || name === fileFilter)
		.sort()
		.map(name => join(unitDir, name));
}

function toUnitRel(filename: string, unitDir: string, cwd: string): string | null {
	const normalized = filename.replace(/\\/g, "/");
	const abs = canonicalize(isAbsolute(normalized) ? normalized : resolve(cwd, normalized));
	const canonUnitDir = canonicalize(unitDir);
	const rel = relative(canonUnitDir, abs).replace(/\\/g, "/");
	return rel.startsWith("..") ? null : rel;
}

function emptyReport(): QualityReport {
	return makeQualityReport({
		productionLines: 0,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
	});
}

function executableDetail(res: { code: number; stdout: string; stderr?: string }, tool: string): string {
	const stderr = typeof res.stderr === "string" ? res.stderr.trim() : "";
	return stderr || res.stdout.trim().split("\n")[0] || `exit code ${res.code}`;
}

async function runRuff(
	pi: ExtensionAPI,
	req: AnalyzeRequest,
	files: string[],
): Promise<RuleFinding[]> {
	const cwd = req.repoRoot ?? req.cwd;
	const args = [
		"check",
		"--no-cache",
		"--output-format",
		"json",
		"--select",
		RUFF_RULES.join(","),
		...files,
	];
	let res;
	try {
		res = await pi.exec("ruff", args, { cwd });
	} catch (err) {
		throw new AnalysisError("ruff", `failed to run: ${err instanceof Error ? err.message : String(err)}`);
	}
	if ((res.code !== 0 && res.code !== 1) || !res.stdout.trim()) {
		throw new AnalysisError("ruff", executableDetail(res, "ruff"));
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(res.stdout);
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
		});
	}
	return findings;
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

async function runPyright(
	pi: ExtensionAPI,
	req: AnalyzeRequest,
	files: string[],
): Promise<RuleFinding[]> {
	const cwd = req.repoRoot ?? req.cwd;
	const args = ["--outputjson"];
	if (req.repoRoot) {
		args.push("--project", req.repoRoot);
		const pythonPath = findVenvPython(req.repoRoot);
		if (pythonPath) args.push("--pythonpath", pythonPath);
	}
	args.push(...files);
	let res;
	try {
		res = await pi.exec("pyright", args, { cwd });
	} catch (err) {
		throw new AnalysisError("pyright", `failed to run: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (res.code !== 0 && res.code !== 1) {
		throw new AnalysisError("pyright", executableDetail(res, "pyright"));
	}
	let parsed: RawPyrightReport;
	try {
		parsed = JSON.parse(res.stdout) as RawPyrightReport;
	} catch {
		throw new AnalysisError("pyright", "returned invalid JSON");
	}
	const diagnostics = parsed.generalDiagnostics ?? [];
	const findings: RuleFinding[] = [];
	for (const diag of diagnostics) {
		if (diag.severity !== "error") continue;
		const file = toUnitRel(diag.file ?? "", req.unitDir, cwd);
		if (file === null) continue;
		findings.push({
			rule: `pyright:${diag.rule ?? "error"}`,
			file,
			line: (diag.range?.start?.line ?? 0) + 1,
			message: (diag.message ?? "").replace(/\s+/g, " ").trim(),
		});
	}
	return findings;
}

async function runPycheck(
	pi: ExtensionAPI,
	req: AnalyzeRequest,
): Promise<QualityReport> {
	const args = ["-dir", req.unitDir];
	if (req.fileFilter) args.push("-file", req.fileFilter);
	let res;
	try {
		res = await pi.exec("pycheck", args, { cwd: req.cwd });
	} catch (err) {
		throw new AnalysisError("pycheck", `failed to run: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (res.code !== 0 || !res.stdout.trim()) {
		throw new AnalysisError("pycheck", executableDetail(res, "pycheck"));
	}
	let parsed: Partial<QualityReport>;
	try {
		parsed = JSON.parse(res.stdout) as Partial<QualityReport>;
	} catch {
		throw new AnalysisError("pycheck", "returned invalid JSON");
	}
	if (!parsed || typeof parsed !== "object" || !parsed.summary) {
		throw new AnalysisError("pycheck", "returned invalid JSON");
	}
	return {
		summary: parsed.summary,
		functions: (parsed.functions ?? []) as FunctionMetric[],
		singleUse: parsed.singleUse ?? [],
		spacedSubtests: parsed.spacedSubtests ?? [],
		suppressions: parsed.suppressions ?? [],
		testSkips: parsed.testSkips ?? [],
		deadPrivate: parsed.deadPrivate ?? [],
		ruleFindings: parsed.ruleFindings ?? [],
	};
}

export const pythonAdapter: LanguageAdapter = {
	id: "python",
	extensions: [".py"],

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
			extensions: [".py"],
			shallow: true,
			ignoreSegments: [...PYTHON_IGNORE_SEGMENTS],
		};
	},

	async analyze(pi: ExtensionAPI, req: AnalyzeRequest): Promise<QualityReport> {
		const files = listPythonFiles(req.unitDir, req.fileFilter);
		if (files.length === 0) return emptyReport();
		const report = await runPycheck(pi, req);
		const ruffFindings = await runRuff(pi, req, files);
		const pyrightFindings = await runPyright(pi, req, files);
		return {
			...report,
			ruleFindings: [...report.ruleFindings, ...ruffFindings, ...pyrightFindings],
		};
	},
};
