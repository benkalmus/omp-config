import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
	adapterForPath,
	adapterReferenceSpecs,
	isHandledPath,
	listAdapters,
	type AnalyzeRequest,
	type LanguageAdapter,
} from "../lib/adapters.ts";
import {
	diffReports,
	evaluateCombinedRefactorDelta,
	evaluateGateDelta,
	formatFindings,
	makeQualityReport,
	parseGateMode,
	shouldBlock,
	type GateFinding,
	type GateMode,
	type QualityDelta,
	type RuleFinding,
} from "../lib/quality.ts";
import { defaultReferenceConfig, parseReferenceConfig, type QualityReferenceConfig } from "../lib/reference.ts";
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
const GIT_VAL = `(?:"[^"]*"|'[^']*'|[^\\s"'])+`;
const GIT_OPT = `(?:-[Cc]\\s+${GIT_VAL}|--(?:git-dir|work-tree|namespace)\\s+${GIT_VAL}|--[\\w-]+(?:=${GIT_VAL})?|-[A-Za-z])`;
const GIT_COMMIT_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*commit(?=\\s|$)`);
const GIT_COMMIT_ALL_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*commit\\b[^\\n&|;]*(?:\\s-[a-zA-Z]*a[a-zA-Z]*\\b|\\s--all\\b)`);
const GIT_ADD_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*add(?=\\s|$)`);
const EVAL_COMMIT_RE = new RegExp(`\\.commit\\s*\\(|["']git["']\\s*,[^\\n\\]]*["']commit["']|\\bgit\\s+(?:${GIT_OPT}\\s+)*commit(?=\\s|$)`);
const NO_TESTS_TRAILER_RE = /\bNo-Tests:\s*\S+/i;
const ALLOW_TEST_EDIT_RE = /\bAllow-Test-Edit:\s*\S+/i;
const ALLOW_SLICING_RE = /\bAllow-Slicing:\s*\S+/i;
const ALLOW_THIN_PKG_RE = /\bAllow-Thin-Package:\s*\S+/i;
const ALLOW_EXPORT_RE = /\bAllow-Export:\s*\S+/i;
const COMMIT_FILE_FLAG_RE = /(?:^|\s)(?:-F|--file)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|(\S+))/;
const CD_CMD_RE = /(?:^|(?:&&|;|\n)\s*)cd\s+(?:-[LPe@]+\s+)*(?:--\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))(?=\s*(?:&&|;|\n))/g;
const GIT_C_DIR_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*-C\\s+(?:"([^"]+)"|'([^']+)'|(\\S+))\\s+(?:${GIT_OPT}\\s+)*commit(?=\\s|$)`);
const GIT_ADD_SEGMENT_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*add\\s+([^&|;\\n]+)`, "g");
const SHELL_ASSIGN_RE = /(?:^|[;\n&|]\s*)(?:export\s+)?([A-Za-z_]\w*)=(?:"([^"$`]*)"|'([^']*)'|([^\s;|&$`]+))/g;
const SHELL_VAR_RE = /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g;
const SHELL_PWD_RE = /\$\(\s*pwd\s*\)|`\s*pwd\s*`/g;
const UNRESOLVED_SHELL_RE = /[$`]/;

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

interface TargetDirResolution {
	rawTarget: string;
	targetDir: string;
	unresolved: boolean;
}

function expandTilde(raw: string): string {
	if (raw === "~") return homedir();
	if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
	return raw;
}

function expandShellPath(raw: string, currentDir: string, vars?: ReadonlyMap<string, string>): string {
	const withPwd = raw.replace(SHELL_PWD_RE, currentDir);
	const withVars = expandTilde(withPwd).replace(SHELL_VAR_RE, (full, braced?: string, bare?: string) => {
		const key = braced ?? bare ?? "";
		const val = vars?.get(key) ?? process.env[key];
		return val !== undefined && val !== "" ? val : full;
	});
	return expandTilde(withVars);
}

function parseInlineShellVars(cmd: string, baseDir: string): Map<string, string> {
	const vars = new Map<string, string>();
	for (const m of cmd.matchAll(SHELL_ASSIGN_RE)) {
		const rawVal = m[2] ?? m[3] ?? m[4];
		if (rawVal !== undefined) {
			vars.set(m[1], expandShellPath(rawVal, baseDir, vars));
		}
	}
	return vars;
}

function stepPathTarget(
	state: TargetDirResolution,
	rawToken: string | undefined,
	vars?: ReadonlyMap<string, string>,
): TargetDirResolution {
	if (!rawToken || state.unresolved) return state;
	const expanded = expandShellPath(rawToken, state.targetDir, vars);
	if (UNRESOLVED_SHELL_RE.test(expanded)) {
		return { rawTarget: rawToken, targetDir: resolve(state.targetDir, expanded), unresolved: true };
	}
	return { rawTarget: rawToken, targetDir: resolve(state.targetDir, expanded), unresolved: false };
}

function stepCdTarget(
	state: TargetDirResolution,
	rawToken: string | undefined,
	vars: ReadonlyMap<string, string>,
): TargetDirResolution {
	if (!rawToken || state.unresolved) return state;
	if (rawToken === "-") {
		return { rawTarget: rawToken, targetDir: state.targetDir, unresolved: true };
	}
	return stepPathTarget(state, rawToken, vars);
}

function resolveBashTarget(state: TargetDirResolution, cmd: string): TargetDirResolution {
	const commitMatch = GIT_COMMIT_RE.exec(cmd);
	const preCommit = commitMatch ? cmd.slice(0, commitMatch.index) : cmd;
	const vars = parseInlineShellVars(preCommit, state.targetDir);
	let cur = state;
	for (const cdMatch of preCommit.matchAll(CD_CMD_RE)) {
		cur = stepCdTarget(cur, cdMatch[1] ?? cdMatch[2] ?? cdMatch[3], vars);
	}
	const gitCMatch = GIT_C_DIR_RE.exec(cmd);
	return stepPathTarget(cur, gitCMatch?.[1] ?? gitCMatch?.[2] ?? gitCMatch?.[3], vars);
}

function resolveTargetDetails(toolName: string, input: unknown, fallbackCwd: string): TargetDirResolution {
	const baseExpanded = expandShellPath(fallbackCwd, fallbackCwd);
	let state: TargetDirResolution = {
		rawTarget: fallbackCwd,
		targetDir: baseExpanded,
		unresolved: !fallbackCwd || UNRESOLVED_SHELL_RE.test(baseExpanded),
	};
	if (!input || typeof input !== "object") return state;
	if ("cwd" in input && typeof input.cwd === "string" && input.cwd.trim()) {
		state = stepPathTarget(state, input.cwd.trim());
	}
	if (toolName !== "bash" || !("command" in input)) return state;
	return resolveBashTarget(state, String(input.command ?? ""));
}

export function resolveTargetDir(toolName: string, input: unknown, fallbackCwd: string): string {
	const resolved = resolveTargetDetails(toolName, input, fallbackCwd);
	return resolved.targetDir;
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

function classifyPreDashToken(tok: string): "broad" | "skip" | "path" {
	if (!tok.startsWith("-")) return "path";
	return BROAD_ADD_FLAGS[tok] ? "broad" : "skip";
}

function isBroadAddPath(tok: string): boolean {
	return tok === "." || tok === "./" || tok === "/" || /[*?[\]$`{~]/.test(tok);
}

