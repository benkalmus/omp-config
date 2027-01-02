import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
	boundedDeadlineTimeout,
	buildUnitFileStats,
	execExternalTool,
	executableDetail,
	isDeadlineBelow,
	normalizePath,
	shouldRunExternalSource,
	type AnalyzeRequest,
	type LanguageAdapter,
	type RawFuncMetric,
	type SnapshotSettings,
} from "../adapters.ts";
import { isExecTimeout } from "../index-compile.ts";
import {
	AnalysisError,
	emptyQualityReport,
	makeQualityReport,
	normalizeDelegatesTo,
	normalizeSymbolRefs,
	type DirectiveItem,
	type FunctionMetric,
	type ProdTypeInfo,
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
	"third_party",
	"site-packages",
	".venv",
	"venv",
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

interface RawSymbol {
	file: string;
	line: number;
	name: string;
}

const tsAdapter: LanguageAdapter = {
	id: "ts",
	recursiveUnits: true,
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
		if (unitFiles.length === 0) return emptyQualityReport();
		const configRoot = req.referenceRoot ?? req.repoRoot ?? req.cwd;
		const declaredTs = typescriptDeclared(configRoot, req.unitDir);
		const projectRoot = findTsProjectRoot(configRoot, req.unitDir);
		const tscBin = declaredTs ? findLocalBinary(projectRoot, "tsc") : null;
		if (declaredTs && !tscBin) {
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
		const config = req.referenceConfig ?? loadReferenceConfig(req.cwd);
		const analyzerTimeout = boundedDeadlineTimeout(req.deadlineMs, config.analysisTimeoutMs);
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
		args.push("-timeout-ms", String(analyzerTimeout));
		args.push(`-dup-interfaces=${config.dupInterfaces}`);
		args.push(`-dup-configs=${config.dupConfigs}`);
		args.push(`-min-file-cog=${config.minNewFileCognitive}`);
		args.push(`-split-file-cog=${config.splitFileCognitive}`);
		if (config.dupInterfaceExcludeDirs.length > 0) {
			args.push("-dup-iface-exclude", config.dupInterfaceExcludeDirs.join(","));
		}
		if (config.corpus === "repo" && config.roots.length > 0) {
			args.push("-reference-roots", ...config.roots);
		}
		if (req.fileFilter) args.push("-file", req.fileFilter);
		const execTimeout = analyzerTimeout + 1_000;
		const startedAt = Date.now();
		let res;
		try {
			res = await pi.exec("node", [analyzerPath, ...args], { cwd: req.cwd, timeout: execTimeout });
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			throw new AnalysisError("tscheck", detail, "tscheck analyze", undefined, isExecTimeout(-1, detail, Date.now() - startedAt, execTimeout));
		}
		if (res.code !== 0 || !res.stdout.trim()) {
			const detail = executableDetail(res);
			throw new AnalysisError("tscheck", detail, "tscheck analyze", res.code, isExecTimeout(res.code, detail, Date.now() - startedAt, execTimeout));
		}
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(res.stdout) as Record<string, unknown>;
		} catch {
			throw new AnalysisError("tscheck", "returned invalid JSON", "tscheck analyze", res.code);
		}
		const report = mapReport(parsed);
		const skippedChecks: string[] = [];
		const syntaxResult = tscBin
			? await runLocalTsc(pi, req, unitFiles, projectRoot, tscBin, skippedChecks)
			: await runNodeSyntaxCheck(pi, req, unitFiles, report.ruleFindings, skippedChecks);
		const lintFindings = await runLocalEslint(pi, req, unitFiles, projectRoot, skippedChecks);
		const syntaxNote = tscBin ? `tsc:${syntaxResult.status}` : `tsc:not-declared;node-check:${syntaxResult.status}`;
		const configNote = `${syntaxNote};eslint:${lintFindings.status};underscore-private:${config.privateUnderscore}`;
		const rawSummary = parsed.summary as (QualitySummary & { elapsedMs?: number }) | undefined;
		return {
			...report,
			fileStats: buildUnitFileStats(req.unitDir, unitFiles, report.functions),
			metadata: {
				language: unitFiles.some(name => /\.(ts|tsx|mts|cts)$/i.test(name)) ? "typescript" : "javascript",
				analyzer: "tscheck",
				analyzerVersion: TS_ANALYZER_VERSION,
				fileScope: fullCorpus ? "unit-filtered-corpus" : "direct-files",
				referenceCorpus: req.referenceCorpus ?? "unit",
				diagnosticProfile: configNote,
				durationMs: rawSummary?.elapsedMs,
				filesLoaded: (parsed.summary as QualitySummary & { filesLoaded?: number }).filesLoaded,
				...(skippedChecks.length > 0 ? { skippedChecks } : {}),
			},
			ruleFindings: [...report.ruleFindings, ...syntaxResult.findings, ...lintFindings.findings],
		};
	},
};

