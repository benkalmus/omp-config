import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const GIT_VAL = `(?:"[^"]*"|'[^']*'|[^\\s"'])+`;
const GIT_OPT = `(?:-[Cc]\\s+${GIT_VAL}|--(?:git-dir|work-tree|namespace)\\s+${GIT_VAL}|--[\\w-]+(?:=${GIT_VAL})?|-[A-Za-z])`;
const GIT_COMMIT_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*commit(?=\\s|$)`);
const GIT_COMMIT_ALL_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*commit\\b[^\\n&|;]*(?:\\s-[a-zA-Z]*a[a-zA-Z]*\\b|\\s--all\\b)`);
const GIT_COMMIT_ARGS_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*commit\\b([^\\n&|;]*)`);
const GIT_ADD_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*add(?=\\s|$)`);
const EVAL_COMMIT_RE = new RegExp(`\\.commit\\s*\\(|["']git["']\\s*,[^\\n\\]]*["']commit["']|\\bgit\\s+(?:${GIT_OPT}\\s+)*commit(?=\\s|$)`);
const CD_CMD_RE = /(?:^|(?:&&|;|\n)\s*)cd\s+(?:-[LPe@]+\s+)*(?:--\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))(?=\s*(?:&&|;|\n))/g;
const GIT_C_DIR_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*-C\\s+(?:"([^"]+)"|'([^']+)'|(\\S+))\\s+(?:${GIT_OPT}\\s+)*commit(?=\\s|$)`);
const GIT_ADD_SEGMENT_RE = new RegExp(`\\bgit\\s+(?:${GIT_OPT}\\s+)*add\\s+([^&|;\\n]+)`, "g");
const SHELL_ASSIGN_RE = /(?:^|[;\n&|]\s*)(?:export\s+)?([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|((?:\$\([^)]*\)|`[^`]*`|[^\s;|&])+))/g;
const SHELL_VAR_RE = /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g;
const SHELL_PWD_RE = /\$\(\s*pwd\s*\)|`\s*pwd\s*`/g;
const UNRESOLVED_SHELL_RE = /[$`]/;
const BROAD_ADD_FLAGS: Record<string, true> = { "-A": true, "--all": true, "-u": true, "--update": true, "-p": true, "--patch": true };
const BROAD_ADD_PATH_RE = /^(?:\.|\.\/*|\/)$|[*?[\]$`{~]/;

export interface TargetDirResolution {
	rawTarget: string;
	targetDir: string;
	unresolved: boolean;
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

function parseAmendMessageFlag(toolName: string, input: unknown): "none" | "no-msg" | "with-msg" {
	const cmd = bashCommandInput(toolName, input);
	if (!cmd) return "none";
	const match = GIT_COMMIT_ARGS_RE.exec(cmd);
	if (!match) return "none";
	const args = match[1] ?? "";
	if (!/(?:^|\s)--amend(?=\s|$)/.test(args)) return "none";
	return /(?:^|\s)(?:-[a-zA-Z]*[mF]|--(?:message|file)(?:=|\s|$))/.test(args) ? "with-msg" : "no-msg";
}

export function isAmendWithoutMessage(toolName: string, input: unknown): boolean {
	return parseAmendMessageFlag(toolName, input) === "no-msg";
}

export function isAmendReplacingMessage(toolName: string, input: unknown): boolean {
	return parseAmendMessageFlag(toolName, input) === "with-msg";
}

function bashCommandInput(toolName: string, input: unknown): string | null {
	if (toolName !== "bash" || !input || typeof input !== "object" || !("command" in input)) {
		return null;
	}
	return String(input.command ?? "");
}

export function usesStagedIndex(toolName: string, input: unknown): boolean {
	const cmd = bashCommandInput(toolName, input);
	if (cmd === null) return false;
	return !GIT_COMMIT_ALL_RE.test(cmd) && !GIT_ADD_RE.test(cmd);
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
		const val = vars?.has(key) ? vars.get(key) : process.env[key];
		return val !== undefined && val !== "" ? val : full;
	});
	return expandTilde(withVars);
}

function parseInlineShellVars(cmd: string, baseDir: string): Map<string, string> {
	const vars = new Map<string, string>();
	for (const m of cmd.matchAll(SHELL_ASSIGN_RE)) {
		const key = m[1];
		if (m[3] !== undefined) {
			vars.set(key, m[3]);
			continue;
		}
		const rawVal = m[2] ?? m[4] ?? "";
		vars.set(key, expandShellPath(rawVal, baseDir, vars));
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

export function resolveTargetDetails(toolName: string, input: unknown, fallbackCwd: string): TargetDirResolution {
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
	return resolveTargetDetails(toolName, input, fallbackCwd).targetDir;
}

export function unresolvedCommitDirError(target: TargetDirResolution): string | null {
	const hint = "use an existing literal path in git -C / cd or the tool cwd";
	if (target.unresolved) {
		return `cannot resolve commit directory "${target.rawTarget}"; ${hint}`;
	}
	if (!existsSync(target.targetDir)) {
		return `cannot resolve commit directory "${target.rawTarget}" (missing directory "${target.targetDir}"); ${hint}`;
	}
	return null;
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

function parseAddSegment(segment: string): string[] | null {
	const paths: string[] = [];
	let afterDash = false;
	for (const tok of tokenizeArgs(segment)) {
		if (!afterDash && tok === "--") {
			afterDash = true;
			continue;
		}
		if (!afterDash && tok.startsWith("-")) {
			if (BROAD_ADD_FLAGS[tok]) return null;
			continue;
		}
		if (BROAD_ADD_PATH_RE.test(tok)) return null;
		paths.push(tok);
	}
	return paths.length > 0 ? paths : null;
}

export function extractScopedAddPaths(toolName: string, input: unknown): string[] | null {
	const cmd = bashCommandInput(toolName, input);
	if (cmd === null || GIT_COMMIT_ALL_RE.test(cmd) || !GIT_ADD_RE.test(cmd)) return null;

	const paths: string[] = [];
	for (const m of cmd.matchAll(GIT_ADD_SEGMENT_RE)) {
		const segment = parseAddSegment(m[1] ?? "");
		if (!segment) return null;
		paths.push(...segment);
	}
	return paths.length > 0 ? paths : null;
}
