import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
	adapterForPath,
	isHandledPath,
	listAdapters,
	type LanguageAdapter,
} from "../lib/adapters.ts";
import {
	diffReports,
	evaluateCombinedRefactorDelta,
	evaluateGateDelta,
	formatFindings,
	parseGateMode,
	shouldBlock,
	type GateFinding,
	type GateMode,
	type QualityDelta,
} from "../lib/quality.ts";
import { loadReferenceConfig, type QualityReferenceConfig } from "../lib/reference.ts";
import { diffTestCases, extractTestCases, formatTestCaseDiff, type TestCaseEntry } from "../lib/test-cases.ts";
import { isAdvisoryCategory } from "../lib/quality.ts";
import {
	canonicalize,
	resolveGitRoot,
	snapshotUnits,
	type SnapshotResult,
	type UnitSnapshotSpec,
} from "../lib/snapshot.ts";

const GATE_TAG = "[quality-gate]";
const GIT_COMMIT_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*commit\b/;
const GIT_COMMIT_ALL_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*commit\b[^\n]*(?:\s-[a-zA-Z]*a[a-zA-Z]*\b|\s--all\b)/;
const GIT_ADD_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*add\b/;
const EVAL_COMMIT_RE = /\.commit\s*\(/;
const LEADING_CD_RE = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*(?:&&|;|\n)/;
const GIT_C_DIR_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s+(?:-[A-Za-z]\s+\S+\s+)*commit\b/;
const GIT_ADD_SEGMENT_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*add\s+([^&|;\n]+)/g;

interface TouchedUnit {
	adapter: LanguageAdapter;
	relDir: string;
}

export function isGitCommitCommand(toolName: string, input: unknown): boolean {
	if (!input || typeof input !== "object") return false;
	if (toolName === "bash" && "command" in input) {
		return GIT_COMMIT_RE.test(String(input.command ?? ""));
	}
	if (toolName === "eval" && "code" in input) {
		return EVAL_COMMIT_RE.test(String(input.code ?? ""));
	}
	return false;
}

export function usesStagedIndex(toolName: string, input: unknown): boolean {
	if (toolName !== "bash" || !input || typeof input !== "object" || !("command" in input)) {
		return false;
	}
	const cmd = String(input.command ?? "");
	if (GIT_COMMIT_ALL_RE.test(cmd) || GIT_ADD_RE.test(cmd)) {
		return false;
	}
	return true;
}

function applyInputCwd(dir: string, input: object): string {
	if ("cwd" in input && typeof input.cwd === "string" && input.cwd.trim()) {
		return resolve(dir, input.cwd.trim());
	}
	return dir;
}

function applyMatch(dir: string, match: RegExpExecArray | null): string {
	const target = match?.[1] ?? match?.[2] ?? match?.[3];
	return target ? resolve(dir, target) : dir;
}

export function resolveTargetDir(toolName: string, input: unknown, fallbackCwd: string): string {
	let dir = fallbackCwd;
	if (!input || typeof input !== "object") return dir;
	dir = applyInputCwd(dir, input);
	if (toolName !== "bash" || !("command" in input)) return dir;
	const cmd = String(input.command ?? "");
	dir = applyMatch(dir, LEADING_CD_RE.exec(cmd));
	return applyMatch(dir, GIT_C_DIR_RE.exec(cmd));
}

function tokenizeArgs(raw: string): string[] {
	const tokens: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	for (const m of raw.matchAll(re)) {
		const tok = m[1] ?? m[2] ?? m[3];
		if (tok) tokens.push(tok);
	}
	return tokens;
}

const BROAD_ADD_FLAGS: Record<string, true> = { "-A": true, "--all": true, "-u": true, "--update": true, "-p": true, "--patch": true };

type AddToken =
	| { kind: "double-dash" }
	| { kind: "skip" }
	| { kind: "broad" }
	| { kind: "glob" }
	| { kind: "path"; path: string };

function classifyAddToken(tok: string, afterDoubleDash: boolean): AddToken {
	if (!afterDoubleDash && tok === "--") return { kind: "double-dash" };
	if (!afterDoubleDash && tok.startsWith("-")) {
		return BROAD_ADD_FLAGS[tok] ? { kind: "broad" } : { kind: "skip" };
	}
	if (tok === "." || tok === "./" || tok === "/" || /[*?[\]$`{~]/.test(tok)) return { kind: "glob" };
	return { kind: "path", path: tok };
}

function parseAddSegment(segment: string): string[] | null {
	const paths: string[] = [];
	let afterDoubleDash = false;
	for (const tok of tokenizeArgs(segment)) {
		const verdict = classifyAddToken(tok, afterDoubleDash);
		if (verdict.kind === "double-dash") {
			afterDoubleDash = true;
			continue;
		}
		if (verdict.kind === "broad" || verdict.kind === "glob") return null;
		if (verdict.kind === "skip") continue;
		paths.push(verdict.path);
	}
	return paths.length > 0 ? paths : null;
}

export function extractScopedAddPaths(toolName: string, input: unknown): string[] | null {
	if (toolName !== "bash" || !input || typeof input !== "object" || !("command" in input)) {
		return null;
	}
	const cmd = String(input.command ?? "");
	if (GIT_COMMIT_ALL_RE.test(cmd) || !GIT_ADD_RE.test(cmd)) return null;

	const paths: string[] = [];
	for (const m of cmd.matchAll(GIT_ADD_SEGMENT_RE)) {
		const segment = parseAddSegment(m[1] ?? "");
		if (!segment) return null;
		paths.push(...segment);
	}
	return paths.length > 0 ? paths : null;
}

function adapterReferenceSpecs(adapter: LanguageAdapter, repoRoot: string, unitRel: string): UnitSnapshotSpec[] {
	const fallback = { relDir: unitRel, ...adapter.snapshotSpec() };
	return (adapter.referenceSpecs?.(repoRoot, unitRel) ?? [fallback]).map(spec => ({ ...spec }));
}

function collectTouchedUnits(files: string[]): TouchedUnit[] {
	const units = new Map<string, TouchedUnit>();
	for (const adapter of listAdapters()) {
		for (const relDir of adapter.collectUnits(files)) {
			const key = `${adapter.id}|${relDir}`;
			if (!units.has(key)) units.set(key, { adapter, relDir });
		}
	}
	return [...units.values()];
}

function sortUnits(units: Map<string, TouchedUnit>): TouchedUnit[] {
	return [...units.values()].sort((a, b) => {
		if (a.relDir !== b.relDir) return a.relDir < b.relDir ? -1 : 1;
		return a.adapter.id < b.adapter.id ? -1 : a.adapter.id > b.adapter.id ? 1 : 0;
	});
}

function addUnits(units: Map<string, TouchedUnit>, touchedPaths: string[]): void {
	for (const unit of collectTouchedUnits(touchedPaths)) {
		const key = `${unit.adapter.id}|${unit.relDir}`;
		if (!units.has(key)) units.set(key, unit);
	}
}

async function listGitFiles(
	pi: ExtensionAPI,
	repoRoot: string,
	stagedOnly: boolean,
): Promise<{ files: string[]; error?: string }> {
	const args = stagedOnly
		? ["diff", "--cached", "--name-only", "--diff-filter=ACMRD"]
		: ["status", "--porcelain", "--untracked-files=all"];
	const res = await pi.exec("git", args, { cwd: repoRoot }).catch(err => ({
		code: 1,
		stdout: "",
		stderr: err instanceof Error ? err.message : String(err),
	}));
	if (res.code !== 0) {
		const detail = (res.stderr || res.stdout || `exit code ${res.code}`).trim().split("\n")[0];
		return { files: [], error: `git ${args[0]} failed (${detail})` };
	}
	if (!res.stdout.trim()) return { files: [] };
	const files: string[] = [];
	for (const line of res.stdout.split("\n")) {
		const rawPath = stagedOnly ? line.trim() : line.slice(3).trim();
		if (!rawPath) continue;
		files.push(...rawPath.split(" -> ").map(p => p.trim()).filter(Boolean));
	}
	return { files };
}

function relToRoot(canonRoot: string, canonTarget: string, rawAdd: string): string | null {
	const resolvedAdd = resolve(canonTarget, rawAdd);
	const rel = relative(canonRoot, resolvedAdd).replace(/\\/g, "/").replace(/\/+$/, "");
	if (!rel || rel.startsWith("..")) return null;
	return rel;
}

function addDirtyUnder(units: Map<string, TouchedUnit>, matchedFiles: Set<string>, dirtyFiles: string[], rel: string): boolean {
	const prefix = `${rel}/`;
	let matched = false;
	for (const file of dirtyFiles) {
		if (file === rel || file.startsWith(prefix)) {
			addUnits(units, [file]);
			matchedFiles.add(file);
			matched = true;
		}
	}
	return matched;
}

async function scopedAddUnits(
	pi: ExtensionAPI,
	repoRoot: string,
	targetDir: string,
	scopedAddPaths: string[],
): Promise<{ units: Map<string, TouchedUnit>; files: string[]; error?: string }> {
	const units = new Map<string, TouchedUnit>();
	const matchedFiles = new Set<string>();
	const canonRoot = canonicalize(repoRoot);
	const canonTarget = canonicalize(targetDir);
	const staged = await listGitFiles(pi, canonRoot, true);
	if (staged.error) return { units, files: [], error: staged.error };
	addUnits(units, staged.files);
	for (const f of staged.files) matchedFiles.add(f);
	const dirty = await listGitFiles(pi, canonRoot, false);
	if (dirty.error) return { units, files: [], error: dirty.error };
	let needsFullDirty = false;
	for (const rawAdd of scopedAddPaths) {
		const rel = relToRoot(canonRoot, canonTarget, rawAdd);
		if (rel === null || !addDirtyUnder(units, matchedFiles, dirty.files, rel)) {
			needsFullDirty = true;
			break;
		}
	}
	if (needsFullDirty) {
		addUnits(units, dirty.files);
		for (const f of dirty.files) matchedFiles.add(f);
	}
	return { units, files: [...matchedFiles] };
}

async function listTouchedUnits(
	pi: ExtensionAPI,
	repoRoot: string,
	targetDir: string,
	stagedOnly: boolean,
	scopedAddPaths: string[] | null,
): Promise<{ units: TouchedUnit[]; files: string[]; error?: string }> {
	if (scopedAddPaths && scopedAddPaths.length > 0) {
		const scoped = await scopedAddUnits(pi, repoRoot, targetDir, scopedAddPaths);
		return { units: sortUnits(scoped.units), files: scoped.files, error: scoped.error };
	}
	const listed = await listGitFiles(pi, repoRoot, stagedOnly);
	if (listed.error) return { units: [], files: [], error: listed.error };
	const units = new Map<string, TouchedUnit>();
	addUnits(units, listed.files);
	return { units: sortUnits(units), files: listed.files };
}

function isHandledTestFile(repoRel: string): boolean {
	const adapter = adapterForPath(repoRel);
	if (!adapter) return false;
	const base = repoRel.includes("/") ? repoRel.slice(repoRel.lastIndexOf("/") + 1) : repoRel;
	return adapter.isTestFile(base);
}

async function readGitObject(pi: ExtensionAPI, repoRoot: string, spec: string): Promise<string | null> {
	const res = await pi.exec("git", ["show", spec], { cwd: repoRoot }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
	return res.code === 0 ? res.stdout : null;
}

async function readCurrentTestSource(pi: ExtensionAPI, repoRoot: string, rel: string, stagedOnly: boolean): Promise<string | null> {
	if (stagedOnly) return readGitObject(pi, repoRoot, `:${rel}`);
	const abs = join(repoRoot, ...rel.split("/"));
	return existsSync(abs) ? readFileSync(abs, "utf8") : null;
}

async function collectCommitTestCaseDiff(
	pi: ExtensionAPI,
	repoRoot: string,
	files: string[],
	stagedOnly: boolean,
): Promise<{ summary: string; signature: string } | null> {
	const testFiles = files.filter(isHandledTestFile);
	if (testFiles.length === 0) return null;
	const beforeAll: TestCaseEntry[] = [];
	const afterAll: TestCaseEntry[] = [];
	for (const rel of testFiles) {
		const baseSrc = await readGitObject(pi, repoRoot, `HEAD:${rel}`);
		if (baseSrc !== null) beforeAll.push(...extractTestCases(rel, baseSrc));
		const curSrc = await readCurrentTestSource(pi, repoRoot, rel, stagedOnly);
		if (curSrc !== null) afterAll.push(...extractTestCases(rel, curSrc));
	}
	const diff = diffTestCases(beforeAll, afterAll);
	const summary = formatTestCaseDiff(diff);
	if (!summary) return null;
	return { summary, signature: diff.signature };
}

async function checkTestCasePause(
	pi: ExtensionAPI,
	repoRoot: string,
	listed: { files: string[]; error?: string },
	stagedOnly: boolean,
	mode: GateMode,
	confirmedTestSig: string | null,
): Promise<{ signature: string; reason: string } | null> {
	if (listed.error || mode === "advisory") return null;
	const tcCheck = await collectCommitTestCaseDiff(pi, repoRoot, listed.files, stagedOnly);
	if (!tcCheck || tcCheck.signature === confirmedTestSig) return null;
	return {
		signature: tcCheck.signature,
		reason:
			`${GATE_TAG} Test-case change check (one-shot confirmation): ${tcCheck.summary}\n` +
			`Verify that every removed or edited test case is intentional and behavior is still covered, then retry git commit.`,
	};
}

function collectSpecs(units: TouchedUnit[], repoRoot: string): UnitSnapshotSpec[] {
	const specByKey = new Map<string, UnitSnapshotSpec>();
	for (const unit of units) {
		for (const spec of adapterReferenceSpecs(unit.adapter, repoRoot, unit.relDir)) {
			specByKey.set(`${spec.relDir}|${spec.shallow ? "shallow" : "full"}|${spec.extensions.join(",")}`, spec);
		}
	}
	return [...specByKey.values()];
}

async function tryAnalyze(
	pi: ExtensionAPI,
	unit: TouchedUnit,
	req: Parameters<LanguageAdapter["analyze"]>[1],
): Promise<{ report?: Awaited<ReturnType<LanguageAdapter["analyze"]>>; error?: string }> {
	try {
		const report = await unit.adapter.analyze(pi, req);
		return { report };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

function unitError(unit: TouchedUnit, message: string): GateFinding {
	return { pkg: unit.relDir, severity: "universal", message };
}

function downgradeAdvisory(
	findings: GateFinding[],
	adapterId: string,
	referenceConfig: QualityReferenceConfig,
): GateFinding[] {
	if (!["python", "ts"].includes(adapterId) || referenceConfig.enforcement === "block") {
		return findings;
	}
	const blocking = new Set(referenceConfig.blockingCategories);
	return findings.map(finding =>
		finding.category && isAdvisoryCategory(finding.category) && !blocking.has(finding.category)
			? { ...finding, severity: "refactor" as const }
			: finding,
	);
}

async function analyzeUnit(
	pi: ExtensionAPI,
	unit: TouchedUnit,
	baseRoot: string,
	currentRoot: string,
	repoRoot: string,
	referenceConfig: QualityReferenceConfig,
): Promise<{ findings: GateFinding[]; reports: Array<{ pkg: string; diff: QualityDelta }> }> {
	const fullCorpus = referenceConfig.corpus !== "unit";
	const parts = unit.relDir.split("/");
	const unitExists = fullCorpus ? existsSync(join(currentRoot, ...parts)) : existsSync(resolve(repoRoot, unit.relDir));
	if (!unitExists) return { findings: [], reports: [] };

	const base = await tryAnalyze(pi, unit, {
		unitDir: join(baseRoot, ...parts),
		cwd: repoRoot,
		repoRoot: fullCorpus ? baseRoot : repoRoot,
		referenceRoot: fullCorpus ? baseRoot : undefined,
		referenceCorpus: referenceConfig.corpus,
	});
	if (base.error || !base.report) return { findings: [unitError(unit, base.error ?? "base analyze failed")], reports: [] };

	const current = await tryAnalyze(pi, unit, {
		unitDir: join(currentRoot, ...parts),
		cwd: repoRoot,
		repoRoot: fullCorpus ? currentRoot : repoRoot,
		referenceRoot: fullCorpus ? currentRoot : undefined,
		referenceCorpus: referenceConfig.corpus,
	});
	if (current.error || !current.report) return { findings: [unitError(unit, current.error ?? "current analyze failed")], reports: [] };

	const diff = diffReports(base.report, current.report);
	const unitFindings = downgradeAdvisory(evaluateGateDelta(unit.relDir, diff), unit.adapter.id, referenceConfig);
	return { findings: unitFindings, reports: [{ pkg: unit.relDir, diff }] };
}

async function analyzeCommit(
	pi: ExtensionAPI,
	repoRoot: string,
	units: TouchedUnit[],
	stagedOnly: boolean,
): Promise<{ findings: GateFinding[]; reports: Array<{ pkg: string; diff: QualityDelta }> }> {
	const referenceConfig = loadReferenceConfig(repoRoot);
	const specs = collectSpecs(units, repoRoot);

	let baseSnapshot: SnapshotResult;
	let currentSnapshot: SnapshotResult;
	try {
		baseSnapshot = await snapshotUnits(pi, repoRoot, { kind: "rev", rev: "HEAD" }, specs);
		currentSnapshot = stagedOnly
			? await snapshotUnits(pi, repoRoot, { kind: "index" }, specs)
			: await snapshotUnits(pi, repoRoot, { kind: "worktree" }, specs);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		const findings = units.map(unit => ({
			pkg: unit.relDir,
			severity: "universal" as const,
			message: `snapshot failed (${detail})`,
		}));
		return { findings, reports: [] };
	}

	const findings: GateFinding[] = [];
	const reports: Array<{ pkg: string; diff: QualityDelta }> = [];
	try {
		for (const unit of units) {
			const result = await analyzeUnit(pi, unit, baseSnapshot.root, currentSnapshot.root, repoRoot, referenceConfig);
			findings.push(...result.findings);
			reports.push(...result.reports);
		}
	} finally {
		baseSnapshot.cleanup();
		currentSnapshot.cleanup();
	}
	return { findings, reports };
}

async function resolveRepoRoot(pi: ExtensionAPI, targetDir: string): Promise<string> {
	const root = await resolveGitRoot(pi, targetDir);
	return root ? canonicalize(root) : canonicalize(targetDir);
}

export default function qualityGate(pi: ExtensionAPI): void {
	let mode: GateMode = parseGateMode(process.env.OMP_GATE_MODE || process.env.OMP_GO_GATE_MODE || "") ?? "strict";
	let pendingAdvisory: string | null = null;
	let confirmedTestSig: string | null = null;

	pi.registerCommand("gate", {
		description: "Configure pre-commit quality gate: /gate [advisory|strict|refactor|off|status]",
		handler: async (args, ctx) => {
			const trimmed = args.trim().toLowerCase();
			if (!trimmed || trimmed === "status") {
				ctx.ui.notify(`${GATE_TAG} mode=${mode}`, "info");
				return;
			}
			const parsed = parseGateMode(trimmed);
			if (!parsed) {
				ctx.ui.notify(`${GATE_TAG} unknown mode "${trimmed}". Use: advisory | strict | refactor | off`, "error");
				return;
			}
			mode = parsed;
			ctx.ui.notify(`${GATE_TAG} mode set to ${mode}`, "info");
		},
	});

	pi.on("session_start", async () => {
		pendingAdvisory = null;
		confirmedTestSig = null;
	});

	pi.on("tool_call", async (event, ctx) => {
		if (ctx.agent?.kind === "sub" || mode === "off") return;
		if (!isGitCommitCommand(event.toolName, event.input)) return;

		const targetDir = resolveTargetDir(event.toolName, event.input, ctx.cwd);
		const repoRoot = await resolveRepoRoot(pi, targetDir);
		const stagedOnly = usesStagedIndex(event.toolName, event.input);
		const scopedAddPaths = extractScopedAddPaths(event.toolName, event.input);
		const listed = await listTouchedUnits(pi, repoRoot, targetDir, stagedOnly, scopedAddPaths);
		let findings: GateFinding[];
		if (listed.error) {
			findings = [{ pkg: ".", severity: "universal", message: listed.error }];
		} else {
			if (listed.units.length === 0) return;
			const { findings: unitFindings, reports } = await analyzeCommit(pi, repoRoot, listed.units, stagedOnly);
			findings = [...unitFindings, ...evaluateCombinedRefactorDelta(reports)];
		}

		const summary = formatFindings(findings);
		if (shouldBlock(mode, findings)) {
			const tail = ctx.hasUI
				? `Fix the findings above or run "/gate advisory" to downgrade to non-blocking warnings.`
				: `Fix the findings above and retry git commit.`;
			return {
				block: true,
				reason: `${GATE_TAG} Blocked git commit in "${mode}" mode:\n${summary}\n${tail}`,
			};
		}
		const tcPause = await checkTestCasePause(pi, repoRoot, listed, stagedOnly, mode, confirmedTestSig);
		if (tcPause) {
			confirmedTestSig = tcPause.signature;
			return { block: true, reason: tcPause.reason };
		}
		confirmedTestSig = null;
		if (findings.length > 0) {
			pendingAdvisory = `${GATE_TAG} Advisory findings (mode=${mode}):\n${summary}`;
		}
	});

	pi.on("tool_result", async event => {
		if (!pendingAdvisory || !isGitCommitCommand(event.toolName, event.input)) return;
		const note = pendingAdvisory;
		pendingAdvisory = null;
		return { additionalContext: note };
	});
}
