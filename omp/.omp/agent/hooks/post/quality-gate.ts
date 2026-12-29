import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isHandledPath, listAdapters, type LanguageAdapter } from "../lib/adapters.ts";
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
const GIT_C_DIR_RE = /\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/;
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

export function resolveTargetDir(toolName: string, input: unknown, fallbackCwd: string): string {
	let dir = fallbackCwd;
	if (!input || typeof input !== "object") return dir;
	if ("cwd" in input && typeof input.cwd === "string" && input.cwd.trim()) {
		dir = resolve(dir, input.cwd.trim());
	}
	if (toolName !== "bash" || !("command" in input)) return dir;
	const cmd = String(input.command ?? "");
	const cdMatch = LEADING_CD_RE.exec(cmd);
	if (cdMatch) {
		const cdTarget = cdMatch[1] ?? cdMatch[2] ?? cdMatch[3];
		if (cdTarget) dir = resolve(dir, cdTarget);
	}
	const gitCMatch = GIT_C_DIR_RE.exec(cmd);
	if (gitCMatch) {
		const cTarget = gitCMatch[1] ?? gitCMatch[2] ?? gitCMatch[3];
		if (cTarget) dir = resolve(dir, cTarget);
	}
	return dir;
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

export function extractScopedAddPaths(toolName: string, input: unknown): string[] | null {
	if (toolName !== "bash" || !input || typeof input !== "object" || !("command" in input)) {
		return null;
	}
	const cmd = String(input.command ?? "");
	if (GIT_COMMIT_ALL_RE.test(cmd) || !GIT_ADD_RE.test(cmd)) return null;

	const paths: string[] = [];
	for (const m of cmd.matchAll(GIT_ADD_SEGMENT_RE)) {
		const tokens = tokenizeArgs(m[1] ?? "");
		let afterDoubleDash = false;
		let segPaths = 0;
		for (const tok of tokens) {
			if (!afterDoubleDash && tok === "--") {
				afterDoubleDash = true;
				continue;
			}
			if (!afterDoubleDash && tok.startsWith("-")) {
				if (tok === "-A" || tok === "--all" || tok === "-u" || tok === "--update" || tok === "-p" || tok === "--patch") {
					return null;
				}
				continue;
			}
			if (tok === "." || tok === "./" || tok === "/" || /[*?[\]]/.test(tok)) {
				return null;
			}
			paths.push(tok);
			segPaths++;
		}
		if (segPaths === 0) return null;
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

async function listGitFiles(pi: ExtensionAPI, repoRoot: string, stagedOnly: boolean): Promise<string[]> {
	const args = stagedOnly
		? ["diff", "--cached", "--name-only", "--diff-filter=ACMR"]
		: ["status", "--porcelain", "--untracked-files=all"];
	const res = await pi.exec("git", args, { cwd: repoRoot }).catch(() => ({
		code: 1,
		stdout: "",
	}));
	if (res.code !== 0 || !res.stdout.trim()) return [];
	const files: string[] = [];
	for (const line of res.stdout.split("\n")) {
		const rawPath = stagedOnly ? line.trim() : line.slice(3).trim();
		const path = rawPath.includes(" -> ") ? rawPath.split(" -> ").pop()!.trim() : rawPath;
		if (path) files.push(path);
	}
	return files;
}

async function listTouchedUnits(
	pi: ExtensionAPI,
	repoRoot: string,
	targetDir: string,
	stagedOnly: boolean,
	scopedAddPaths: string[] | null,
): Promise<TouchedUnit[]> {
	const units = new Map<string, TouchedUnit>();
	if (scopedAddPaths && scopedAddPaths.length > 0) {
		const canonRoot = canonicalize(repoRoot);
		const canonTarget = canonicalize(targetDir);
		const stagedFiles = await listGitFiles(pi, canonRoot, true);
		addUnits(units, stagedFiles);
		const dirtyFiles = await listGitFiles(pi, canonRoot, false);
		let fellOutsideRoot = false;
		for (const rawAdd of scopedAddPaths) {
			const resolvedAdd = resolve(canonTarget, rawAdd);
			const rel = relative(canonRoot, resolvedAdd).replace(/\\/g, "/").replace(/\/+$/, "");
			if (!rel || rel.startsWith("..")) {
				fellOutsideRoot = true;
				break;
			}
			if (isHandledPath(rel)) {
				addUnits(units, [rel]);
				continue;
			}
			const prefix = `${rel}/`;
			for (const file of dirtyFiles) {
				if (file === rel || file.startsWith(prefix)) addUnits(units, [file]);
			}
		}
		if (fellOutsideRoot) addUnits(units, dirtyFiles);
		return sortUnits(units);
	}

	const files = await listGitFiles(pi, repoRoot, stagedOnly);
	addUnits(units, files);
	return sortUnits(units);
}

async function analyzeCommit(
	pi: ExtensionAPI,
	repoRoot: string,
	units: TouchedUnit[],
	stagedOnly: boolean,
): Promise<{ findings: GateFinding[]; reports: Array<{ pkg: string; diff: QualityDelta }> }> {
	const findings: GateFinding[] = [];
	const reports: Array<{ pkg: string; diff: QualityDelta }> = [];
	const specs: UnitSnapshotSpec[] = units.map(unit => ({
		relDir: unit.relDir,
		...unit.adapter.snapshotSpec(),
	}));

	let baseSnapshot: SnapshotResult;
	let currentSnapshot: SnapshotResult;
	try {
		baseSnapshot = await snapshotUnits(pi, repoRoot, { kind: "rev", rev: "HEAD" }, specs);
		currentSnapshot = stagedOnly
			? await snapshotUnits(pi, repoRoot, { kind: "index" }, specs)
			: await snapshotUnits(pi, repoRoot, { kind: "worktree" }, specs);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		for (const unit of units) {
			findings.push({ pkg: unit.relDir, severity: "universal", message: `snapshot failed (${detail})` });
		}
		return { findings, reports };
	}

	try {
		for (const unit of units) {
			if (!existsSync(resolve(repoRoot, unit.relDir))) continue;
			const baseDir = join(baseSnapshot.root, ...unit.relDir.split("/"));
			const currentDir = join(currentSnapshot.root, ...unit.relDir.split("/"));
			let baseReport;
			try {
				baseReport = await unit.adapter.analyze(pi, {
					unitDir: baseDir,
					cwd: repoRoot,
					repoRoot,
				});
			} catch (err) {
				findings.push({
					pkg: unit.relDir,
					severity: "universal",
					message: err instanceof Error ? err.message : String(err),
				});
				continue;
			}
			let currentReport;
			try {
				currentReport = await unit.adapter.analyze(pi, {
					unitDir: currentDir,
					cwd: repoRoot,
					repoRoot,
				});
			} catch (err) {
				findings.push({
					pkg: unit.relDir,
					severity: "universal",
					message: err instanceof Error ? err.message : String(err),
				});
				continue;
			}
			const diff = diffReports(baseReport, currentReport);
			reports.push({ pkg: unit.relDir, diff });
			findings.push(...evaluateGateDelta(unit.relDir, diff));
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
	let mode: GateMode =
		parseGateMode(process.env.OMP_GATE_MODE ?? process.env.OMP_GO_GATE_MODE ?? "") ?? "strict";
	let pendingAdvisory: string | null = null;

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
	});

	pi.on("tool_call", async (event, ctx) => {
		if (ctx.agent?.kind === "sub" || mode === "off") return;
		if (!isGitCommitCommand(event.toolName, event.input)) return;

		const targetDir = resolveTargetDir(event.toolName, event.input, ctx.cwd);
		const repoRoot = await resolveRepoRoot(pi, targetDir);
		const stagedOnly = usesStagedIndex(event.toolName, event.input);
		const scopedAddPaths = extractScopedAddPaths(event.toolName, event.input);
		const units = await listTouchedUnits(pi, repoRoot, targetDir, stagedOnly, scopedAddPaths);
		if (units.length === 0) return;

		const { findings: unitFindings, reports } = await analyzeCommit(pi, repoRoot, units, stagedOnly);
		const findings = [...unitFindings, ...evaluateCombinedRefactorDelta(reports)];
		if (findings.length === 0) return;

		const summary = formatFindings(findings);
		if (shouldBlock(mode, findings)) {
			return {
				block: true,
				reason:
					`${GATE_TAG} Blocked git commit in "${mode}" mode:\n${summary}\n` +
					`Fix the findings above or run "/gate advisory" to downgrade to non-blocking warnings.`,
			};
		}
		pendingAdvisory = `${GATE_TAG} Advisory findings (mode=${mode}):\n${summary}`;
	});

	pi.on("tool_result", async event => {
		if (!pendingAdvisory || !isGitCommitCommand(event.toolName, event.input)) return;
		const note = pendingAdvisory;
		pendingAdvisory = null;
		return { additionalContext: note };
	});
}