function parseAddSegment(segment: string): string[] | null {
	const paths: string[] = [];
	const tokens = tokenizeArgs(segment);
	const dashIdx = tokens.indexOf("--");
	const preDash = dashIdx >= 0 ? tokens.slice(0, dashIdx) : tokens;
	const postDash = dashIdx >= 0 ? tokens.slice(dashIdx + 1) : [];
	for (const tok of preDash) {
		const kind = classifyPreDashToken(tok);
		if (kind === "broad") return null;
		if (kind === "skip") continue;
		if (isBroadAddPath(tok)) return null;
		paths.push(tok);
	}
	for (const tok of postDash) {
		if (isBroadAddPath(tok)) return null;
		paths.push(tok);
	}
	return paths.length > 0 ? paths : null;
}

function extractBashCommand(toolName: string, input: unknown): string | null {
	if (toolName !== "bash" || !input || typeof input !== "object" || !("command" in input)) {
		return null;
	}
	return String(input.command ?? "");
}

export function extractScopedAddPaths(toolName: string, input: unknown): string[] | null {
	const cmd = extractBashCommand(toolName, input);
	if (cmd === null || GIT_COMMIT_ALL_RE.test(cmd) || !GIT_ADD_RE.test(cmd)) return null;

	const paths: string[] = [];
	for (const m of cmd.matchAll(GIT_ADD_SEGMENT_RE)) {
		const segment = parseAddSegment(m[1] ?? "");
		if (!segment) return null;
		paths.push(...segment);
	}
	return paths.length > 0 ? paths : null;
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

async function execGitLines(
	pi: ExtensionAPI,
	repoRoot: string,
	args: string[],
): Promise<{ lines: string[]; error?: string }> {
	const res = await pi.exec("git", args, { cwd: repoRoot }).catch(err => ({
		code: 1,
		stdout: "",
		stderr: err instanceof Error ? err.message : String(err),
	}));
	if (res.code !== 0) {
		const detail = (res.stderr || res.stdout || `exit code ${res.code}`).trim().split("\n")[0];
		return { lines: [], error: `git ${args[0]} failed (${detail})` };
	}
	if (!res.stdout.trim()) return { lines: [] };
	return { lines: res.stdout.split("\n") };
}

function appendRenamePaths(files: string[], rawPath: string): void {
	if (!rawPath) return;
	for (const part of rawPath.split(" -> ")) {
		const trimmed = part.trim();
		if (trimmed) files.push(trimmed);
	}
}

async function listStagedGitFiles(pi: ExtensionAPI, repoRoot: string): Promise<{ files: string[]; error?: string }> {
	const res = await execGitLines(pi, repoRoot, ["diff", "--cached", "--name-only", "--diff-filter=ACMRD"]);
	if (res.error) return { files: [], error: res.error };
	const files: string[] = [];
	for (const line of res.lines) appendRenamePaths(files, line.trim());
	return { files };
}

async function listWorkingGitFiles(pi: ExtensionAPI, repoRoot: string): Promise<{ files: string[]; error?: string }> {
	const res = await execGitLines(pi, repoRoot, ["status", "--porcelain", "--untracked-files=all"]);
	if (res.error) return { files: [], error: res.error };
	const files: string[] = [];
	for (const line of res.lines) appendRenamePaths(files, line.slice(3).trim());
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
	const staged = await listStagedGitFiles(pi, canonRoot);
	if (staged.error) return { units, files: [], error: staged.error };
	addUnits(units, staged.files);
	for (const f of staged.files) matchedFiles.add(f);
	const dirty = await listWorkingGitFiles(pi, canonRoot);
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
	source: "index" | "worktree",
	scopedAddPaths: string[] | null,
): Promise<{ units: TouchedUnit[]; files: string[]; error?: string }> {
	if (scopedAddPaths && scopedAddPaths.length > 0) {
		const scoped = await scopedAddUnits(pi, repoRoot, targetDir, scopedAddPaths);
		return { units: sortUnits(scoped.units), files: scoped.files, error: scoped.error };
	}
	const listed = source === "index"
		? await listStagedGitFiles(pi, repoRoot)
		: await listWorkingGitFiles(pi, repoRoot);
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

const MAX_REFACTOR_CYCLOMATIC_DELTA = 14;


function checkSlicingPause(reports: Array<{ pkg: string; diff: QualityDelta }>): string | null {
	let totalCyc = 0;
	let totalCog = 0;
	for (const { diff } of reports) {
		totalCyc += diff.delta.total_cyclomatic;
		totalCog += diff.delta.total_cognitive;
	}
	if (totalCyc <= MAX_REFACTOR_CYCLOMATIC_DELTA || totalCog >= 0) return null;
	return (
		`${GATE_TAG} Micro-helper slicing check: total_cyclomatic grew +${totalCyc} (max +${MAX_REFACTOR_CYCLOMATIC_DELTA}) while total_cognitive dropped ${totalCog}.\n` +
		`Consolidate single-caller micro-helpers and unify duplicate branches, or include "Allow-Slicing: <reason>" in the commit message.`
	);
}

function extractCommitText(rawInput: unknown, targetDir: string): string {
	if (!rawInput || typeof rawInput !== "object") return "";
	const obj = rawInput as { command?: unknown; code?: unknown };
	const base = typeof obj.command === "string" ? obj.command : typeof obj.code === "string" ? obj.code : "";
	const fileMatch = COMMIT_FILE_FLAG_RE.exec(base);
	const msgPath = fileMatch?.[1] ?? fileMatch?.[2] ?? fileMatch?.[3];
	if (msgPath) {
		const abs = resolve(targetDir, msgPath);
		if (existsSync(abs)) {
			try {
				return `${base}\n${readFileSync(abs, "utf8")}`;
			} catch {
				// ignore unreadable file
			}
		}
	}
	return base;
}

async function checkMissingTestPause(
	pi: ExtensionAPI,
	repoRoot: string,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	stagedOnly: boolean,
): Promise<string | null> {
	const prodFiles = files.filter(f => adapterForPath(f) !== null && !isHandledTestFile(f));
	if (prodFiles.length === 0) return null;
	let absCog = 0;
	let absCyc = 0;
	for (const { diff } of reports) {
		absCog += Math.abs(diff.delta.total_cognitive);
		absCyc += Math.abs(diff.delta.total_cyclomatic);
	}
	if (absCog < 5 && absCyc < 5) return null;
	if (await hasRealTestCaseUpdate(pi, repoRoot, files, stagedOnly)) return null;
	const sorted = [...prodFiles].sort();
	return (
		`${GATE_TAG} Missing-test check: ${sorted.length} production file(s) changed with 0 added/updated test cases (${sorted.slice(0, 4).join(", ")}).\n` +
		`Add or update table-driven tests, or include "No-Tests: <reason>" in the commit message.`
	);
}

async function checkTestConfirmations(
	pi: ExtensionAPI,
	repoRoot: string,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	stagedOnly: boolean,
	commitText: string,
): Promise<string[]> {
	const msgs: string[] = [];
	if (!ALLOW_TEST_EDIT_RE.test(commitText)) {
		const tcCheck = await collectCommitTestCaseDiff(pi, repoRoot, files, stagedOnly);
		if (tcCheck) {
			msgs.push(
				`${GATE_TAG} Test-case change check: ${tcCheck.summary}\n` +
				`Verify every removed or edited test case is intentional and include "Allow-Test-Edit: <reason>" in the commit message.`,
			);
		}
	}
	if (!NO_TESTS_TRAILER_RE.test(commitText)) {
		const noTestMsg = await checkMissingTestPause(pi, repoRoot, files, reports, stagedOnly);
		if (noTestMsg) msgs.push(noTestMsg);
	}
	return msgs;
}

async function checkStructureConfirmations(
	pi: ExtensionAPI,
	repoRoot: string,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	stagedOnly: boolean,
	commitText: string,
): Promise<string[]> {
	const msgs: string[] = [];
	if (!ALLOW_SLICING_RE.test(commitText)) {
		const sliceMsg = checkSlicingPause(reports);
		if (sliceMsg) msgs.push(sliceMsg);
	}
	if (!ALLOW_THIN_PKG_RE.test(commitText)) {
		const thinPkgMsg = await checkThinNewPackagePause(pi, repoRoot, files, reports);
		if (thinPkgMsg) msgs.push(thinPkgMsg);
	}
	if (!ALLOW_EXPORT_RE.test(commitText)) {
		const overExpMsg = await checkOverExportedPause(pi, repoRoot, files, stagedOnly);
		if (overExpMsg) msgs.push(overExpMsg);
	}
	return msgs;
}

async function checkCommitConfirmations(
	pi: ExtensionAPI,
	repoRoot: string,
	listed: { files: string[]; error?: string },
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	stagedOnly: boolean,
	commitText: string,
): Promise<string | null> {
	if (listed.error) return null;
	const testMsgs = await checkTestConfirmations(pi, repoRoot, listed.files, reports, stagedOnly, commitText);
	const structMsgs = await checkStructureConfirmations(pi, repoRoot, listed.files, reports, stagedOnly, commitText);
	const msgs = [...testMsgs, ...structMsgs];
	return msgs.length > 0 ? msgs.join("\n") : null;
}

function hasUnmatchedTestCase(beforeCases: TestCaseEntry[], afterCases: TestCaseEntry[]): boolean {
	const beforeCounts = new Map<string, number>();
	for (const c of beforeCases) {
		const k = `${c.name}|${c.bodyHash}`;
		beforeCounts.set(k, (beforeCounts.get(k) ?? 0) + 1);
	}
	for (const c of afterCases) {
		const k = `${c.name}|${c.bodyHash}`;
		const rem = beforeCounts.get(k) ?? 0;
		if (rem > 0) beforeCounts.set(k, rem - 1);
		else return true;
	}
	return false;
}

async function hasRealTestCaseUpdate(
	pi: ExtensionAPI,
	repoRoot: string,
	files: string[],
	stagedOnly: boolean,
): Promise<boolean> {
	for (const rel of files.filter(isHandledTestFile)) {
		const curSrc = await readCurrentTestSource(pi, repoRoot, rel, stagedOnly);
		if (curSrc === null) continue;
		const afterCases = extractTestCases(rel, curSrc);
		if (afterCases.length === 0) continue;
		const baseSrc = (await readGitObject(pi, repoRoot, `HEAD:${rel}`)) ?? "";
		if (hasUnmatchedTestCase(extractTestCases(rel, baseSrc), afterCases)) return true;
	}
	return false;
}

async function checkHardMissingTests(
	pi: ExtensionAPI,
	repoRoot: string,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	source: "index" | "worktree",
	commitText: string,
): Promise<GateFinding[]> {
	if (process.env.OMP_GATE_ALLOW_NO_TESTS === "1") return [];
	if (NO_TESTS_TRAILER_RE.test(commitText)) return [];
	const prodFiles = files.filter(f => adapterForPath(f) !== null && !isHandledTestFile(f));
	if (prodFiles.length === 0) return [];
	let absCog = 0;
	let absCyc = 0;
	for (const { diff } of reports) {
		absCog += Math.abs(diff.delta.total_cognitive);
		absCyc += Math.abs(diff.delta.total_cyclomatic);
	}
	if (absCog < 10 && absCyc < 10) return [];
	if (await hasRealTestCaseUpdate(pi, repoRoot, files, source === "index")) return [];
	return [
		{
			pkg: ".",
			severity: "universal",
			category: "missing-tests",
			message: `large production change (|cog|=${absCog}, |cyc|=${absCyc}) with 0 added/updated test cases; add table-driven tests or include a "No-Tests: <reason>" commit trailer`,
			details: prodFiles.slice(0, 6),
		},
	];
}

function groupGoProdDirs(files: string[]): string[] {
	const dirs = new Set<string>();
	for (const rel of files) {
		if (rel.endsWith(".go") && !rel.endsWith("_test.go")) {
			const dir = dirname(rel);
			if (dir !== ".") dirs.add(dir);
		}
	}
	return [...dirs];
}

async function checkThinNewPackagePause(
	pi: ExtensionAPI,
	repoRoot: string,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): Promise<string | null> {
	const newPkgs: string[] = [];
	const byPkg = new Map(reports.map(r => [r.pkg, r.diff]));
	for (const dir of groupGoProdDirs(files)) {
		const headRes = await execGitLines(pi, repoRoot, ["ls-tree", "--name-only", "HEAD", "--", dir]);
		if (!headRes.error && headRes.lines.some(line => line.trim() !== "")) continue;
		const diff = byPkg.get(dir);
		if (!diff) continue;
		const prodLines = diff.delta.production_lines;
		const funcs = diff.functions.added.length;
		if (funcs <= 2 || prodLines < 40) newPkgs.push(`${dir} (${funcs} func(s), ${prodLines} prod lines)`);
	}
	if (newPkgs.length === 0) return null;
	return (
		`${GATE_TAG} Thin new package check: ${newPkgs.join(", ")}.\n` +
		`Keep helpers in an existing owning package or include "Allow-Thin-Package: <reason>" in the commit message.`
	);
}

function goPackageNameOf(src: string): string | null {
	const m = /^package\s+([A-Za-z_]\w*)/m.exec(src);
	return m && m[1] !== "main" ? m[1] : null;
}

function newExportedGoSymbols(curSrc: string, baseSrc: string): string[] {
	const decls = [
		...[...curSrc.matchAll(/^func\s+([A-Z]\w*)\s*\(/gm)].map(m => m[1]),
		...[...curSrc.matchAll(/^type\s+([A-Z]\w*)\b/gm)].map(m => m[1]),
	];
	return [...new Set(decls)].filter(sym => !new RegExp(`^(?:func|type)\\s+${sym}\\b`, "m").test(baseSrc));
}

async function hasExternalGoCaller(
	pi: ExtensionAPI,
	repoRoot: string,
	pkgDir: string,
	qualified: string,
	stagedOnly: boolean,
): Promise<boolean> {
	const grepArgs = ["grep", "-l", ...(stagedOnly ? [] : ["--untracked"]), "-F", qualified, "--", "*.go"];
	const grepRes = await execGitLines(pi, repoRoot, grepArgs);
	return grepRes.lines.map(s => s.trim()).some(s => s && dirname(s) !== pkgDir);
}

async function checkOverExportedPause(
	pi: ExtensionAPI,
	repoRoot: string,
	files: string[],
	stagedOnly: boolean,
): Promise<string | null> {
	const overExported: string[] = [];
	for (const rel of files.filter(f => f.endsWith(".go") && !f.endsWith("_test.go") && dirname(f) !== ".")) {
		const curSrc = await readCurrentTestSource(pi, repoRoot, rel, stagedOnly);
		const pkgName = curSrc ? goPackageNameOf(curSrc) : null;
		if (!curSrc || !pkgName) continue;
		const baseSrc = (await readGitObject(pi, repoRoot, `HEAD:${rel}`)) ?? "";
		for (const sym of newExportedGoSymbols(curSrc, baseSrc)) {
			if (!(await hasExternalGoCaller(pi, repoRoot, dirname(rel), `${pkgName}.${sym}`, stagedOnly))) {
				overExported.push(`${rel}: ${pkgName}.${sym}`);
			}
		}
	}
	if (overExported.length === 0) return null;
	return (
		`${GATE_TAG} Over-exported symbol check: ${overExported.slice(0, 6).join(", ")} have 0 external package callers.\n` +
		`Unexport internal helpers/types or include "Allow-Export: <reason>" in the commit message.`
	);
}

function readGoModulePath(repoRoot: string): string | null {
	const goMod = join(repoRoot, "go.mod");
	if (!existsSync(goMod)) return null;
	const m = /^module\s+(\S+)/m.exec(readFileSync(goMod, "utf8"));
	return m ? m[1] : null;
}

function extractGoImports(src: string): Set<string> {
	const imps = new Set<string>();
	for (const block of src.matchAll(/\bimport\s*\(([\s\S]*?)\)/g)) {
		for (const m of block[1].matchAll(/"([^"\s]+)"/g)) imps.add(m[1]);
	}
	for (const m of src.matchAll(/^import\s+(?:[A-Za-z_.]\w*\s+)?"([^"\s]+)"/gm)) {
		imps.add(m[1]);
	}
	return imps;
}

function diffInternalImports(rel: string, baseSrc: string, curSrc: string, modPath: string): string[] {
	const baseImps = extractGoImports(baseSrc);
	const added: string[] = [];
	for (const imp of extractGoImports(curSrc)) {
		if (imp.startsWith(`${modPath}/`) && !baseImps.has(imp)) added.push(`${rel}: ${imp}`);
	}
	return added;
}

async function collectRepoScopeAdvisories(
	pi: ExtensionAPI,
	repoRoot: string,
	files: string[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	stagedOnly: boolean,
): Promise<GateFinding[]> {
	const modPath = readGoModulePath(repoRoot);
	const isRefactor = reports.reduce((s, r) => s + r.diff.delta.total_cognitive, 0) < 0;
	if (!modPath || !isRefactor) return [];
	const newImports: string[] = [];
	for (const rel of files.filter(f => f.endsWith(".go") && !f.endsWith("_test.go"))) {
		const curSrc = await readCurrentTestSource(pi, repoRoot, rel, stagedOnly);
		if (!curSrc) continue;
		const baseSrc = (await readGitObject(pi, repoRoot, `HEAD:${rel}`)) ?? "";
		newImports.push(...diffInternalImports(rel, baseSrc, curSrc, modPath));
	}
	if (newImports.length === 0) return [];
	return [{
		pkg: ".",
		severity: "advisory",
		category: "internal-import-fanout",
		message: `${newImports.length} new internal package import(s) added during refactor`,
		details: newImports.slice(0, 6),
	}];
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

function buildUnitRequest(
	unitDir: string,
	snapshotRoot: string,
	repoRoot: string,
	referenceConfig: QualityReferenceConfig,
): AnalyzeRequest {
	const fullCorpus = referenceConfig.corpus !== "unit";
	return {
		unitDir,
		cwd: repoRoot,
		repoRoot: fullCorpus ? snapshotRoot : repoRoot,
		referenceRoot: fullCorpus ? snapshotRoot : undefined,
		referenceCorpus: referenceConfig.corpus,
		referenceConfig,
	};
}

async function analyzeUnit(
	pi: ExtensionAPI,
	unit: TouchedUnit,
	baseRoot: string,
	currentRoot: string,
	repoRoot: string,
	referenceConfig: QualityReferenceConfig,
): Promise<{ findings: GateFinding[]; reports: Array<{ pkg: string; diff: QualityDelta }> }> {
	const parts = unit.relDir.split("/");
	const checkPath = referenceConfig.corpus !== "unit" ? join(currentRoot, ...parts) : resolve(repoRoot, unit.relDir);
	if (!existsSync(checkPath)) return { findings: [], reports: [] };

	const base = await tryAnalyze(pi, unit, buildUnitRequest(join(baseRoot, ...parts), baseRoot, repoRoot, referenceConfig));
	if (base.error || !base.report) return { findings: [unitError(unit, base.error ?? "base analyze failed")], reports: [] };

	const current = await tryAnalyze(pi, unit, buildUnitRequest(join(currentRoot, ...parts), currentRoot, repoRoot, referenceConfig));
	if (current.error || !current.report) return { findings: [unitError(unit, current.error ?? "current analyze failed")], reports: [] };

	const diff = diffReports(base.report, current.report);
	const unitFindings = downgradeAdvisory(
		evaluateGateDelta(unit.relDir, diff, {
			advisoryMinScore: referenceConfig.advisoryMinScore,
			advisoryMaxItems: referenceConfig.advisoryMaxItems,
			maxFileCognitive: referenceConfig.maxFileCognitive,
		}),
		unit.adapter.id,
		referenceConfig,
	);
	return { findings: unitFindings, reports: [{ pkg: unit.relDir, diff }] };
}

async function analyzeCommit(
	pi: ExtensionAPI,
	repoRoot: string,
	units: TouchedUnit[],
	source: "index" | "worktree",
): Promise<{ findings: GateFinding[]; reports: Array<{ pkg: string; diff: QualityDelta }> }> {
	const specs = collectSpecs(units, repoRoot);

	let baseSnapshot: SnapshotResult;
	let currentSnapshot: SnapshotResult;
	try {
		baseSnapshot = await snapshotUnits(pi, repoRoot, { kind: "rev", rev: "HEAD" }, specs);
		currentSnapshot = await snapshotUnits(pi, repoRoot, { kind: source }, specs);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		const findings = units.map(unit => ({
			pkg: unit.relDir,
			severity: "universal" as const,
			message: `snapshot failed (${detail})`,
		}));
		return { findings, reports: [] };
	}

	const headCfgRaw = await readGitObject(pi, repoRoot, "HEAD:.omp-quality.json");
	let referenceConfig: QualityReferenceConfig;
	try {
		referenceConfig = headCfgRaw ? parseReferenceConfig(JSON.parse(headCfgRaw) as Record<string, unknown>) : defaultReferenceConfig();
	} catch (err) {
		baseSnapshot.cleanup();
		currentSnapshot.cleanup();
		const detail = err instanceof Error ? err.message : String(err);
		return {
			findings: [{ pkg: ".", severity: "universal", message: `invalid HEAD:.omp-quality.json (${detail})` }],
			reports: [],
		};
	}
	const findings: GateFinding[] = [];
	const reports: Array<{ pkg: string; diff: QualityDelta }> = [];
	try {
		for (const unit of units) {
			const result = await analyzeUnit(pi, unit, baseSnapshot.root, currentSnapshot.root, repoRoot, referenceConfig);
			findings.push(...result.findings);
			reports.push(...result.reports);
		}
		const crossDup = await collectCrossPackageGoDupFindings(
			pi,
			{ repoRoot, baseRoot: baseSnapshot.root, currentRoot: currentSnapshot.root },
			units,
			source === "index",
			referenceConfig,
		);
		findings.push(...crossDup);
	} finally {
		baseSnapshot.cleanup();
		currentSnapshot.cleanup();
	}
	return { findings, reports };
}

function commonParentDir(dirs: string[]): string {
	const split = dirs.map(d => (d === "." ? [] : d.split("/")));
	const common: string[] = [];
	const minLen = Math.min(...split.map(s => s.length));
	for (let i = 0; i < minLen; i++) {
		const seg = split[0][i];
		if (split.every(s => s[i] === seg)) common.push(seg);
		else break;
	}
	return common.length === 0 ? "." : common.join("/");
}

function isCloseCrossDupLCA(lca: string, goDirs: string[]): boolean {
	const prefix = lca === "." ? "" : `${lca}/`;
	return goDirs.every(d => d === lca || (d.startsWith(prefix) && !d.slice(prefix.length).includes("/")));
}

interface CrossPkgDiffPayload {
	before_rule_findings?: RuleFinding[];
	after_rule_findings?: RuleFinding[];
}

interface CrossPkgRoots {
	repoRoot: string;
	baseRoot: string;
	currentRoot: string;
}

function crossDupConfigArgs(cfg: QualityReferenceConfig): string[] {
	const args = [
		`-dup-interfaces=${cfg.dupInterfaces}`,
		`-dup-configs=${cfg.dupConfigs}`,
		`-min-file-cog=${cfg.minNewFileCognitive}`,
		`-split-file-cog=${cfg.splitFileCognitive}`,
	];
	if (cfg.dupInterfaceExcludeDirs.length > 0) args.push("-dup-iface-exclude", cfg.dupInterfaceExcludeDirs.join(","));
	return args;
}

async function execAstcheckJson<T>(
	pi: ExtensionAPI,
	args: string[],
	cwd: string,
	timeout: number,
): Promise<{ parsed?: T; error?: string }> {
	let res: { code: number; stdout: string; stderr?: string };
	try {
		res = await pi.exec("astcheck", args, { cwd, timeout });
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
	if (res.code !== 0 || !res.stdout.trim()) {
		const detail = (res.stderr || res.stdout || "empty output").trim();
		return { error: `${detail}; exit=${res.code}` };
	}
	try {
		return { parsed: JSON.parse(res.stdout) as T };
	} catch {
		return { error: "returned invalid JSON" };
	}
}

async function runCrossPackageAstcheck(
	pi: ExtensionAPI,
	repoRoot: string,
	lca: string,
	stagedOnly: boolean,
	cfg: QualityReferenceConfig,
): Promise<{ parsed?: CrossPkgDiffPayload; error?: string }> {
	const args = ["-dir", lca, "-diff", "HEAD", ...crossDupConfigArgs(cfg)];
	if (stagedOnly) args.push("-staged");
	return execAstcheckJson<CrossPkgDiffPayload>(pi, args, repoRoot, cfg.analysisTimeoutMs);
}

async function runSnapshotCrossDup(
	pi: ExtensionAPI,
	roots: CrossPkgRoots,
	lca: string,
	cfg: QualityReferenceConfig,
): Promise<{ parsed?: CrossPkgDiffPayload; error?: string }> {
	const cfgArgs = crossDupConfigArgs(cfg);
	const baseDir = lca === "." ? roots.baseRoot : join(roots.baseRoot, lca);
	const curDir = lca === "." ? roots.currentRoot : join(roots.currentRoot, lca);
	const before = existsSync(baseDir)
		? await execAstcheckJson<{ rule_findings?: RuleFinding[] }>(pi, ["-dir", baseDir, ...cfgArgs], roots.repoRoot, cfg.analysisTimeoutMs)
		: { parsed: { rule_findings: [] } };
	if (before.error) return { error: before.error };
	const after = existsSync(curDir)
		? await execAstcheckJson<{ rule_findings?: RuleFinding[] }>(pi, ["-dir", curDir, ...cfgArgs], roots.repoRoot, cfg.analysisTimeoutMs)
		: { parsed: { rule_findings: [] } };
	if (after.error) return { error: after.error };
	return {
		parsed: {
			before_rule_findings: before.parsed?.rule_findings ?? [],
			after_rule_findings: after.parsed?.rule_findings ?? [],
		},
	};
}

function resolveCrossDupLCA(goDirs: string[]): string | null {
	if (goDirs.length === 0) return null;
	if (goDirs.length === 1) return goDirs[0].includes("/") ? dirname(goDirs[0]) : null;
	return commonParentDir(goDirs);
}

async function runScopedCrossDup(
	pi: ExtensionAPI,
	roots: CrossPkgRoots,
	lca: string,
	goDirs: string[],
	stagedOnly: boolean,
	cfg: QualityReferenceConfig,
): Promise<{ result: { parsed?: CrossPkgDiffPayload; error?: string }; scopeNotes: GateFinding[] }> {
	if (isCloseCrossDupLCA(lca, goDirs)) {
		return { result: await runCrossPackageAstcheck(pi, roots.repoRoot, lca, stagedOnly, cfg), scopeNotes: [] };
	}
	const scopeNotes: GateFinding[] = [{
		pkg: lca,
		severity: "advisory",
		category: "cross-pkg-scope",
		message: `cross-package dup scan under ${lca} scoped to ${goDirs.length} touched package(s)`,
	}];
	return { result: await runSnapshotCrossDup(pi, roots, lca, cfg), scopeNotes };
}

async function collectCrossPackageGoDupFindings(
	pi: ExtensionAPI,
	roots: CrossPkgRoots,
	units: TouchedUnit[],
	stagedOnly: boolean,
	cfg: QualityReferenceConfig,
): Promise<GateFinding[]> {
	const goDirs = units.filter(u => u.adapter.id === "go").map(u => u.relDir);
	const lca = resolveCrossDupLCA(goDirs);
	if (!lca) return [];
	const { result, scopeNotes } = await runScopedCrossDup(pi, roots, lca, goDirs, stagedOnly, cfg);
	if (result.error || !result.parsed) {
		return [{ pkg: lca, severity: "universal", message: `cross-package astcheck failed (${result.error ?? "no output"})` }];
	}
	const onlyDup = (items?: RuleFinding[]) => (items ?? []).filter(f => f.rule === "dup-code");
	const makeEmpty = (ruleFindings: RuleFinding[]) => makeQualityReport({
		productionLines: 0, functions: [], singleUse: [], spacedSubtests: [], suppressions: [], testSkips: [], deadPrivate: [], ruleFindings,
	});
	const added = diffReports(
		makeEmpty(onlyDup(result.parsed.before_rule_findings)),
		makeEmpty(onlyDup(result.parsed.after_rule_findings)),
	).added_rule_findings;
	const red = added.filter(f => f.severity !== "advisory" && f.severity !== "commit-hint");
	if (red.length === 0) return scopeNotes;
	return [
		{
			pkg: lca,
			severity: "universal",
			category: "rule",
			message: `+${red.length} cross-package duplicate(s) under ${lca}`,
			details: red.slice(0, 6).map(f => `${f.file}:${f.line} ${f.message}`),
		},
		...scopeNotes,
	];
}

const MAX_ADVISORY_BLOCKS_PER_SESSION = 1;
const MIN_ADVISORIES_TO_PAUSE = 2;

function collectCommitHintLines(reports: Array<{ pkg: string; diff: QualityDelta }>): string[] {
	const eager: string[] = [];
	const leaves: string[] = [];
	for (const { diff } of reports) {
		for (const item of diff.added_rule_findings) {
			if (item.severity !== "commit-hint") continue;
			if (item.rule === "eager-error-arg" && eager.length < 2) {
				eager.push(`  - ${item.file}:${item.line} ${item.message}`);
			} else if (item.rule === "single-caller-leaf" && leaves.length < 3) {
				leaves.push(`  - ${item.file}:${item.line} ${item.message}`);
			}
		}
	}
	return [...eager, ...leaves];
}

export function formatCommitHints(reports: Array<{ pkg: string; diff: QualityDelta }>): string {
	const lines = collectCommitHintLines(reports);
	if (lines.length === 0) return "";
	return `\n${GATE_TAG} Hints (capped):\n${lines.join("\n")}`;
}

function maybeBlockAdvisoryReview(
	mode: GateMode,
	used: number,
	findings: GateFinding[],
	reports: Array<{ pkg: string; diff: QualityDelta }>,
): string | null {
	if (mode === "advisory" || used >= MAX_ADVISORY_BLOCKS_PER_SESSION) return null;
	const lines = [
		...findings.filter(f => f.severity === "advisory" && f.category !== "cross-pkg-scope").map(f => `  - [${f.pkg}] ${f.message}`),
		...collectCommitHintLines(reports),
	];
	if (lines.length < MIN_ADVISORIES_TO_PAUSE) return null;
	return (
		`${GATE_TAG} Advisory review (capped at ${MAX_ADVISORY_BLOCKS_PER_SESSION} pause/session; ${lines.length} advisories):\n` +
		`${lines.join("\n")}\n` +
		`Address what improves clarity or retry git commit to proceed.`
	);
}

async function collectCommitGateFindings(
	pi: ExtensionAPI,
	repoRoot: string,
	listed: { units: TouchedUnit[]; files: string[]; error?: string },
	source: "index" | "worktree",
	commitText: string,
): Promise<{ findings: GateFinding[]; reports: Array<{ pkg: string; diff: QualityDelta }> } | null> {
	if (listed.error) {
		return { findings: [{ pkg: ".", severity: "universal", message: listed.error }], reports: [] };
	}
	if (listed.units.length === 0) return null;
	const analyzed = await analyzeCommit(pi, repoRoot, listed.units, source);
	const reports = analyzed.reports;
	const missingTests = await checkHardMissingTests(pi, repoRoot, listed.files, reports, source, commitText);
	const repoAdvisories = await collectRepoScopeAdvisories(pi, repoRoot, listed.files, reports, source === "index");
	return {
		findings: [...analyzed.findings, ...missingTests, ...evaluateCombinedRefactorDelta(reports), ...repoAdvisories],
		reports,
	};
}

function formatGateBlock(mode: GateMode, ctx: { hasUI: boolean }, summary: string, hints: string): string {
	const tail = ctx.hasUI
		? `Fix the findings above or run "/gate advisory" to downgrade to non-blocking warnings.`
		: `Fix the findings above and retry git commit.`;
	return `${GATE_TAG} Blocked git commit in "${mode}" mode:\n${summary}${hints}\n${tail}`;
}

function unresolvedCommitDirError(target: TargetDirResolution): string | null {
	const hint = "use an existing literal path in git -C / cd or the tool cwd";
	if (target.unresolved) {
		return `cannot resolve commit directory "${target.rawTarget}"; ${hint}`;
	}
	if (!existsSync(target.targetDir)) {
		return `cannot resolve commit directory "${target.rawTarget}" (missing directory "${target.targetDir}"); ${hint}`;
	}
	return null;
}

async function resolveCommitContext(
	pi: ExtensionAPI,
	toolName: string,
	input: unknown,
	cwd: string,
): Promise<{
	repoRoot: string;
	source: "index" | "worktree";
	listed: { units: TouchedUnit[]; files: string[]; error?: string };
	commitText: string;
}> {
	const source = usesStagedIndex(toolName, input) ? "index" : "worktree";
	const target = resolveTargetDetails(toolName, input, cwd);
	const dirErr = unresolvedCommitDirError(target);
	if (dirErr) {
		return { repoRoot: ".", source, listed: { units: [], files: [], error: dirErr }, commitText: "" };
	}
	const root = await resolveGitRoot(pi, target.targetDir);
	if (!root) {
		const msg = `cannot resolve git repository for commit directory "${target.targetDir}"`;
		return { repoRoot: ".", source, listed: { units: [], files: [], error: msg }, commitText: "" };
	}
	const repoRoot = canonicalize(root);
	const listed = await listTouchedUnits(pi, repoRoot, target.targetDir, source, extractScopedAddPaths(toolName, input));
	const commitText = extractCommitText(input, target.targetDir);
	return { repoRoot, source, listed, commitText };
}

export default function qualityGate(pi: ExtensionAPI): void {
	let mode: GateMode = parseGateMode(process.env.OMP_GATE_MODE || process.env.OMP_GO_GATE_MODE || "") ?? "strict";
	let pendingAdvisory: string | null = null;
	let advisoryBlocksUsed = 0;
	const confirmed = new Set<string>();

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
		advisoryBlocksUsed = 0;
		confirmed.clear();
	});

	pi.on("tool_call", async (event, ctx) => {
		if (ctx.agent?.kind === "sub" || mode === "off") return;
		if (!isGitCommitCommand(event.toolName, event.input)) return;

		const { repoRoot, source, listed, commitText } = await resolveCommitContext(pi, event.toolName, event.input, ctx.cwd);
		const collected = await collectCommitGateFindings(pi, repoRoot, listed, source, commitText);
		if (!collected) return;

		const { findings, reports } = collected;
		const hints = formatCommitHints(reports);
		const summary = formatFindings(findings);
		if (shouldBlock(mode, findings)) {
			return { block: true, reason: formatGateBlock(mode, ctx, summary, hints) };
		}
		if (mode !== "advisory") {
			const pauseReason = await checkCommitConfirmations(pi, repoRoot, listed, reports, source === "index", commitText);
			if (pauseReason) return { block: true, reason: `${pauseReason}${hints}` };
		}
		const advBlock = maybeBlockAdvisoryReview(mode, advisoryBlocksUsed, findings, reports);
		if (advBlock) {
			advisoryBlocksUsed += 1;
			return { block: true, reason: advBlock };
		}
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
