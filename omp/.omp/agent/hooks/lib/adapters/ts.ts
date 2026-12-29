import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { AnalyzeRequest, LanguageAdapter, SnapshotSettings } from "../adapters.ts";
import {
	AnalysisError,
	makeQualityReport,
	type FunctionMetric,
	type QualityReport,
	type QualitySummary,
	type RuleFinding,
} from "../quality.ts";
import { loadReferenceConfig, referenceSpecsForUnit } from "../reference.ts";

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const TS_IGNORE_SEGMENTS = [
	".git",
	"node_modules",
	"vendor",
	"dist",
	"build",
	"out",
	".next",
	"coverage",
	".cache",
	".turbo",
	".parcel-cache",
	".vercel",
	".svelte-kit",
	"testdata",
];

const TS_ANALYZER_VERSION = "1";

interface RawFuncMetric {
	file: string;
	name: string;
	line: number;
	cyclomatic?: number;
	cognitive?: number;
	param_count?: number;
	paramCount?: number;
	exported?: boolean;
	pass_through?: boolean;
	passThrough?: boolean;
	max_depth?: number;
	maxDepth?: number;
	callees?: number;
	call_depth?: number;
	callDepth?: number;
	closures?: number;
}

interface RawSingleUse {
	file: string;
	line: number;
	name: string;
	refs?: number;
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
	source?: string;
}

interface RawSymbol {
	file: string;
	line: number;
	name: string;
}

interface RawReport {
	production_lines?: number;
	productionLines?: number;
	functions?: RawFuncMetric[];
	single_use_types?: RawSingleUse[];
	single_use_structs?: RawSingleUse[];
	singleUse?: RawSingleUse[];
	spaced_subtests?: RawSpacedSubtest[];
	spacedSubtests?: RawSpacedSubtest[];
	suppressions?: RawDirective[];
	test_skips?: RawDirective[];
	testSkips?: RawDirective[];
	dead_private?: RawSymbol[];
	deadPrivate?: RawSymbol[];
}

