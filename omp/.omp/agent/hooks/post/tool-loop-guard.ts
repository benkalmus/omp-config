import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createHash } from "node:crypto";

export const IDENTICAL_CALL_LIMIT = 4;
export const UNCHANGED_RESULT_LIMIT = 6;
export const MAX_LOOP_RECOVERIES = 10;
export const OBSERVATION_WINDOW = 20;
export const READ_STREAK_DISCOVERY_LIMIT = 18;
export const READ_LINES_DISCOVERY_LIMIT = 3000;
export const READ_STREAK_IMPL_LIMIT = 12;
export const READ_LINES_IMPL_LIMIT = 1800;
export const UNVERIFIED_EDIT_STREAK_LIMIT = 16;
export const MULTI_FILE_EDIT_STREAK_LIMIT = 12;
export const UNTESTED_MULTI_FILE_CALL_LIMIT = 45;
export const POST_GREEN_COMMIT_MIN_CALLS = 35;
const POST_GREEN_COOLDOWN_CALLS = 10;
export const POST_COMMIT_WRAPUP_CALLS = 12;
export const RECOVERY_MARKER = "Auto-continue after stopping a tool-call loop";
const GUARD_TAG = "[tool-loop-guard]";
const IGNORED_TOOLS = new Set(["wait"]);
const MUTATING_FILE_TOOLS: Record<string, boolean> = { edit: true, write: true };
const CODE_FILE_EXT_RE = /\.(?:go|py|tsx?|jsx?|mjs|cjs|rs)$/i;
// Split so edit-tool header sanitization cannot insert U+200B into the literal prefix.
const EDIT_OPEN_PREFIX = "@" + "@:open ";
const VERIFY_CMD_RE =
	/\b(?:go\s+(?:build|test|vet)|pytest|pyright|ruff|mypy|tsc|node\s+--test|(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:build|test|check|lint|typecheck))|cargo\s+(?:check|build|test)|make\s+(?:test|check|build|lint))\b/;