function hasTsExtension(name: string): boolean {
	for (const ext of TS_EXTENSIONS) {
		if (name.endsWith(ext)) return true;
	}
	return false;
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

function prepareTscInvocation(
	req: AnalyzeRequest,
	unitFiles: string[],
	projectRoot: string,
): { args: string[]; outputRoot: string; generated: GeneratedTsconfig | null } {
	const tsconfig = findTsConfigFile(projectRoot);
	const useProject = req.referenceCorpus !== undefined && req.referenceCorpus !== "unit" && Boolean(tsconfig);
	if (useProject && tsconfig) {
		return {
			args: ["-p", tsconfig, "--noEmit", "--pretty", "false"],
			outputRoot: projectRoot,
			generated: null,
		};
	}
	const generated = generateUnitTsconfig(tsconfig ? join(projectRoot, tsconfig) : undefined, unitFiles);
	return {
		args: ["-p", generated.path, "--noEmit", "--pretty", "false"],
		outputRoot: dirname(unitFiles[0]),
		generated,
	};
}

async function runLocalTsc(
	pi: ExtensionAPI,
	req: AnalyzeRequest,
	unitFiles: string[],
	projectRoot: string,
	tsc: string,
	skippedChecks: string[],
): Promise<{ findings: RuleFinding[]; status: string }> {
	if (!shouldRunExternalSource(req, "ts:tsc")) {
		return { findings: [], status: "clean-current-skip" };
	}
	if (isDeadlineBelow(req.deadlineMs, 1_500)) {
		skippedChecks.push("ts:tsc");
		return { findings: [], status: "deadline-skipped" };
	}
	const { args, outputRoot, generated } = prepareTscInvocation(req, unitFiles, projectRoot);
	const timeout = boundedDeadlineTimeout(req.deadlineMs, 15_000);
	const startedAt = Date.now();
	const res = await execExternalTool(pi, tsc, args, outputRoot, timeout);
	generated?.cleanup();
	const text = `${res.stdout}\n${res.stderr ?? ""}`;
	if (res.threw || (res.code !== 0 && !/error TS\d+/.test(text))) {
		const detail = executableDetail(res);
		if (isExecTimeout(res.code, detail, Date.now() - startedAt, timeout)) {
			skippedChecks.push("ts:tsc");
			return { findings: [], status: "timeout-skipped" };
		}
		throw new AnalysisError("typescript", detail, "node_modules/.bin/tsc --noEmit", res.threw ? undefined : res.code);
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

const PLAIN_JS_RE = /\.(?:js|mjs|cjs)$/i;

function collectPlainJsFiles(unitFiles: string[], unitDir: string, existingFindings: RuleFinding[]): string[] {
	const syntaxFiles = new Set<string>();
	for (const finding of existingFindings) {
		if (finding.rule === "ts:syntax" || finding.rule === "js:syntax") syntaxFiles.add(finding.file);
	}
	const out: string[] = [];
	for (const file of unitFiles) {
		if (!PLAIN_JS_RE.test(file)) continue;
		const rel = relative(unitDir, file).replace(/\\/g, "/");
		if (!syntaxFiles.has(rel)) out.push(file);
	}
	return out;
}

function parseNodeCheckFinding(text: string, file: string, unitDir: string): RuleFinding {
	const rel = relative(unitDir, file).replace(/\\/g, "/");
	const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
	const lineMatch = /:(\d+)\s*$/.exec(firstLine);
	const errMatch = /^(SyntaxError|ReferenceError|TypeError|Error):\s*(.+)$/m.exec(text);
	const message = errMatch ? `${errMatch[1]}: ${errMatch[2].trim()}` : (firstLine.trim() || "JavaScript syntax error");
	return {
		rule: "js:syntax",
		file: rel,
		line: lineMatch ? Number(lineMatch[1]) : 1,
		message,
		source: "js:node-check",
		severity: "error",
	};
}

async function runNodeSyntaxCheck(
	pi: ExtensionAPI,
	req: AnalyzeRequest,
	unitFiles: string[],
	existingFindings: RuleFinding[],
	skippedChecks: string[],
): Promise<{ findings: RuleFinding[]; status: string }> {
	const jsFiles = collectPlainJsFiles(unitFiles, req.unitDir, existingFindings);
	if (jsFiles.length === 0) return { findings: [], status: "not-applicable" };
	if (!shouldRunExternalSource(req, "js:node-check")) return { findings: [], status: "clean-current-skip" };
	if (isDeadlineBelow(req.deadlineMs, 1_000)) {
		skippedChecks.push("js:node-check");
		return { findings: [], status: "deadline-skipped" };
	}
	const findings: RuleFinding[] = [];
	for (const file of jsFiles) {
		if (isDeadlineBelow(req.deadlineMs, 500)) {
			skippedChecks.push("js:node-check");
			return { findings, status: "deadline-skipped" };
		}
		const timeout = boundedDeadlineTimeout(req.deadlineMs, 5_000);
		const startedAt = Date.now();
		const res = await execExternalTool(pi, "node", ["--check", file], req.unitDir, timeout);
		if (res.code === 0) continue;
		const detail = executableDetail(res);
		if (isExecTimeout(res.code, detail, Date.now() - startedAt, timeout)) {
			skippedChecks.push("js:node-check");
			return { findings, status: "timeout-skipped" };
		}
		findings.push(parseNodeCheckFinding(`${res.stderr ?? ""}\n${res.stdout}`, file, req.unitDir));
	}
	return { findings, status: "checked" };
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
	skippedChecks: string[],
): Promise<{ findings: RuleFinding[]; status: string }> {
	const eslint = findLocalBinary(projectRoot, "eslint");
	if (!eslint || !eslintConfigPresent(projectRoot)) return { findings: [], status: "not-configured" };
	if (!shouldRunExternalSource(req, "ts:eslint")) return { findings: [], status: "clean-current-skip" };
	if (isDeadlineBelow(req.deadlineMs, 1_500)) {
		skippedChecks.push("ts:eslint");
		return { findings: [], status: "deadline-skipped" };
	}
	const timeout = boundedDeadlineTimeout(req.deadlineMs, 10_000);
	const startedAt = Date.now();
	const res = await execExternalTool(pi, eslint, ["--format", "json", ...unitFiles], projectRoot, timeout);
	if (res.code !== 0 && res.code !== 1) {
		if (isExecTimeout(res.code, executableDetail(res), Date.now() - startedAt, timeout)) {
			skippedChecks.push("ts:eslint");
			return { findings: [], status: "timeout-skipped" };
		}
		return { findings: [], status: res.threw ? "failed-to-run" : "failed" };
	}
	const parsed = parseEslintOutput(res.stdout);
	if (parsed === null) return { findings: [], status: "failed" };
	return { findings: collectEslintFindings(parsed, req.unitDir, projectRoot), status: "checked" };
}

function firstNum(primary?: number, fallback?: number): number {
	return primary ?? fallback ?? 0;
}

function rawList<T>(raw: Record<string, unknown>, ...keys: string[]): T[] {
	for (const key of keys) {
		const value = raw[key];
		if (Array.isArray(value)) return value as T[];
	}
	throw new AnalysisError("tscheck", `missing required report field (${keys.join("|")})`);
}

function mapRawFunction(fn: RawFuncMetric): FunctionMetric {
	const depth = firstNum(fn.max_depth, fn.maxDepth);
	const delegatesTo = normalizeDelegatesTo(fn.delegatesTo ?? fn.delegates_to);
	return {
		file: fn.file,
		name: fn.name,
		line: fn.line,
		...(fn.lines !== undefined ? { lines: fn.lines } : {}),
		cyclomatic: fn.cyclomatic ?? 0,
		cognitive: fn.cognitive ?? 0,
		paramCount: firstNum(fn.param_count, fn.paramCount),
		exported: Boolean(fn.exported),
		passThrough: Boolean(fn.pass_through ?? fn.passThrough),
		callDepth: firstNum(fn.call_depth, fn.callDepth),
		callees: fn.callees ?? 0,
		closures: fn.closures ?? 0,
		maxDepth: depth,
		maxNestingDepth: depth,
		...(delegatesTo ? { delegatesTo } : {}),
	};
}

function mapReport(raw: Record<string, unknown>): QualityReport {
	const functions = rawList<RawFuncMetric>(raw, "functions").map(mapRawFunction);
	const singleUse = rawList<RawSingleUse>(raw, "single_use_types", "single_use_structs", "singleUse").map(item => ({
		file: item.file,
		line: item.line,
		name: item.name,
		refs: firstNum(item.refs, item.sig_refs),
	}));
	const spacedSubtests = rawList<RawSpacedSubtest>(raw, "spaced_subtests", "spacedSubtests").map(hit => ({
		file: hit.file,
		line: hit.line,
		name: hit.name,
	}));
	const suppressions = rawList<DirectiveItem>(raw, "suppressions").map(hit => ({
		file: hit.file,
		line: hit.line,
		text: hit.text,
		source: hit.source ?? "tscheck:suppression",
	}));
	const testSkips = rawList<DirectiveItem>(raw, "test_skips", "testSkips").map(hit => ({
		file: hit.file,
		line: hit.line,
		text: hit.text,
		source: hit.source ?? "tscheck:test-skip",
	}));
	const testFunctions = (Array.isArray(raw.testFunctions) ? (raw.testFunctions as RawSymbol[]) : []).map(hit => ({
		file: hit.file,
		line: hit.line,
		name: hit.name,
	}));
	const deadPrivate = rawList<RawSymbol>(raw, "dead_private", "deadPrivate").map(hit => ({
		file: hit.file,
		line: hit.line,
		name: hit.name,
	}));
	const ruleFindings = rawList<RuleFinding>(raw, "ruleFindings", "rule_findings");
	const prodTypes = Array.isArray(raw.prodTypes) ? (raw.prodTypes as ProdTypeInfo[]) : undefined;
	const symbolRefs = normalizeSymbolRefs(raw.symbolRefs ?? raw.symbol_refs);
	return makeQualityReport({
		productionLines: firstNum(raw.production_lines as number | undefined, raw.productionLines as number | undefined),
		...(prodTypes !== undefined ? { prodTypes } : {}),
		...(symbolRefs !== undefined ? { symbolRefs } : {}),
		functions,
		testFunctions,
		singleUse,
		spacedSubtests,
		suppressions,
		testSkips,
		deadPrivate,
		ruleFindings,
	});
}

export { tsAdapter };