const tsAdapter: LanguageAdapter = {
	id: "ts",
	extensions: TS_EXTENSIONS,

	ignores(path: string): boolean {
	const segments = normalizePath(path).split("/");
	return segments.some(seg => TS_IGNORE_SEGMENTS.includes(seg));
	},

	handlesFile(path: string): boolean {
		const norm = normalizePath(path);
		return hasTsExtension(norm) && !this.ignores(norm);
	},

	collectUnits(touchedPaths: string[]): string[] {
		const units = new Set<string>();
		for (const raw of touchedPaths) {
			const norm = normalizePath(raw);
			if (!this.handlesFile(norm)) continue;
			units.add(posix.dirname(norm));
		}
		return [...units];
	},

	isTestFile(path: string): boolean {
		const norm = normalizePath(path);
		const name = posix.basename(norm);
		const parts = norm.split("/");
		if (parts.includes("__tests__")) return true;
		const stem = name.replace(/\.(d\.)?(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i, "");
		return /\.(test|spec)$/i.test(stem);
	},

	snapshotSpec(): SnapshotSettings {
		return {
			extensions: TS_EXTENSIONS,
			shallow: false,
			ignoreSegments: [...TS_IGNORE_SEGMENTS],
		};
	},

	referenceSpecs(repoRoot: string, unitRel: string): SnapshotSettings[] {
		return referenceSpecsForUnit(
			repoRoot,
			unitRel,
			["package.json", "tsconfig.json", "jsconfig.json"],
			TS_EXTENSIONS,
			TS_IGNORE_SEGMENTS,
			false,
		);
	},

	async analyze(pi: ExtensionAPI, req: AnalyzeRequest): Promise<QualityReport> {
		const unitFiles = listTsFiles(req.unitDir, req.fileFilter);
		if (unitFiles.length === 0) return emptyReport();
		const configRoot = req.referenceRoot ?? req.repoRoot ?? req.cwd;
		const declaredTs = typescriptDeclared(configRoot, req.unitDir);
		const projectRoot = findTsProjectRoot(configRoot, req.unitDir);
		if (declaredTs && !findLocalBinary(projectRoot, "tsc")) {
			throw new AnalysisError(
				"typescript",
				`missing compiler for declared TypeScript project at ${projectRoot}; install project dependencies and rerun make install-tools`,
				"node_modules/.bin/tsc --noEmit",
				undefined,
			);
		}
		const fullCorpus = req.referenceCorpus !== undefined && req.referenceCorpus !== "unit";
		const referenceRoot = req.referenceRoot ?? req.unitDir;
		const unit = relative(referenceRoot, req.unitDir).replace(/\\/g, "/") || ".";
		const config = loadReferenceConfig(req.cwd);
		const analyzerPath = findTscheck();
		const args = [
			"-dir",
			referenceRoot,
			"-unit",
			unit,
			"-reference",
			req.referenceCorpus ?? "unit",
		];
		if (config.privateUnderscore) args.push("-underscore-private");
		if (config.testSkipWrappers.length > 0) args.push("-test-skip-wrappers", ...config.testSkipWrappers);
		args.push("-timeout-ms", String(config.analysisTimeoutMs));
		if (config.corpus === "repo" && config.roots.length > 0) {
			args.push("-reference-roots", ...config.roots);
		}
		if (req.fileFilter) args.push("-file", req.fileFilter);
		let res;
		try {
			res = await pi.exec("node", [analyzerPath, ...args], { cwd: req.cwd });
		} catch (err) {
			throw new AnalysisError("tscheck", err instanceof Error ? err.message : String(err), "tscheck analyze");
		}
		if (res.code !== 0 || !res.stdout.trim()) {
			throw new AnalysisError("tscheck", executableDetail(res, "tscheck"), "tscheck analyze", res.code);
		}
		let parsed: RawReport;
		try {
			parsed = JSON.parse(res.stdout) as RawReport;
		} catch {
			throw new AnalysisError("tscheck", "returned invalid JSON", "tscheck analyze", res.code);
		}
		const report = mapReport(parsed);
		let tscFindings: RuleFinding[] = [];
		let tscStatus = "not-declared";
		if (declaredTs) {
			const result = await runLocalTsc(pi, req, unitFiles, projectRoot);
			tscFindings = result.findings;
			tscStatus = result.status;
		}
		const lintFindings = await runLocalEslint(pi, req, unitFiles, projectRoot);
		const configNote = `tsc:${tscStatus};eslint:${lintFindings.status};underscore-private:${config.privateUnderscore}`;
		return {
			...report,
			metadata: {
				language: unitFiles.some(name => /\.(ts|tsx|mts|cts)$/i.test(name)) ? "typescript" : "javascript",
				analyzer: "tscheck",
				analyzerVersion: TS_ANALYZER_VERSION,
				fileScope: fullCorpus ? "unit-filtered-corpus" : "direct-files",
				referenceCorpus: req.referenceCorpus ?? "unit",
				diagnosticProfile: configNote,
				durationMs: (parsed.summary as QualitySummary & { elapsedMs?: number }).elapsedMs,
				filesLoaded: (parsed.summary as QualitySummary & { filesLoaded?: number }).filesLoaded,
			},
			ruleFindings: [...report.ruleFindings, ...tscFindings, ...lintFindings.findings],
		};
	},
};

function hasTsExtension(name: string): boolean {
	for (const ext of TS_EXTENSIONS) {
		if (name.endsWith(ext)) return true;
	}
	return false;
}

function normalizePath(path: string): string {
	return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function listTsFiles(unitDir: string, fileFilter?: string): string[] {
	let entries;
	try {
		entries = readdirSync(unitDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const names: string[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		if (!hasTsExtension(entry.name)) continue;
		if (fileFilter && entry.name !== fileFilter && !normalizePath(join(unitDir, entry.name)).endsWith(normalizePath(fileFilter))) continue;
		names.push(entry.name);
	}
	names.sort();
	const paths: string[] = [];
	for (const name of names) paths.push(join(unitDir, name));
	return paths;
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
		ruleFindings: [],
	});
}

function executableDetail(res: { code: number; stdout: string; stderr?: string }, tool: string): string {
	const stderr = typeof res.stderr === "string" ? res.stderr.trim() : "";
	return stderr || res.stdout.trim().split("\n")[0] || `exit code ${res.code}`;
}

function findTscheck(): string {
	let dir: string;
	try {
		dir = dirname(realpathSync(fileURLToPath(import.meta.url)));
	} catch {
		throw new AnalysisError("tscheck", "cannot locate source tree");
	}
	for (let depth = 0; depth < 12; depth++) {
		const candidate = join(dir, "tools", "tscheck", "tscheck.js");
		if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	throw new AnalysisError("tscheck", "cannot locate tools/tscheck/tscheck.js");
}

function findTsProjectRoot(configRoot: string, unitDir: string): string {
	const stop = resolve(configRoot);
	let dir = resolve(unitDir);
	for (;;) {
		if (
			existsSync(join(dir, "package.json")) ||
			existsSync(join(dir, "tsconfig.json")) ||
			existsSync(join(dir, "jsconfig.json"))
		) {
			return dir;
		}
		if (dir === stop || dirname(dir) === dir) return stop;
		dir = dirname(dir);
	}
}

function typescriptDeclared(cwd: string, unitDir: string): boolean {
	const projectRoot = findTsProjectRoot(cwd, unitDir);
	if (existsSync(join(projectRoot, "tsconfig.json"))) return true;
	const packagePath = join(projectRoot, "package.json");
	if (existsSync(packagePath)) {
		try {
			const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as {
				dependencies?: Record<string, string>;
				devDependencies?: Record<string, string>;
				peerDependencies?: Record<string, string>;
			};
			if (pkg.dependencies?.typescript || pkg.devDependencies?.typescript || pkg.peerDependencies?.typescript) return true;
	} catch {
		// A malformed manifest cannot hide a tsconfig; treat it as no package declaration.
	}
	}
	return false;
}

function findLocalBinary(projectRoot: string, name: string): string | null {
	const candidate = join(projectRoot, "node_modules", ".bin", name);
	return existsSync(candidate) ? candidate : null;
}

function findTsConfigFile(projectRoot: string): string | undefined {
	for (const name of ["tsconfig.json", "jsconfig.json"]) {
		if (existsSync(join(projectRoot, name))) return name;
	}
	return undefined;
}

function parseTscFindings(text: string, unitDir: string, outputRoot: string): RuleFinding[] {
	const findings: RuleFinding[] = [];
	const fileLine = /([^\s()]+)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s*(.+)$/gm;
	for (const match of text.matchAll(fileLine)) {
		const file = toProjectRel(match[1] ?? "", unitDir, outputRoot);
		if (file === null) continue;
		findings.push({
			rule: `ts:${match[4]}`,
			file,
			line: Number(match[2] ?? "1"),
			message: `${(match[5] ?? "").replace(/\s+/g, " ").trim()}`,
			source: "ts:tsc",
		});
	}
	return findings;
}

async function execTsc(
	pi: ExtensionAPI,
	tsc: string,
	args: string[],
	outputRoot: string,
	generated: GeneratedTsconfig | null,
): Promise<{ code: number; stdout: string; stderr?: string }> {
	try {
		return await pi.exec(tsc, args, { cwd: outputRoot });
	} catch (err) {
		if (generated) generated.cleanup();
		throw new AnalysisError("typescript", err instanceof Error ? err.message : String(err), "node_modules/.bin/tsc --noEmit");
	}
}

async function runLocalTsc(
	pi: ExtensionAPI,
	req: AnalyzeRequest,
	unitFiles: string[],
	projectRoot: string,
): Promise<{ findings: RuleFinding[]; status: string }> {
	const tsc = findLocalBinary(projectRoot, "tsc");
	if (!tsc) {
		throw new AnalysisError(
			"typescript",
			`missing compiler for declared TypeScript project at ${projectRoot}; install project dependencies and rerun make install-tools`,
			"node_modules/.bin/tsc --noEmit",
			undefined,
		);
	}
	const tsconfig = findTsConfigFile(projectRoot);
	const useProject = req.referenceCorpus !== undefined && req.referenceCorpus !== "unit" && tsconfig;
	const generated = useProject ? null : generateUnitTsconfig(tsconfig ? join(projectRoot, tsconfig) : undefined, unitFiles);
	const outputRoot = useProject ? projectRoot : dirname(unitFiles[0]);
	const args = ["-p", useProject ? tsconfig! : generated!.path, "--noEmit", "--pretty", "false"];
	const res = await execTsc(pi, tsc, args, outputRoot, generated);
	if (generated) generated.cleanup();
	const text = `${res.stdout}\n${res.stderr ?? ""}`;
	if (res.code !== 0 && !/error TS\d+/.test(text)) {
		throw new AnalysisError("typescript", executableDetail(res, "typescript"), "node_modules/.bin/tsc --noEmit", res.code);
	}
	return { findings: parseTscFindings(text, req.unitDir, outputRoot), status: "checked" };
}

interface GeneratedTsconfig {
	path: string;
	cleanup: () => void;
}

function generateUnitTsconfig(tsconfig: string | undefined, files: string[]): GeneratedTsconfig {
	const root = mkdtempSync(join(tmpdir(), "tscheck-unit-"));
	const configPath = join(root, "tsconfig.json");
	const relativeFiles: string[] = [];
	for (const file of files) relativeFiles.push(posix.relative(root, file));
	writeFileSync(
		configPath,
		JSON.stringify({
			...(tsconfig ? { extends: tsconfig.replace(/\\/g, "/") } : {}),
			compilerOptions: { noEmit: true, skipLibCheck: true },
			files: relativeFiles,
			include: [],
		}),
	);
	return {
		path: configPath,
		cleanup: rmSync.bind(null, root, { recursive: true, force: true }),
	};
}

function toProjectRel(file: string, unitDir: string, projectRoot: string): string | null {
	const normalized = file.replace(/\\/g, "/");
	const abs = isAbsolute(normalized) ? normalized : resolve(projectRoot, normalized);
	const rel = relative(unitDir, abs).replace(/\\/g, "/");
	if (rel === "" || rel.startsWith("..")) return null;
	return rel;
}

const ESLINT_CONFIG_FILES = [
	"eslint.config.js",
	"eslint.config.mjs",
	"eslint.config.cjs",
	".eslintrc",
	".eslintrc.js",
	".eslintrc.cjs",
	".eslintrc.json",
	".eslintrc.yml",
	".eslintrc.yaml",
];

function eslintConfigPresent(projectRoot: string): boolean {
	for (const name of ESLINT_CONFIG_FILES) {
		if (existsSync(join(projectRoot, name))) return true;
	}
	return false;
}

function eslintMessageToFinding(message: Record<string, unknown>, file: string): RuleFinding | null {
	if (message.fatal !== true && (typeof message.severity !== "number" || message.severity < 2)) return null;
	const ruleId = typeof message.ruleId === "string" && message.ruleId ? message.ruleId : "fatal";
	return {
		rule: `eslint:${ruleId}`,
		file,
		line: typeof message.line === "number" ? message.line : 1,
		message: String(message.message ?? "").replace(/\s+/g, " ").trim(),
		source: "ts:eslint",
	};
}

function collectEslintFindings(parsed: unknown, unitDir: string, projectRoot: string): RuleFinding[] {
	const findings: RuleFinding[] = [];
	const entries = Array.isArray(parsed) ? parsed : [];
	for (const entry of entries as Array<Record<string, unknown>>) {
		const filePath = typeof entry.filePath === "string" ? entry.filePath : "";
		const rel = toProjectRel(filePath, unitDir, projectRoot);
		if (rel === null) continue;
		const messages = Array.isArray(entry.messages) ? entry.messages : [];
		for (const message of messages as Array<Record<string, unknown>>) {
			const finding = eslintMessageToFinding(message, rel);
			if (finding) findings.push(finding);
		}
	}
	return findings;
}

function parseEslintOutput(stdout: string): unknown {
	try {
		return JSON.parse(stdout || "[]");
	} catch {
		return null;
	}
}

async function runLocalEslint(
	pi: ExtensionAPI,
	req: AnalyzeRequest,
	unitFiles: string[],
	projectRoot: string,
): Promise<{ findings: RuleFinding[]; status: string }> {
	const eslint = findLocalBinary(projectRoot, "eslint");
	if (!eslint || !eslintConfigPresent(projectRoot)) {
		return { findings: [], status: "not-configured" };
	}
	let res;
	try {
		res = await pi.exec(eslint, ["--format", "json", ...unitFiles], { cwd: projectRoot });
	} catch {
		return { findings: [], status: "failed-to-run" };
	}
	if (res.code !== 0 && res.code !== 1) return { findings: [], status: "failed" };
	const parsed = parseEslintOutput(res.stdout);
	return { findings: collectEslintFindings(parsed, req.unitDir, projectRoot), status: "checked" };
}

function mapReport(parsed: RawReport): QualityReport {
	const functions: FunctionMetric[] = (parsed.functions ?? []).map(fn => ({
		file: fn.file,
		name: fn.name,
		line: fn.line,
		cyclomatic: fn.cyclomatic ?? 0,
		cognitive: fn.cognitive ?? 0,
		paramCount: fn.param_count ?? fn.paramCount ?? 0,
		exported: Boolean(fn.exported),
		passThrough: Boolean(fn.pass_through ?? fn.passThrough),
		callDepth: fn.call_depth ?? fn.callDepth ?? 0,
		callees: fn.callees ?? 0,
		closures: fn.closures ?? 0,
		maxDepth: fn.max_depth ?? fn.maxDepth ?? 0,
		maxNestingDepth: fn.max_depth ?? fn.maxDepth ?? 0,
	}));
	const singleUse = (parsed.single_use_types ?? parsed.single_use_structs ?? parsed.singleUse ?? []).map(item => ({
		file: item.file,
		line: item.line,
		name: item.name,
		refs: item.refs ?? item.sig_refs ?? 0,
	}));
	const spacedSubtests = (parsed.spaced_subtests ?? parsed.spacedSubtests ?? []).map(hit => ({
		file: hit.file,
		line: hit.line,
		name: hit.name,
	}));
	const suppressions = (parsed.suppressions ?? []).map(hit => ({
		file: hit.file,
		line: hit.line,
		text: hit.text,
		source: hit.source ?? "tscheck:suppression",
	}));
	const testSkips = (parsed.test_skips ?? parsed.testSkips ?? []).map(hit => ({
		file: hit.file,
		line: hit.line,
		text: hit.text,
		source: hit.source ?? "tscheck:test-skip",
	}));
	const deadPrivate = (parsed.dead_private ?? parsed.deadPrivate ?? []).map(hit => ({
		file: hit.file,
		line: hit.line,
		name: hit.name,
	}));
	return makeQualityReport({
		productionLines: parsed.production_lines ?? parsed.productionLines ?? 0,
		functions,
		singleUse,
		spacedSubtests,
		suppressions,
		testSkips,
		deadPrivate,
	});
}

export { tsAdapter };
