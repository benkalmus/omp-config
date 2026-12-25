import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const GATE_TAG = "[go-quality-gate]";
const GIT_COMMIT_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*commit\b/;
const GIT_COMMIT_ALL_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*commit\b[^\n]*(?:\s-[a-zA-Z]*a[a-zA-Z]*\b|\s--all\b)/;
const GIT_ADD_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*add\b/;
const EVAL_COMMIT_RE = /\.commit\s*\(/;
const LEADING_CD_RE = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*(?:&&|;|\n)/;
const GIT_C_DIR_RE = /\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/;
const GIT_ADD_SEGMENT_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*add\s+([^&|;\n]+)/g;

export type GateMode = "advisory" | "strict" | "refactor" | "off";

export interface DiffSummary {
	production_lines: number;
	total_cognitive: number;
	total_cyclomatic: number;
	pass_through_count: number;
	single_use_struct_count: number;
	spaced_subtest_count: number;
	nolint_count: number;
	test_skip_count: number;
	dead_unexported_count: number;
	hotspot_count: number;
}

export interface AstDiffReport {
	base_rev: string;
	root_dir: string;
	delta: DiffSummary;
	added_imports?: Record<string, string[]>;
	added_nolints?: Array<{ file: string; line: number; text: string }>;
	added_test_skips?: Array<{ file: string; line: number; text: string }>;
	added_dead_unexported?: Array<{ file: string; line: number; name: string }>;
}

export interface GateFinding {
	pkg: string;
	severity: "universal" | "refactor";
	message: string;
}

export function parseGateMode(raw: string): GateMode | null {
	const norm = raw.trim().toLowerCase();
	if (norm === "advisory" || norm === "strict" || norm === "refactor" || norm === "off") {
		return norm;
	}
	return null;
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

export function evaluateDiffReport(pkg: string, diff: AstDiffReport): GateFinding[] {
	const findings: GateFinding[] = [];
	const d = diff.delta;

	if (d.hotspot_count > 0) {
		findings.push({ pkg, severity: "universal", message: `+${d.hotspot_count} complexity hotspot(s) (cog>=15 or cyc>=15)` });
	}
	if (d.pass_through_count > 0) {
		findings.push({ pkg, severity: "universal", message: `+${d.pass_through_count} pass-through wrapper(s)` });
	}
	if (d.single_use_struct_count > 0) {
		findings.push({ pkg, severity: "universal", message: `+${d.single_use_struct_count} single-use parameter-bag struct(s)` });
	}
	if (d.spaced_subtest_count > 0) {
		findings.push({ pkg, severity: "universal", message: `+${d.spaced_subtest_count} spaced t.Run subtest(s)` });
	}
	if ((diff.added_nolints?.length ?? 0) > 0) {
		findings.push({ pkg, severity: "universal", message: `+${diff.added_nolints!.length} new //nolint directive(s)` });
	}
	if ((diff.added_test_skips?.length ?? 0) > 0) {
		findings.push({ pkg, severity: "universal", message: `+${diff.added_test_skips!.length} new t.Skip* call(s)` });
	}
	if ((diff.added_dead_unexported?.length ?? 0) > 0) {
		const names = diff.added_dead_unexported!.map(s => s.name).join(", ");
		findings.push({ pkg, severity: "universal", message: `unused unexported func(s): ${names}` });
	}
	return findings;
}

export function evaluateCombinedRefactorDelta(reports: Array<{ pkg: string; diff: AstDiffReport }>): GateFinding[] {
	if (reports.length === 0) return [];
	let totalLines = 0;
	let totalCog = 0;
	for (const { diff } of reports) {
		totalLines += diff.delta.production_lines;
		totalCog += diff.delta.total_cognitive;
	}
	const label = reports.length === 1 ? reports[0].pkg : `combined (${reports.length} pkgs)`;
	const findings: GateFinding[] = [];
	if (totalLines > 0) {
		findings.push({ pkg: label, severity: "refactor", message: `production_lines grew (+${totalLines})` });
	}
	if (totalCog > 0) {
		findings.push({ pkg: label, severity: "refactor", message: `total_cognitive grew (+${totalCog})` });
	}
	return findings;
}

export function shouldBlock(mode: GateMode, findings: GateFinding[]): boolean {
	if (mode === "off" || mode === "advisory" || findings.length === 0) return false;
	if (mode === "refactor") return true;
	return findings.some(f => f.severity === "universal");
}

function formatFindings(findings: GateFinding[]): string {
	return findings.map(f => `- [${f.severity}] ${f.pkg}: ${f.message}`).join("\n");
}

function canonicalize(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

async function resolveRepoRoot(pi: ExtensionAPI, targetDir: string): Promise<string> {
	const res = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd: targetDir }).catch(() => ({
		code: 1,
		stdout: "",
	}));
	if (res.code === 0 && res.stdout.trim()) {
		return canonicalize(res.stdout.trim());
	}
	return canonicalize(targetDir);
}

function addGoPackage(pkgs: Set<string>, repoRelPath: string): void {
	const norm = repoRelPath.replace(/\\/g, "/").replace(/^\.\//, "");
	if (!norm.endsWith(".go") || norm.includes("testdata/") || norm.includes("vendor/")) return;
	pkgs.add(dirname(norm));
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

async function listTouchedGoPackages(
	pi: ExtensionAPI,
	repoRoot: string,
	targetDir: string,
	stagedOnly: boolean,
	scopedAddPaths: string[] | null,
): Promise<string[]> {
	const pkgs = new Set<string>();
	if (scopedAddPaths && scopedAddPaths.length > 0) {
		const canonRoot = canonicalize(repoRoot);
		const canonTarget = canonicalize(targetDir);
		const stagedFiles = await listGitFiles(pi, canonRoot, true);
		for (const file of stagedFiles) addGoPackage(pkgs, file);
		const dirtyFiles = await listGitFiles(pi, canonRoot, false);
		let fellOutsideRoot = false;
		for (const rawAdd of scopedAddPaths) {
			const resolvedAdd = resolve(canonTarget, rawAdd);
			const rel = relative(canonRoot, resolvedAdd).replace(/\\/g, "/").replace(/\/+$/, "");
			if (!rel || rel.startsWith("..")) {
				fellOutsideRoot = true;
				break;
			}
			if (rel.endsWith(".go")) {
				addGoPackage(pkgs, rel);
				continue;
			}
			const prefix = `${rel}/`;
			for (const file of dirtyFiles) {
				if (file === rel || file.startsWith(prefix)) addGoPackage(pkgs, file);
			}
		}
		if (fellOutsideRoot) {
			for (const file of dirtyFiles) addGoPackage(pkgs, file);
		}
		return [...pkgs].sort();
	}

	const files = await listGitFiles(pi, repoRoot, stagedOnly);
	for (const file of files) addGoPackage(pkgs, file);
	return [...pkgs].sort();
}

export default function goQualityGate(pi: ExtensionAPI): void {
	let mode: GateMode = parseGateMode(process.env.OMP_GO_GATE_MODE ?? "") ?? "strict";
	let pendingAdvisory: string | null = null;

	pi.registerCommand("gate", {
		description: "Configure Go pre-commit quality gate: /gate [advisory|strict|refactor|off|status]",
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
		const packages = await listTouchedGoPackages(pi, repoRoot, targetDir, stagedOnly, scopedAddPaths);
		if (packages.length === 0) return;

		const findings: GateFinding[] = [];
		const parsedReports: Array<{ pkg: string; diff: AstDiffReport }> = [];
		for (const pkg of packages) {
			const pkgAbs = resolve(repoRoot, pkg);
			if (!existsSync(pkgAbs)) continue;
			const astArgs = ["-dir", pkgAbs, "-shallow", "-diff", "HEAD"];
			if (stagedOnly) astArgs.push("-staged");
			const res = await pi.exec("astcheck", astArgs, { cwd: repoRoot }).catch(err => ({
				code: 1,
				stdout: "",
				stderr: err instanceof Error ? err.message : String(err),
			}));
			if (res.code !== 0 || !res.stdout.trim()) {
				const stderr = "stderr" in res && typeof res.stderr === "string" ? res.stderr.trim() : "";
				const detail = stderr || `exit code ${res.code}`;
				findings.push({
					pkg,
					severity: "universal",
					message: `astcheck failed (${detail})`,
				});
				continue;
			}
			try {
				const diff = JSON.parse(res.stdout) as AstDiffReport;
				parsedReports.push({ pkg, diff });
				findings.push(...evaluateDiffReport(pkg, diff));
			} catch {
				findings.push({
					pkg,
					severity: "universal",
					message: "astcheck returned unparseable JSON",
				});
			}
		}
		findings.push(...evaluateCombinedRefactorDelta(parsedReports));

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