const COMMIT_CMD_RE = /\b(?:git\s+(?:-C\s+\S+\s+)*commit\b|commit\.draft\s*\(|\.\s*commit\s*\()/;
const TEST_SUITE_CMD_RE =
	/\b(?:go\s+test|pytest|node\s+--test|(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+test)|cargo\s+test|make\s+test)\b/;
const COMPILE_ONLY_TEST_RE = /-run\s+['"]?\^\$['"]?/;
const TEST_FAIL_OUTPUT_RE = /(?:^|\n)\s*(?:---\s*FAIL:|FAIL\s+\S+|FAILED\b)/;
const READONLY_TOOLS = new Set(["read", "grep", "glob", "find", "lsp", "ast_grep"]);
const READONLY_BASH_CMDS = new Set([
	"find", "fd", "rg", "grep", "ls", "ag", "ack",
	"cat", "sed", "head", "tail", "awk", "wc", "nl", "bat", "less", "more", "stat", "file", "tree", "cut",
	"journalctl", "astcheck", "pycheck", "tscheck", "shcheck", "jq", "which", "command", "type", "true",
]);
const READONLY_GIT_SUBCMDS = new Set([
	"status", "diff", "log", "show", "blame", "grep", "rev-parse", "ls-files", "ls-tree",
]);
const READONLY_SUBAGENTS = new Set([
	"scout", "architect", "challenger", "reviewer", "security-reviewer", "critic-behavior", "critic-style",
]);
const RECOVERY_POLL_MS = 200;
const RECOVERY_MAX_POLLS = 75;

interface Observation {
	toolName: string;
	callKey: string;
	shapeKey: string;
	identicalKey: string;
	resultHash: string;
	familyKey: string;
	countsResult: boolean;
}

interface GuardState {
	sessionId: string;
	window: Observation[];
	blockedCalls: Set<string>;
	blockedShapes: Set<string>;
	recoveries: number;
	pendingRecovery: string | null;
	readStreak: number;
	readStreakLines: number;
	readCallsSinceNudge: number;
	readLinesSinceNudge: number;
	hasEdited: boolean;
	editStreak: number;
	editedFiles: Set<string>;
}

interface ToolObservation {
	toolName: string;
	input: unknown;
	content: unknown;
	isError: boolean;
}

interface GuardDecision {
	stop: boolean;
	notice?: string;
	nudge?: string;
}

interface SessionMessageLike {
	role?: string;
	attribution?: string;
	content?: unknown;
}

interface SessionEntryLike {
	type?: string;
	message?: SessionMessageLike;
}

export function createGuardState(): GuardState {
	return {
		sessionId: "",
		window: [],
		blockedCalls: new Set(),
		blockedShapes: new Set(),
		recoveries: 0,
		pendingRecovery: null,
		readStreak: 0,
		readStreakLines: 0,
		readCallsSinceNudge: 0,
		readLinesSinceNudge: 0,
		hasEdited: false,
		editStreak: 0,
		editedFiles: new Set(),
	};
}

function resetReadStreak(state: GuardState): void {
	state.readStreak = 0;
	state.readStreakLines = 0;
	state.readCallsSinceNudge = 0;
	state.readLinesSinceNudge = 0;
}

interface DriftTracker {
	postEditCalls: number;
	callsSinceTest: number;
	callsSinceGreenNudge: number;
	callsAfterCommit: number;
	postCommitNudged: boolean;
	editedFiles: Set<string>;
	hasCommitted: boolean;
}

const driftByState = new WeakMap<GuardState, DriftTracker>();

function newDriftTracker(): DriftTracker {
	return {
		postEditCalls: 0,
		callsSinceTest: 0,
		callsSinceGreenNudge: POST_GREEN_COOLDOWN_CALLS,
		callsAfterCommit: 0,
		postCommitNudged: false,
		editedFiles: new Set(),
		hasCommitted: false,
	};
}

function getDriftTracker(state: GuardState): DriftTracker {
	let tracker = driftByState.get(state);
	if (!tracker) {
		tracker = newDriftTracker();
		driftByState.set(state, tracker);
	}
	return tracker;
}

function resetRunState(state: GuardState): void {
	state.window = [];
	state.blockedCalls.clear();
	state.blockedShapes.clear();
	state.recoveries = 0;
	state.pendingRecovery = null;
	resetReadStreak(state);
	state.hasEdited = false;
	state.editStreak = 0;
	state.editedFiles.clear();
	driftByState.set(state, newDriftTracker());
}

export function resetGuardState(state: GuardState, sessionId = ""): void {
	state.sessionId = sessionId;
	resetRunState(state);
}

function withoutIntent(input: unknown): unknown {
	if (input === null || typeof input !== "object" || Array.isArray(input)) return input;
	const { i: _intent, ...rest } = input as Record<string, unknown>;
	return rest;
}

function callKeyFor(toolName: string, input: unknown): string {
	return `${toolName}\n${stableStringify(withoutIntent(input))}`;
}

function normalizeShapeValue(value: unknown): unknown {
	if (typeof value === "string") return value.replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
	if (Array.isArray(value)) return value.map(normalizeShapeValue);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, normalizeShapeValue(entry)]),
	);
}

function shapeKeyFor(toolName: string, input: unknown): string {
	return `${toolName}\n${stableStringify(normalizeShapeValue(withoutIntent(input)))}`;
}

function stableStringify(value: unknown): string {
	if (value === null) return "null";
	if (typeof value !== "object") return JSON.stringify(value) ?? "undefined";
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const entries = Object.entries(value)
		.filter(([, entry]) => entry !== undefined)
		.sort(([left], [right]) => left.localeCompare(right));
	return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
}

