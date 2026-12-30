import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
	adapterForPath,
	adapterReferenceSpecs,
	isHandledPath,
	listAdapters,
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
const LEADING_CD_RE = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*(?:&&|;|\n)/;
const GIT_C_DIR_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*-C\\s+(?:"([^"]+)"|'([^']+)'|(\\S+))\\s+(?:${GIT_OPT}\\s+)*commit(?=\\s|$)`);
const GIT_ADD_SEGMENT_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*add\\s+([^&|;\\n]+)`, "g");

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

async function checkCommitConfirmations(
	pi: ExtensionAPI,
	repoRoot: string,
	listed: { files: string[]; error?: string },
	reports: Array<{ pkg: string; diff: QualityDelta }>,
	stagedOnly: boolean,
	commitText: string,
): Promise<string | null> {
	if (listed.error) return null;
	const msgs: string[] = [];
	const tcCheck = !ALLOW_TEST_EDIT_RE.test(commitText) ? await collectCommitTestCaseDiff(pi, repoRoot, listed.files, stagedOnly) : null;
	if (tcCheck) {
		msgs.push(
			`${GATE_TAG} Test-case change check: ${tcCheck.summary}\n` +
			`Verify every removed or edited test case is intentional and include "Allow-Test-Edit: <reason>" in the commit message.`,
		);
	}
	const sliceMsg = !ALLOW_SLICING_RE.test(commitText) ? checkSlicingPause(reports) : null;
	if (sliceMsg) msgs.push(sliceMsg);
	const noTestMsg = !NO_TESTS_TRAILER_RE.test(commitText)
		? await checkMissingTestPause(pi, repoRoot, listed.files, reports, stagedOnly)
		: null;
	if (noTestMsg) msgs.push(noTestMsg);
	const thinPkgMsg = !ALLOW_THIN_PKG_RE.test(commitText) ? await checkThinNewPackagePause(pi, repoRoot, listed.files, reports) : null;
	if (thinPkgMsg) msgs.push(thinPkgMsg);
	const overExpMsg = !ALLOW_EXPORT_RE.test(commitText) ? await checkOverExportedPause(pi, repoRoot, listed.files, stagedOnly) : null;
	if (overExpMsg) msgs.push(overExpMsg);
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
	stagedOnly: boolean,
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
	if (await hasRealTestCaseUpdate(pi, repoRoot, files, stagedOnly)) return [];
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
		const headRes = await pi.exec("git", ["ls-tree", "--name-only", "HEAD", "--", dir], { cwd: repoRoot });
		if (headRes.code === 0 && headRes.stdout.trim() !== "") continue;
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
	const grepRes = await pi.exec("git", grepArgs, { cwd: repoRoot });
	return grepRes.stdout.split("\n").map(s => s.trim()).some(s => s && dirname(s) !== pkgDir);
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
		const crossDup = await collectCrossPackageGoDupFindings(pi, repoRoot, units, stagedOnly, referenceConfig);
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

function crossPackageGoScanDir(units: TouchedUnit[]): string | null {
	const goDirs = units.filter(u => u.adapter.id === "go").map(u => u.relDir);
	if (goDirs.length === 0) return null;
	if (goDirs.length === 1) {
		const slash = goDirs[0].lastIndexOf("/");
		return slash > 0 ? goDirs[0].slice(0, slash) : null;
	}
	return commonParentDir(goDirs);
}

interface CrossPkgDiffPayload {
	before_rule_findings?: RuleFinding[];
	after_rule_findings?: RuleFinding[];
}

async function runCrossPackageAstcheck(
	pi: ExtensionAPI,
	repoRoot: string,
	lca: string,
	stagedOnly: boolean,
	cfg: QualityReferenceConfig,
): Promise<{ parsed?: CrossPkgDiffPayload; error?: string }> {
	const args = ["-dir", lca, "-diff", "HEAD", `-dup-interfaces=${cfg.dupInterfaces}`, `-dup-configs=${cfg.dupConfigs}`];
	if (stagedOnly) args.push("-staged");
	if (cfg.dupInterfaceExcludeDirs.length > 0) args.push("-dup-iface-exclude", cfg.dupInterfaceExcludeDirs.join(","));
	let res: { code: number; stdout: string; stderr?: string };
	try {
		res = await pi.exec("astcheck", args, { cwd: repoRoot, timeout: cfg.analysisTimeoutMs });
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
	if (res.code !== 0 || !res.stdout.trim()) {
		const detail = (res.stderr || res.stdout || "empty output").trim();
		return { error: `${detail}; exit=${res.code}` };
	}
	try {
		return { parsed: JSON.parse(res.stdout) as CrossPkgDiffPayload };
	} catch {
		return { error: "returned invalid JSON" };
	}
}

async function collectCrossPackageGoDupFindings(
	pi: ExtensionAPI,
	repoRoot: string,
	units: TouchedUnit[],
	stagedOnly: boolean,
	cfg: QualityReferenceConfig,
): Promise<GateFinding[]> {
	const lca = crossPackageGoScanDir(units);
	if (!lca) return [];
	const result = await runCrossPackageAstcheck(pi, repoRoot, lca, stagedOnly, cfg);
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
	if (red.length === 0) return [];
	return [{
		pkg: lca,
		severity: "universal",
		category: "rule",
		message: `+${red.length} cross-package duplicate(s) under ${lca}`,
		details: red.slice(0, 6).map(f => `${f.file}:${f.line} ${f.message}`),
	}];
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

function formatCommitHints(reports: Array<{ pkg: string; diff: QualityDelta }>): string {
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
		...findings.filter(f => f.severity === "advisory").map(f => `  - [${f.pkg}] ${f.message}`),
		...collectCommitHintLines(reports),
	];
	if (lines.length < MIN_ADVISORIES_TO_PAUSE) return null;
	return (
		`${GATE_TAG} Advisory review (capped at ${MAX_ADVISORY_BLOCKS_PER_SESSION} pause/session; ${lines.length} advisories):\n` +
		`${lines.join("\n")}\n` +
		`Address what improves clarity or retry git commit to proceed.`
	);
}

async function resolveRepoRoot(pi: ExtensionAPI, targetDir: string): Promise<string> {
	const root = await resolveGitRoot(pi, targetDir);
	return root ? canonicalize(root) : canonicalize(targetDir);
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

		const targetDir = resolveTargetDir(event.toolName, event.input, ctx.cwd);
		const repoRoot = await resolveRepoRoot(pi, targetDir);
		const stagedOnly = usesStagedIndex(event.toolName, event.input);
		const scopedAddPaths = extractScopedAddPaths(event.toolName, event.input);
		const listed = await listTouchedUnits(pi, repoRoot, targetDir, stagedOnly, scopedAddPaths);
		const commitText = extractCommitText(event.input, targetDir);
		let findings: GateFinding[];
		let reports: Array<{ pkg: string; diff: QualityDelta }> = [];
		if (listed.error) {
			findings = [{ pkg: ".", severity: "universal", message: listed.error }];
		} else {
			if (listed.units.length === 0) return;
			const analyzed = await analyzeCommit(pi, repoRoot, listed.units, stagedOnly);
			reports = analyzed.reports;
			const missingTests = await checkHardMissingTests(pi, repoRoot, listed.files, reports, stagedOnly, commitText);
			const repoAdvisories = await collectRepoScopeAdvisories(pi, repoRoot, listed.files, reports, stagedOnly);
			findings = [...analyzed.findings, ...missingTests, ...evaluateCombinedRefactorDelta(reports), ...repoAdvisories];
		}

		const hints = formatCommitHints(reports);
		const summary = formatFindings(findings);
		if (shouldBlock(mode, findings)) {
			const tail = ctx.hasUI
				? `Fix the findings above or run "/gate advisory" to downgrade to non-blocking warnings.`
				: `Fix the findings above and retry git commit.`;
			return {
				block: true,
				reason: `${GATE_TAG} Blocked git commit in "${mode}" mode:\n${summary}${hints}\n${tail}`,
			};
		}
		const pauseReason = mode === "advisory"
			? null
			: await checkCommitConfirmations(pi, repoRoot, listed, reports, stagedOnly, commitText);
		if (pauseReason) {
			return { block: true, reason: `${pauseReason}${hints}` };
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
