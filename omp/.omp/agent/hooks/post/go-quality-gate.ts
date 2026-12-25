import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { dirname, resolve } from "node:path";

const GATE_TAG = "[go-quality-gate]";
const GIT_COMMIT_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*commit\b/;
const GIT_COMMIT_ALL_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*commit\b[^\n]*(?:\s-[a-zA-Z]*a[a-zA-Z]*\b|\s--all\b)/;
const GIT_ADD_RE = /\bgit\s+(?:-[A-Za-z]\s+\S+\s+)*add\b/;
const EVAL_COMMIT_RE = /\.commit\s*\(/;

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
	if (d.production_lines > 0) {
		findings.push({ pkg, severity: "refactor", message: `production_lines grew (+${d.production_lines})` });
	}
	if (d.total_cognitive > 0) {
		findings.push({ pkg, severity: "refactor", message: `total_cognitive grew (+${d.total_cognitive})` });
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

async function listTouchedGoPackages(pi: ExtensionAPI, cwd: string, stagedOnly: boolean): Promise<string[]> {
	const args = stagedOnly
		? ["diff", "--cached", "--name-only", "--diff-filter=ACMR"]
		: ["status", "--porcelain", "--untracked-files=all"];
	const res = await pi.exec("git", args, { cwd }).catch(() => ({
		code: 1,
		stdout: "",
	}));
	if (res.code !== 0 || !res.stdout.trim()) return [];
	const pkgs = new Set<string>();
	for (const line of res.stdout.split("\n")) {
		const rawPath = stagedOnly ? line.trim() : line.slice(3).trim();
		const path = rawPath.includes(" -> ") ? rawPath.split(" -> ").pop()!.trim() : rawPath;
		if (!path.endsWith(".go") || path.includes("testdata/") || path.includes("vendor/")) continue;
		pkgs.add(dirname(path));
	}
	return [...pkgs].sort();
}

export default function goQualityGate(pi: ExtensionAPI): void {
	let mode: GateMode = "strict";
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

		const stagedOnly = usesStagedIndex(event.toolName, event.input);
		const packages = await listTouchedGoPackages(pi, ctx.cwd, stagedOnly);
		if (packages.length === 0) return;

		const findings: GateFinding[] = [];
		for (const pkg of packages) {
			const pkgAbs = resolve(ctx.cwd, pkg);
			const astArgs = ["-dir", pkgAbs, "-shallow", "-diff", "HEAD"];
			if (stagedOnly) astArgs.push("-staged");
			const res = await pi.exec("astcheck", astArgs, { cwd: ctx.cwd }).catch(() => ({
				code: 1,
				stdout: "",
			}));
			if (res.code !== 0 || !res.stdout.trim()) continue;
			try {
				const diff = JSON.parse(res.stdout) as AstDiffReport;
				findings.push(...evaluateDiffReport(pkg, diff));
			} catch {
				// Ignore non-JSON output gracefully so gate never bricks commits on transient errors.
			}
		}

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