function resultText(content: unknown): string {
	if (!Array.isArray(content)) return String(content ?? "");
	return content
		.map(chunk => {
			if (chunk && typeof chunk === "object" && "type" in chunk && chunk.type === "text") {
				return "text" in chunk ? String(chunk.text ?? "") : "";
			}
			return JSON.stringify(chunk);
		})
		.join("\n");
}

const SILENT_SUCCESS_OUTPUT = new Set(["", "(no output, exit code 0)"]);
const SEARCH_MUTATION_RE = /(?:^|\s)(?:-exec|-execdir|-ok|-okdir|-delete)(?:\s|$)|>/;
const SHELL_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const HARMLESS_REDIR_RE = /(?:^|\s)(?:2>&1|[12&]?>\s*\/dev\/null)(?=\s|$)/g;

function bashCommandOf(input: unknown): string {
	return input && typeof input === "object" && "command" in input
		? String((input as { command?: unknown }).command ?? "").trim()
		: "";
}

function gitSubcommandOf(tokens: string[]): string {
	for (let i = 1; i < tokens.length; i += 1) {
		const tok = tokens[i];
		if (tok === "-C" || tok === "--git-dir" || tok === "--work-tree") {
			i += 1;
			continue;
		}
		if (!tok.startsWith("-")) return tok;
	}
	return "";
}

const SHELL_SEP_RE = /(?:'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|[^&|;\n'"]+)+/g;

function isMutatingReadCmd(head: string, tokens: string[], cleaned: string): boolean {
	if (head === "sed") return tokens.some(t => /^--in-place(?:=|$)|^-i/.test(t));
	return head === "find" && SEARCH_MUTATION_RE.test(cleaned);
}

function isReadOnlySegment(cleaned: string): boolean {
	if (!cleaned || />/.test(cleaned)) return false;
	const tokens = cleaned.split(/\s+/);
	const head = tokens[0] ?? "";
	if (head === "cd") return true;
	if (isMutatingReadCmd(head, tokens, cleaned)) return false;
	if (READONLY_BASH_CMDS.has(head)) return true;
	return head === "git" && READONLY_GIT_SUBCMDS.has(gitSubcommandOf(tokens));
}

export function isReadOnlyToolCall(toolName: string, input: unknown): boolean {
	if (READONLY_TOOLS.has(toolName)) return true;
	if (toolName !== "bash") return false;
	const cmd = bashCommandOf(input).replace(HARMLESS_REDIR_RE, " ").trim();
	if (!cmd) return false;
	const segments = [...cmd.matchAll(SHELL_SEP_RE)].map(m => m[0].trim()).filter(Boolean);
	return segments.length > 0 && segments.every(isReadOnlySegment);
}

function updateReadStreak(state: GuardState, observation: ToolObservation, text: string): string | undefined {
	if (MUTATING_FILE_TOOLS[observation.toolName]) {
		if (!observation.isError) state.hasEdited = true;
		resetReadStreak(state);
		return undefined;
	}
	if (!isReadOnlyToolCall(observation.toolName, observation.input)) {
		resetReadStreak(state);
		return undefined;
	}
	const lines = text ? text.split("\n").length : 0;
	state.readStreak += 1;
	state.readStreakLines += lines;
	state.readCallsSinceNudge += 1;
	state.readLinesSinceNudge += lines;
	const callLimit = state.hasEdited ? READ_STREAK_IMPL_LIMIT : READ_STREAK_DISCOVERY_LIMIT;
	const lineLimit = state.hasEdited ? READ_LINES_IMPL_LIMIT : READ_LINES_DISCOVERY_LIMIT;
	if (state.readCallsSinceNudge < callLimit || state.readLinesSinceNudge < lineLimit) return undefined;
	state.readCallsSinceNudge = 0;
	state.readLinesSinceNudge = 0;
	return `${GUARD_TAG} You have read ${state.readStreakLines} lines across ${state.readStreak} consecutive read-only calls. Decide whether you have enough context to plan your next edit or verification step, or continue reading if specific files are still needed.`;
}

function collectRawEditPaths(input: Record<string, unknown>): string[] {
	const raw: string[] = [];
	if (typeof input.path === "string") raw.push(input.path);
	if (Array.isArray(input.paths)) {
		for (const entry of input.paths) {
			if (typeof entry === "string") raw.push(entry);
		}
	}
	if (typeof input.input === "string") {
		for (const line of input.input.split("\n")) {
			if (line.startsWith(EDIT_OPEN_PREFIX)) raw.push(line.slice(EDIT_OPEN_PREFIX.length));
		}
	}
	return raw;
}

function editedCodePathsOf(input: unknown): string[] {
	if (!input || typeof input !== "object") return [];
	const paths: string[] = [];
	for (const raw of collectRawEditPaths(input as Record<string, unknown>)) {
		const normalized = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
		if (CODE_FILE_EXT_RE.test(normalized)) paths.push(normalized);
	}
	return paths;
}

function matchesToolCommand(toolName: string, input: unknown, pattern: RegExp): boolean {
	if (toolName === "bash") return pattern.test(bashCommandOf(input));
	if (toolName !== "eval" || !input || typeof input !== "object" || !("code" in input)) return false;
	return typeof input.code === "string" && pattern.test(input.code);
}

function isGreenTestSuiteRun(observation: ToolObservation, normalized: string): boolean {
	if (observation.isError || TEST_FAIL_OUTPUT_RE.test(normalized)) return false;
	return !matchesToolCommand(observation.toolName, observation.input, COMPILE_ONLY_TEST_RE);
}

function recordDriftObservation(state: GuardState, tracker: DriftTracker, observation: ToolObservation): void {
	if (!observation.isError && MUTATING_FILE_TOOLS[observation.toolName]) {
		const paths = editedCodePathsOf(observation.input);
		for (const p of paths) tracker.editedFiles.add(p);
		if (paths.length > 0 && tracker.hasCommitted) {
			tracker.callsAfterCommit = 0;
			tracker.postCommitNudged = false;
		}
	}
	if (state.hasEdited) {
		tracker.postEditCalls += 1;
		tracker.callsSinceGreenNudge += 1;
		if (tracker.hasCommitted) tracker.callsAfterCommit += 1;
	}
}

function evaluatePostGreenCommitNudge(
	tracker: DriftTracker,
	observation: ToolObservation,
	normalized: string,
): string | undefined {
	tracker.callsSinceTest = 0;
	const eligible =
		!tracker.hasCommitted &&
		tracker.editedFiles.size >= 3 &&
		tracker.postEditCalls >= POST_GREEN_COMMIT_MIN_CALLS &&
		tracker.callsSinceGreenNudge >= POST_GREEN_COOLDOWN_CALLS;
	if (!eligible || !isGreenTestSuiteRun(observation, normalized)) return undefined;
	tracker.callsSinceGreenNudge = 0;
	return `${GUARD_TAG} Test suite passed across ${tracker.editedFiles.size} edited files with 0 commits recorded yet. Once all requested task files/slices are complete and [astcheck-guard] FIX items are clear, create your atomic commit now before optional polishing (if a required task slice is still pending, finish it first; if you refine afterward, re-verify and git commit --amend --no-edit).`;
}

function recordCommitObservation(tracker: DriftTracker, observation: ToolObservation, normalized: string): void {
	tracker.callsSinceTest = 0;
	if (!observation.isError && !normalized.includes("[quality-gate] Blocked")) {
		tracker.hasCommitted = true;
		tracker.callsAfterCommit = 0;
		tracker.postCommitNudged = false;
	}
}

function evaluatePostCommitWrapup(tracker: DriftTracker): string | undefined {
	if (!tracker.hasCommitted || tracker.postCommitNudged || tracker.callsAfterCommit < POST_COMMIT_WRAPUP_CALLS) {
		return undefined;
	}
	tracker.postCommitNudged = true;
	return `${GUARD_TAG} You have run ${tracker.callsAfterCommit} tool calls since your commit without editing new files. If all requested task slices are committed and git status --short is clean, stop running extra checks and deliver your final report now.`;
}

function updateUntestedMultiFileDrift(
	state: GuardState,
	observation: ToolObservation,
	normalized: string,
): string | undefined {
	const tracker = getDriftTracker(state);
	recordDriftObservation(state, tracker, observation);
	if (!state.hasEdited) return undefined;
	if (matchesToolCommand(observation.toolName, observation.input, COMMIT_CMD_RE)) {
		recordCommitObservation(tracker, observation, normalized);
		return undefined;
	}
	const wrapup = evaluatePostCommitWrapup(tracker);
	if (wrapup) return wrapup;
	if (matchesToolCommand(observation.toolName, observation.input, TEST_SUITE_CMD_RE)) {
		return evaluatePostGreenCommitNudge(tracker, observation, normalized);
	}
	tracker.callsSinceTest += 1;
	if (tracker.editedFiles.size < 3 || tracker.callsSinceTest < UNTESTED_MULTI_FILE_CALL_LIMIT) return undefined;
	const count = tracker.callsSinceTest;
	tracker.callsSinceTest = 0;
	return `${GUARD_TAG} You have run ${count} tool calls across ${tracker.editedFiles.size} edited files without running tests or committing. Finish any remaining edits in your current task slice, then run fast scoped tests on the touched package only and commit.`;
}

function updateEditStreak(state: GuardState, observation: ToolObservation): string | undefined {
	if (matchesToolCommand(observation.toolName, observation.input, VERIFY_CMD_RE)) {
		state.editStreak = 0;
		state.editedFiles.clear();
		return undefined;
	}
	if (observation.isError || !MUTATING_FILE_TOOLS[observation.toolName]) return undefined;
	const codePaths = editedCodePathsOf(observation.input);
	if (codePaths.length === 0) return undefined;
	state.editStreak += 1;
	for (const codePath of codePaths) state.editedFiles.add(codePath);
	const multiFileHit = state.editStreak === MULTI_FILE_EDIT_STREAK_LIMIT && state.editedFiles.size >= 3;
	const streakHit = state.editStreak % UNVERIFIED_EDIT_STREAK_LIMIT === 0;
	if (!multiFileHit && !streakHit) return undefined;
	return `${GUARD_TAG} You have made ${state.editStreak} code edits across ${state.editedFiles.size} file(s) without compiling or running tests. Finish any pending [astcheck-guard] FIX edits in your slice first, then run a fast compile/typecheck (e.g. go build / pyright / tsc — save full test suites for Phase 3).`;
}

// bashFamilyKey returns the executable of the first command segment that is neither a `cd` nor an assignment, so a `cd repo && cmd` prefix does not hide the command head.
function taskItemAgent(item: unknown): string {
	if (!item || typeof item !== "object") return "";
	const raw = (item as { agent?: unknown }).agent;
	return typeof raw === "string" ? raw.trim() : "";
}

function hasWritingTaskSubagent(input: unknown): boolean {
	const tasks = (input as { tasks?: unknown } | null)?.tasks;
	if (!Array.isArray(tasks) || tasks.length === 0) return false;
	for (const item of tasks) {
		const agent = taskItemAgent(item);
		if (!agent || !READONLY_SUBAGENTS.has(agent)) return true;
	}
	return false;
}

function bashFamilyKey(input: unknown): string {
	const cmd = bashCommandOf(input).replace(HARMLESS_REDIR_RE, " ").trim();
	if (!cmd) return "";
	const segments = [...cmd.matchAll(SHELL_SEP_RE)].map(match => match[0].trim()).filter(Boolean);
	for (const segment of segments) {
		const head = segment.split(/\s+/).find(token => !SHELL_ASSIGNMENT_RE.test(token));
		if (head === undefined || head === "cd") continue;
		return head;
	}
	return "";
}

function pushObservation(state: GuardState, observation: Observation): void {
	state.window.push(observation);
	if (state.window.length > OBSERVATION_WINDOW) state.window.shift();
}

function trip(state: GuardState, repeated: Observation[], notice: string): GuardDecision {
	for (const entry of repeated) {
		state.blockedCalls.add(entry.callKey);
	}
	state.window = [];
	return { stop: true, notice };
}

// countsTowardResult reports whether an identical result counts toward UNCHANGED_RESULT_LIMIT; a silent bash success counts only when its command head produced that same result more than once in the window.
function countsTowardResult(entry: Observation, window: Observation[], resultHash: string): boolean {
	if (entry.countsResult) return true;
	if (entry.familyKey === "") return false;
	return window.filter(other => other.familyKey === entry.familyKey && other.resultHash === resultHash).length >= 2;
}

function detectLoop(
	state: GuardState,
	toolName: string,
	identicalKey: string,
	resultHash: string,
): GuardDecision {
	const sameCall = state.window.filter(entry => entry.identicalKey === identicalKey);
	if (sameCall.length >= IDENTICAL_CALL_LIMIT) {
		return trip(
			state,
			sameCall,
			`${toolName} repeated the same call with the same result ${sameCall.length} times`,
		);
	}
	const sameResult = state.window.filter(
		entry => entry.resultHash === resultHash && countsTowardResult(entry, state.window, resultHash),
	);
	if (sameResult.length >= UNCHANGED_RESULT_LIMIT) {
		for (const entry of sameResult) {
			state.blockedShapes.add(entry.shapeKey);
		}
		return trip(
			state,
			sameResult,
			`${toolName} returned the same result ${sameResult.length} times in a row with different arguments`,
		);
	}
	return { stop: false };
}

function resetOnDistinctFileEdit(state: GuardState, observation: ToolObservation, callKey: string): void {
	// A distinct successful file edit/write changes workspace state, clearing
	// prior blocks and read/build/test entries while keeping prior edit/write
	// entries so alternating A->B->A->B edits still trip IDENTICAL_CALL_LIMIT.
	if (observation.isError || !MUTATING_FILE_TOOLS[observation.toolName]) return;
	if (state.window.some(entry => entry.callKey === callKey)) return;
	state.blockedCalls.clear();
	state.blockedShapes.clear();
	state.window = state.window
		.filter(entry => MUTATING_FILE_TOOLS[entry.toolName])
		.map(entry => ({ ...entry, countsResult: false }));
}

function buildObservation(observation: ToolObservation, callKey: string, normalized: string): Observation {
	const shapeKey = shapeKeyFor(observation.toolName, observation.input);
	const prefix = observation.isError ? "error" : "ok";
	const resultHash = createHash("sha256").update(`${prefix}\n${normalized}`).digest("hex");
	const isMutatingFileTool = Boolean(MUTATING_FILE_TOOLS[observation.toolName]);
	const silentSuccess =
		observation.toolName === "bash" && !observation.isError && SILENT_SUCCESS_OUTPUT.has(normalized);
	const familyKey = observation.toolName === "bash" ? bashFamilyKey(observation.input) : "";
	const countsResult = isMutatingFileTool && !observation.isError ? false : !silentSuccess;
	return {
		toolName: observation.toolName,
		callKey,
		shapeKey,
		identicalKey: `${callKey}\n${resultHash}`,
		resultHash,
		familyKey,
		countsResult,
	};
}

export function observeToolResult(state: GuardState, observation: ToolObservation): GuardDecision {
	if (IGNORED_TOOLS.has(observation.toolName)) {
		return { stop: false };
	}
	const callKey = callKeyFor(observation.toolName, observation.input);
	resetOnDistinctFileEdit(state, observation, callKey);
	const normalized = resultText(observation.content).replace(/\r\n/g, "\n").trim();
	const entry = buildObservation(observation, callKey, normalized);
	pushObservation(state, entry);
	const loop = detectLoop(state, observation.toolName, entry.identicalKey, entry.resultHash);
	if (loop.stop) {
		resetReadStreak(state);
		return loop;
	}
	const readNudge = updateReadStreak(state, observation, normalized);
	const editNudge = updateEditStreak(state, observation);
	const driftNudge = updateUntestedMultiFileDrift(state, observation, normalized);
	const nudge = readNudge ?? editNudge ?? driftNudge;
	return nudge ? { stop: false, nudge } : loop;
}

function isBlockedCall(state: GuardState, toolName: string, input: unknown): boolean {
	if (IGNORED_TOOLS.has(toolName)) return false;
	if (state.blockedCalls.has(callKeyFor(toolName, input))) return true;
	return state.blockedShapes.has(shapeKeyFor(toolName, input));
}

function syncSession(state: GuardState, ctx: ExtensionContext): void {
	const sessionId = ctx.sessionManager.getSessionId();
	if (state.sessionId === sessionId) return;
	resetGuardState(state, sessionId);
}

function originalRequest(ctx: ExtensionContext): string | undefined {
	let entries: readonly unknown[];
	try {
		entries = ctx.sessionManager.getBranch();
	} catch {
		return undefined;
	}
	let fallback: string | undefined;
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index] as SessionEntryLike | undefined;
		const message = entry?.type === "message" ? entry.message : undefined;
		if (message?.role !== "user") continue;
		const text = resultText(message.content).trim();
		if (text.length === 0 || text.includes(RECOVERY_MARKER)) continue;
		const clipped = text.length > 500 ? `${text.slice(0, 500)}…` : text;
		if (message.attribution !== "agent") return clipped;
		fallback ??= clipped;
	}
	return fallback;
}

export default function toolLoopGuard(pi: ExtensionAPI): void {
	const state = createGuardState();
	let cancelPendingTimer: (() => void) | undefined;

	const cancelRecovery = () => {
		cancelPendingTimer?.();
		cancelPendingTimer = undefined;
		state.pendingRecovery = null;
	};

	const sendRecovery = async (ctx: ExtensionContext, text: string) => {
		try {
			await pi.sendUserMessage(text, { attribution: "agent" });
		} catch (error) {
			if (ctx.hasUI) {
				ctx.ui.notify(`${GUARD_TAG} Failed to send auto-continue message: ${String(error)}`, "error");
			}
		}
	};

	const pollRecovery = (ctx: ExtensionContext, idlePolls: number, polls: number): void => {
		if (state.pendingRecovery === null) return;
		const ready = ctx.isIdle() && !ctx.hasPendingMessages();
		const nextIdle = ready ? idlePolls + 1 : 0;
		if (nextIdle < 2 && polls < RECOVERY_MAX_POLLS) {
			const timer = ctx.setTimeout(() => pollRecovery(ctx, nextIdle, polls + 1), RECOVERY_POLL_MS);
			cancelPendingTimer = () => ctx.clearTimer(timer);
			return;
		}
		const text = state.pendingRecovery;
		state.pendingRecovery = null;
		cancelPendingTimer = undefined;
		if (nextIdle < 2) {
			if (ctx.hasUI) {
				ctx.ui.notify(`${GUARD_TAG} Session stayed busy; skipped auto-continue.`, "error");
			}
			return;
		}
		void sendRecovery(ctx, text);
	};

	const scheduleRecovery = (ctx: ExtensionContext, text: string): void => {
		cancelRecovery();
		state.pendingRecovery = text;
		const timer = ctx.setTimeout(() => pollRecovery(ctx, 0, 0), RECOVERY_POLL_MS);
		cancelPendingTimer = () => ctx.clearTimer(timer);
	};

	const isSubagent = (ctx: ExtensionContext): boolean => {
		if (!("agent" in ctx) || typeof ctx.agent !== "object" || ctx.agent === null) return false;
		return "kind" in ctx.agent && ctx.agent.kind === "sub";
	};

	const stopLoop = (ctx: ExtensionContext, summary: string): string => {
		const isHeadlessMain = !ctx.hasUI && !isSubagent(ctx);
		if (state.recoveries >= MAX_LOOP_RECOVERIES) {
			ctx.abort();
			cancelRecovery();
			resetRunState(state);
			const notice = `${GUARD_TAG} Runaway tool-call loop: auto-continue limit (${MAX_LOOP_RECOVERIES}) reached (${summary}). Stopped the turn.`;
			if (ctx.hasUI) ctx.ui.notify(notice, "error");
			return notice;
		}
		// In headless print mode (`omp -p`), ctx.abort() exits the process with code 1
		// before async sendUserMessage recovery completes. Steer up to the cap, then abort.
		if (isHeadlessMain) {
			cancelRecovery();
			state.recoveries += 1;
			return `${GUARD_TAG} Loop detected (${summary}; ${state.recoveries}/${MAX_LOOP_RECOVERIES}). Do not repeat that tool call or a close variant of it; choose a different tool or approach and continue the task.`;
		}
		ctx.abort();
		const goal = originalRequest(ctx);
		if (goal === undefined) {
			cancelRecovery();
			const notice = `${GUARD_TAG} Loop detected (${summary}); stopped the turn without auto-continue because the original request was unavailable.`;
			if (ctx.hasUI) ctx.ui.notify(notice, "warning");
			return notice;
		}
		state.recoveries += 1;
		scheduleRecovery(
			ctx,
			[
				`${GUARD_TAG} ${RECOVERY_MARKER}.`,
				`The previous turn was stopped because ${summary}.`,
				"Do not repeat that tool call or a close variant of it. Choose a different tool or approach and continue the task.",
				`Original user request: ${goal}`,
			].join("\n"),
		);
		const notice = `${GUARD_TAG} Loop detected (${summary}); stopping the turn to auto-continue (${state.recoveries}/${MAX_LOOP_RECOVERIES}).`;
		if (ctx.hasUI) ctx.ui.notify(notice, "warning");
		return notice;
	};

	pi.on("session_start", () => {
		cancelRecovery();
		resetGuardState(state);
	});
	pi.on("session_clear", () => {
		cancelRecovery();
		resetGuardState(state);
	});
	pi.on("input", event => {
		if (event.source === "extension") return;
		cancelRecovery();
		resetRunState(state);
	});

	pi.on("tool_call", async (event, ctx) => {
		syncSession(state, ctx);
		if (event.toolName === "task" && !ctx.hasUI && !isSubagent(ctx) && hasWritingTaskSubagent(event.input)) {
			return {
				block: true,
				reason: `${GUARD_TAG} Headless Lean Implementer mode: do not delegate code edits to writing subagents (task/sonic) — parallel subagents fragment shared package types, bypass unit-wide [astcheck-guard] deduplication, and add multi-minute coordination overhead. Edit the target files directly in this main session.`,
			};
		}
		if (!isBlockedCall(state, event.toolName, event.input)) return;
		const summary = `blocked repeat of ${event.toolName}`;
		return { block: true, reason: stopLoop(ctx, summary) };
	});

	pi.on("tool_result", async (event, ctx) => {
		syncSession(state, ctx);
		const decision = observeToolResult(state, {
			toolName: event.toolName,
			input: event.input,
			content: event.content,
			isError: event.isError,
		});
		if (!decision.stop) {
			return decision.nudge ? { additionalContext: decision.nudge } : undefined;
		}
		if (!decision.notice) return;
		const notice = stopLoop(ctx, decision.notice);
		const noteBlock = { type: "text", text: `\n${notice}` };
		const content = Array.isArray(event.content) ? [...event.content, noteBlock] : [noteBlock];
		return { content, isError: true, additionalContext: notice };
	});
}
