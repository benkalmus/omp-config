import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createHash } from "node:crypto";

export const IDENTICAL_CALL_LIMIT = 4;
export const UNCHANGED_RESULT_LIMIT = 6;
export const QWEN4_IDENTICAL_CALL_LIMIT = 3;
export const QWEN4_UNCHANGED_RESULT_LIMIT = 5;
export const ACTION_STREAK_LIMIT = 3;
export const SEQUENCE_REPEAT_LIMIT = 3;
export const SEQUENCE_MAX_LENGTH = 6;
export const MAX_LOOP_RECOVERIES = 8;
export const THINKING_LOOP_REPEAT_LIMIT = 6;
export const THINKING_SENTENCE_REPEAT_LIMIT = 6;
const THINKING_LINE_WINDOW = 12;
const THINKING_SENTENCE_WINDOW = 12;
export const THINKING_PHRASE_REPEAT_LIMIT = 6;
const THINKING_SENTENCE_MIN_WORDS = 3;
const THINKING_PHRASE_MIN_WORDS = 3;
const THINKING_PHRASE_MAX_WORDS = 8;
const THINKING_STREAM_BUFFER_LIMIT = 4096;
const THINKING_LOG_EXCERPT_LIMIT = 2000;
const THINKING_STOPWORDS: Record<string, true> = {
	a: true, an: true, and: true, are: true, as: true, at: true, be: true, been: true, being: true,
	but: true, by: true, can: true, could: true, did: true, do: true, does: true, for: true,
	from: true, had: true, has: true, have: true, he: true, her: true, here: true, him: true,
	his: true, i: true, if: true, in: true, into: true, is: true, it: true, its: true, just: true,
	me: true, my: true, now: true, of: true, on: true, or: true, our: true, she: true, so: true,
	that: true, the: true, their: true, them: true, there: true, these: true, they: true,
	this: true, those: true, to: true, was: true, we: true, were: true, what: true, when: true,
	where: true, which: true, who: true, will: true, with: true, would: true, you: true, your: true,
};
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
	actionKey: string;
	resultHash: string;
	familyKey: string;
	callDescription: string;
	countsResult: boolean;
}

interface GuardState {
	sessionId: string;
	modelId: string;
	identicalLimit: number;
	unchangedLimit: number;
	window: Observation[];
	actionStreaks: Map<string, number>;
	effectStreaks: Map<string, number>;
	blockedCalls: Set<string>;
	blockedShapes: Set<string>;
	blockedActions: Set<string>;
	recoveries: number;
	recoveryPending: boolean;
	lastTripKey: string;
	repeatTripCount: number;
	lastRecoveryTemplate: number;
	pendingRecovery: string | null;
	readStreak: number;
	readStreakLines: number;
	readCallsSinceNudge: number;
	readLinesSinceNudge: number;
	hasEdited: boolean;
	editStreak: number;
	editedFiles: Set<string>;
	thinkingStreamBuffer: string;
	thinkingStreamRecent: string;
	thinkingStreamInFence: boolean;
	thinkingStreamLineWindow: string[];
	thinkingStreamSentenceWindow: string[];
	thinkingStreamHasDelta: boolean;
	thinkingStreamStopped: boolean;
}

interface ToolObservation {
	toolName: string;
	input: unknown;
	content: unknown;
	isError: boolean;
}

interface ThinkingHit {
	kind: "line" | "sentence" | "phrase";
	text: string;
	count: number;
}

interface GuardDecision {
	stop: boolean;
	notice?: string;
	nudge?: string;
	loopKey?: string;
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

function limitsForModel(modelId: string): { identical: number; unchanged: number } {
	if (/qwen4/i.test(modelId)) {
		return { identical: QWEN4_IDENTICAL_CALL_LIMIT, unchanged: QWEN4_UNCHANGED_RESULT_LIMIT };
	}
	return { identical: IDENTICAL_CALL_LIMIT, unchanged: UNCHANGED_RESULT_LIMIT };
}

export function createGuardState(modelId = ""): GuardState {
	const limits = limitsForModel(modelId);
	return {
		sessionId: "",
		modelId,
		identicalLimit: limits.identical,
		unchangedLimit: limits.unchanged,
		window: [],
		actionStreaks: new Map(),
		effectStreaks: new Map(),
		blockedCalls: new Set(),
		blockedShapes: new Set(),
		blockedActions: new Set(),
		recoveries: 0,
		recoveryPending: false,
		lastTripKey: "",
		repeatTripCount: 0,
		lastRecoveryTemplate: -1,
		pendingRecovery: null,
		readStreak: 0,
		readStreakLines: 0,
		readCallsSinceNudge: 0,
		readLinesSinceNudge: 0,
		hasEdited: false,
		editStreak: 0,
		editedFiles: new Set(),
		thinkingStreamBuffer: "",
		thinkingStreamRecent: "",
		thinkingStreamInFence: false,
		thinkingStreamLineWindow: [],
		thinkingStreamSentenceWindow: [],
		thinkingStreamHasDelta: false,
		thinkingStreamStopped: false,
	};
}

function resetReadStreak(state: GuardState): void {
	state.readStreak = 0;
	state.readStreakLines = 0;
	state.readCallsSinceNudge = 0;
	state.readLinesSinceNudge = 0;
}

function resetThinkingStream(state: GuardState): void {
	state.thinkingStreamBuffer = "";
	state.thinkingStreamRecent = "";
	state.thinkingStreamInFence = false;
	state.thinkingStreamLineWindow = [];
	state.thinkingStreamSentenceWindow = [];
	state.thinkingStreamHasDelta = false;
	state.thinkingStreamStopped = false;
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
	state.actionStreaks.clear();
	state.effectStreaks.clear();
	state.blockedCalls.clear();
	state.blockedShapes.clear();
	state.blockedActions.clear();
	state.recoveries = 0;
	state.recoveryPending = false;
	state.lastTripKey = "";
	state.repeatTripCount = 0;
	state.pendingRecovery = null;
	resetReadStreak(state);
	state.hasEdited = false;
	state.editStreak = 0;
	state.editedFiles.clear();
	driftByState.set(state, newDriftTracker());
	resetThinkingStream(state);
}

function resetRecoveryBudget(state: GuardState): void {
	state.recoveries = 0;
	state.recoveryPending = false;
	state.lastTripKey = "";
	state.repeatTripCount = 0;
}

const RECOVERY_TEMPLATES: Array<(summary: string, actionLine: string, repeatLine: string, goal: string) => string[]> = [
	(summary, actionLine, repeatLine, goal) => [
		`${GUARD_TAG} ${RECOVERY_MARKER}.`,
		`The previous turn was stopped because ${summary}.`,
		actionLine,
		...(repeatLine ? [repeatLine] : []),
		"Next action: state the failed hypothesis in one sentence, then either edit a file, run a different verification command, or ask the user.",
		`Original user request: ${goal}`,
	],
	(summary, actionLine, repeatLine, goal) => [
		`${GUARD_TAG} ${RECOVERY_MARKER}.`,
		`Loop stop: ${summary}.`,
		actionLine,
		...(repeatLine ? [repeatLine] : []),
		"Next action: choose one move now. Edit the file with your best hypothesis, run a different check, or state the blocker and ask.",
		`The task remains: ${goal}`,
	],
	(summary, actionLine, repeatLine, goal) => [
		`${GUARD_TAG} ${RECOVERY_MARKER}.`,
		`I stopped that turn before it burned more calls. Evidence: ${summary}.`,
		actionLine,
		...(repeatLine ? [repeatLine] : []),
		"Next action: one concrete action from the evidence you already have. No more re-checking.",
		`Original goal: ${goal}`,
	],
	(summary, actionLine, repeatLine, goal) => [
		`${GUARD_TAG} ${RECOVERY_MARKER}.`,
		`Same loop, different wording: ${summary}.`,
		actionLine,
		...(repeatLine ? [repeatLine] : []),
		"Next action: act on what you know. Make the edit, run a new verification, or ask the user a direct question.",
		`Task: ${goal}`,
	],
];

function nextRecoveryTemplate(state: GuardState): number {
	const count = RECOVERY_TEMPLATES.length;
	const index = (state.lastRecoveryTemplate + 1) % count;
	state.lastRecoveryTemplate = index;
	return index;
}

function repeatTripLine(state: GuardState, loopKey: string): string {
	if (loopKey === "") {
		state.lastTripKey = "";
		state.repeatTripCount = 0;
		return "";
	}
	state.repeatTripCount = state.lastTripKey === loopKey ? state.repeatTripCount + 1 : 1;
	state.lastTripKey = loopKey;
	if (state.repeatTripCount < 2) return "";
	return "This is the same loop after a recovery. Do not restate the failed hypothesis; take the next action now.";
}

export function resetGuardState(state: GuardState, sessionId = "", modelId = ""): void {
	state.sessionId = sessionId;
	state.modelId = modelId;
	const limits = limitsForModel(modelId);
	state.identicalLimit = limits.identical;
	state.unchangedLimit = limits.unchanged;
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

function isReadOnlySegment(cleaned: string): boolean {
	if (!cleaned || />/.test(cleaned)) return false;
	const tokens = cleaned.split(/\s+/);
	const head = tokens[0]!;
	if (head === "cd") return true;
	if (head === "sed" && /(?:^|\s)(?:--in-place(?:=|\s|$)|-i)/.test(cleaned)) return false;
	if (head === "find" && SEARCH_MUTATION_RE.test(cleaned)) return false;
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

function hasWritingTaskSubagent(input: unknown): boolean {
	const tasks = (input as { tasks?: unknown } | null)?.tasks;
	if (!Array.isArray(tasks)) return false;
	for (const item of tasks) {
		const raw = item && typeof item === "object" && "agent" in item ? item.agent : "";
		if (typeof raw !== "string" || !READONLY_SUBAGENTS.has(raw.trim())) return true;
	}
	return false;
}

// bashFamilyKey returns the executable of the first command segment that is neither a `cd` nor an assignment, so a `cd repo && cmd` prefix does not hide the command head.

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

const ACTION_CLASS_BY_COMMAND: Record<string, string> = {
	grep: "search",
	rg: "search",
	ag: "search",
	ack: "search",
	find: "search",
	fd: "search",
	cat: "read",
	head: "read",
	tail: "read",
	sed: "read",
	bat: "read",
};

const ACTION_CLASS_BY_TOOL: Record<string, string> = {
	read: "read",
	grep: "search",
	glob: "search",
	find: "search",
	lsp: "read",
	ast_grep: "search",
};

function bashActionKey(input: unknown): string {
	const cmd = bashCommandOf(input).replace(HARMLESS_REDIR_RE, " ").trim();
	if (!cmd) return "";
	const segments = [...cmd.matchAll(SHELL_SEP_RE)].map(match => match[0].trim()).filter(Boolean);
	for (const segment of segments) {
		const tokens = segment.split(/\s+/);
		const headIndex = tokens.findIndex(token => !SHELL_ASSIGNMENT_RE.test(token));
		const head = tokens[headIndex];
		if (head === undefined || head === "cd") continue;
		const kind = ACTION_CLASS_BY_COMMAND[head];
		if (kind === undefined) return "";
		const resources = tokens
			.slice(headIndex + 1)
			.filter(token => !token.startsWith("-") && !/^\d+(?:,\d+)?[a-z]?$/i.test(token))
			.join(" ");
		return `${kind}|${resources}`;
	}
	return "";
}

function toolActionKey(toolName: string, input: unknown): string {
	const kind = ACTION_CLASS_BY_TOOL[toolName];
	if (kind === undefined) return "";
	if (input !== null && typeof input === "object") {
		const values = input as Record<string, unknown>;
		const resources = ["path", "pattern", "query", "glob"]
			.map(key => values[key])
			.filter((value): value is string => typeof value === "string" && value.length > 0);
		if (resources.length > 0) return `${kind}|${resources.join("\n")}`;
	}
	return `${kind}|${stableStringify(withoutIntent(input))}`;
}

function actionKeyFor(toolName: string, input: unknown): string {
	return toolName === "bash" ? bashActionKey(input) : toolActionKey(toolName, input);
}

function callDescriptionFor(toolName: string, input: unknown): string {
	const raw = toolName === "bash" ? bashCommandOf(input) : stableStringify(withoutIntent(input));
	const clipped = raw.length > 160 ? `${raw.slice(0, 160)}…` : raw;
	return `${toolName} ${clipped}`;
}

function trip(state: GuardState, repeated: Observation[], notice: string, loopKey = ""): GuardDecision {
	for (const entry of repeated) {
		state.blockedCalls.add(entry.callKey);
		if (entry.actionKey !== "") state.blockedActions.add(entry.actionKey);
	}
	state.actionStreaks.clear();
	state.effectStreaks.clear();
	state.window = [];
	return { stop: true, notice, loopKey };
}

// countsTowardResult reports whether an identical result counts toward UNCHANGED_RESULT_LIMIT; a silent bash success counts only when its command head produced that same result more than once in the window.
function countsTowardResult(entry: Observation, window: Observation[], resultHash: string): boolean {
	if (entry.countsResult) return true;
	if (entry.familyKey === "") return false;
	return window.filter(other => other.familyKey === entry.familyKey && other.resultHash === resultHash).length >= 2;
}

function recordStreak(
	window: Observation[],
	streaks: Map<string, number>,
	field: "actionKey" | "resultHash",
	key: string,
	limit: number,
): { count: number; repeated: Observation[] } | undefined {
	const recent = window.slice(0, -1).some(other => other[field] === key);
	const count = recent ? (streaks.get(key) ?? 0) + 1 : 1;
	streaks.set(key, count);
	if (count < limit) return undefined;
	return { count, repeated: window.filter(other => other[field] === key) };
}

function detectStreakLoops(
	state: GuardState,
	entry: Observation,
	sameCall: Observation[],
): GuardDecision | undefined {
	if (entry.actionKey !== "") {
		const hit = recordStreak(state.window, state.actionStreaks, "actionKey", entry.actionKey, ACTION_STREAK_LIMIT);
		// The identical-call threshold owns exact repeats; the action threshold owns
		// semantic variants such as grep -> rg, even when their output matches.
		if (hit && sameCall.length <= 1) {
			return trip(state, hit.repeated, `${entry.toolName} repeated the same action ${hit.count} times: ${entry.actionKey}`, entry.actionKey);
		}
	}
	if (!entry.countsResult) return undefined;
	const hit = recordStreak(state.window, state.effectStreaks, "resultHash", entry.resultHash, state.unchangedLimit);
	if (!hit) return undefined;
	return trip(
		state,
		hit.repeated,
		`${entry.toolName} returned the same result ${hit.count} times across the run: ${entry.callDescription}`,
		entry.resultHash,
	);
}

function detectLoop(state: GuardState, entry: Observation): GuardDecision {
	const sameCall = state.window.filter(other => other.identicalKey === entry.identicalKey);
	if (sameCall.length >= state.identicalLimit) {
		return trip(
			state,
			sameCall,
			`${entry.toolName} repeated the same call with the same result ${sameCall.length} times: ${entry.callDescription}`,
			entry.actionKey || entry.identicalKey,
		);
	}
	const sameResult = state.window.filter(
		other => other.resultHash === entry.resultHash && countsTowardResult(other, state.window, entry.resultHash),
	);
	if (sameResult.length >= state.unchangedLimit) {
		for (const other of sameResult) state.blockedShapes.add(other.shapeKey);
		return trip(
			state,
			sameResult,
			`${entry.toolName} returned the same result ${sameResult.length} times in a row with different arguments: ${entry.callDescription}`,
			entry.resultHash,
		);
	}
	return detectStreakLoops(state, entry, sameCall) ?? detectSequenceLoop(state) ?? { stop: false };
}

function isRepeatedSequence(keys: string[], length: number): boolean {
	for (let block = 1; block < SEQUENCE_REPEAT_LIMIT; block += 1) {
		for (let offset = 0; offset < length; offset += 1) {
			if (keys[block * length + offset] !== keys[offset]) return false;
		}
	}
	return true;
}

function detectSequenceLoop(state: GuardState): GuardDecision | undefined {
	for (let length = 2; length <= SEQUENCE_MAX_LENGTH; length += 1) {
		const span = length * SEQUENCE_REPEAT_LIMIT;
		if (state.window.length < span) continue;
		const recent = state.window.slice(-span);
		const allKeys = recent.map(entry => (entry.actionKey !== "" ? entry.actionKey : entry.callKey));
		const keys = allKeys.slice(0, length);
		if (new Set(keys).size < 2) continue;
		if (!isRepeatedSequence(allKeys, length)) continue;
		for (const entry of recent) state.blockedShapes.add(entry.shapeKey);
		const toolName = recent[recent.length - 1]?.toolName ?? "tool";
		return trip(
			state,
			recent,
			`${toolName} repeated a ${length}-call sequence ${SEQUENCE_REPEAT_LIMIT} times: ${keys.join(" -> ")}`,
			`sequence:${keys.join("|")}`,
		);
	}
	return undefined;
}

function resetOnDistinctFileEdit(state: GuardState, observation: ToolObservation, callKey: string): void {
	// A distinct successful file edit/write changes workspace state, clearing
	// prior blocks and read/build/test entries while keeping prior edit/write
	// entries so alternating A->B->A->B edits still trip IDENTICAL_CALL_LIMIT.
	if (observation.isError || !MUTATING_FILE_TOOLS[observation.toolName]) return;
	if (state.window.some(entry => entry.callKey === callKey)) return;
	state.blockedCalls.clear();
	state.blockedShapes.clear();
	state.blockedActions.clear();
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
		actionKey: actionKeyFor(observation.toolName, observation.input),
		resultHash,
		familyKey,
		callDescription: callDescriptionFor(observation.toolName, observation.input),
		countsResult,
	};
}

function noteRecoveryProgress(state: GuardState, observation: ToolObservation): void {
	if (!state.recoveryPending) return;
	if (!observation.isError && (MUTATING_FILE_TOOLS[observation.toolName] || matchesToolCommand(observation.toolName, observation.input, VERIFY_CMD_RE))) {
		resetRecoveryBudget(state);
	}
}

export function observeToolResult(state: GuardState, observation: ToolObservation): GuardDecision {
	if (IGNORED_TOOLS.has(observation.toolName)) {
		return { stop: false };
	}
	const callKey = callKeyFor(observation.toolName, observation.input);
	resetOnDistinctFileEdit(state, observation, callKey);
	const normalized = resultText(observation.content).replace(/\r\n/g, "\n").trim();
	const entry = buildObservation(observation, callKey, normalized);
	state.window.push(entry);
	if (state.window.length > OBSERVATION_WINDOW) state.window.shift();
	const loop = detectLoop(state, entry);
	if (loop.stop) {
		resetReadStreak(state);
		return loop;
	}
	noteRecoveryProgress(state, observation);
	const readNudge = updateReadStreak(state, observation, normalized);
	const editNudge = updateEditStreak(state, observation);
	const driftNudge = updateUntestedMultiFileDrift(state, observation, normalized);
	const nudge = readNudge ?? editNudge ?? driftNudge;
	return nudge ? { stop: false, nudge } : loop;
}

function isBlockedCall(state: GuardState, toolName: string, input: unknown): boolean {
	if (IGNORED_TOOLS.has(toolName)) return false;
	if (state.blockedCalls.has(callKeyFor(toolName, input))) return true;
	if (state.blockedShapes.has(shapeKeyFor(toolName, input))) return true;
	const actionKey = actionKeyFor(toolName, input);
	return actionKey !== "" && state.blockedActions.has(actionKey);
}

function syncSession(state: GuardState, ctx: ExtensionContext): void {
	const sessionId = ctx.sessionManager.getSessionId();
	const modelId = ctx.model?.id ?? "";
	if (state.sessionId === sessionId && state.modelId === modelId) return;
	resetGuardState(state, sessionId, modelId);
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

function thinkingTexts(content: unknown): string[] {
	if (!Array.isArray(content)) return [];
	const texts: string[] = [];
	for (const block of content) {
		if (block === null || typeof block !== "object") continue;
		if (!("type" in block) || block.type !== "thinking") continue;
		if ("thinking" in block && typeof block.thinking === "string") texts.push(block.thinking);
	}
	return texts;
}

function isToolCallBlock(block: unknown): boolean {
	if (block === null || typeof block !== "object") return false;
	return "type" in block && block.type === "toolCall";
}

function isNonEmptyTextBlock(block: unknown): boolean {
	if (block === null || typeof block !== "object") return false;
	if (!("type" in block) || block.type !== "text") return false;
	return "text" in block && typeof block.text === "string" && block.text.trim() !== "";
}

function isProseThinkingLine(line: string): boolean {
	if (/[`{}[\]();=<>|\\]/.test(line)) return false;
	if (line.includes("${")) return false;
	if (/^(?:\/\/|#|[-*+]|\d+[.)])\s/.test(line)) return false;
	return true;
}

function isThinkingFence(raw: string): boolean {
	return /^\s*(```|~~~)/.test(raw);
}

function thinkingLineKey(raw: string): string | undefined {
	const line = raw.trim();
	if (line === "" || line.split(/\s+/).length > 8 || !/[A-Za-z]/.test(line)) return undefined;
	if (!isProseThinkingLine(line)) return undefined;
	return line.toLowerCase();
}

function clipThinkingText(text: string): string {
	return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

function thinkingExcerpt(text: string): string {
	const trimmed = text.trim();
	return trimmed.length > THINKING_LOG_EXCERPT_LIMIT ? trimmed.slice(-THINKING_LOG_EXCERPT_LIMIT) : trimmed;
}

function logThinkingLoop(
	pi: ExtensionAPI,
	state: GuardState,
	stage: "streaming" | "final",
	hit: ThinkingHit,
	excerpt: string,
): void {
	try {
		pi.appendEntry("tool-loop-guard.thinking-loop", {
			timestamp: new Date().toISOString(),
			sessionId: state.sessionId,
			modelId: state.modelId,
			stage,
			kind: hit.kind,
			count: hit.count,
			text: clipThinkingText(hit.text),
			excerpt: thinkingExcerpt(excerpt),
		});
	} catch (error) {
		pi.logger.warn("tool-loop-guard: failed to persist thinking loop", { error: String(error) });
	}
}

function thinkingSentenceKey(raw: string): string | undefined {
	const text = raw.replace(/\s+/g, " ").trim();
	const words = text.split(" ").filter(Boolean);
	if (words.length < THINKING_SENTENCE_MIN_WORDS) return undefined;
	if (!/[A-Za-z]/.test(text) || !isProseThinkingLine(text)) return undefined;
	return text.toLowerCase();
}

function phraseKey(tokens: string[], start: number, length: number): string | undefined {
	const phrase = tokens.slice(start, start + length);
	if (!phrase.some(token => THINKING_STOPWORDS[token] !== true)) return undefined;
	return phrase.join(" ");
}

function phraseRun(tokens: string[], start: number, length: number, key: string): number {
	let count = 1;
	let next = start + length;
	while (next + length <= tokens.length && phraseKey(tokens, next, length) === key) {
		count += 1;
		next += length;
	}
	return count;
}

function repeatedPhraseInLine(line: string): { text: string; count: number } | undefined {
	if (!isProseThinkingLine(line)) return undefined;
	const tokens = line
		.toLowerCase()
		.split(/\s+/)
		.map(token => token.trim())
		.filter(token => /[a-z0-9]/.test(token));
	for (let length = THINKING_PHRASE_MIN_WORDS; length <= THINKING_PHRASE_MAX_WORDS; length += 1) {
		let start = 0;
		while (start + length <= tokens.length) {
			const key = phraseKey(tokens, start, length);
			if (key === undefined) {
				start += 1;
				continue;
			}
			const count = phraseRun(tokens, start, length, key);
			if (count >= THINKING_PHRASE_REPEAT_LIMIT) return { text: key, count };
			start += count * length;
		}
	}
	return undefined;
}

function noteThinkingLine(lineWindow: string[], raw: string): ThinkingHit | undefined {
	const key = thinkingLineKey(raw);
	if (key === undefined) return undefined;
	lineWindow.push(key);
	if (lineWindow.length > THINKING_LINE_WINDOW) lineWindow.shift();
	const count = lineWindow.filter(item => item === key).length;
	return count >= THINKING_LOOP_REPEAT_LIMIT ? { kind: "line", text: raw.trim(), count } : undefined;
}

function detectThinkingLine(
	raw: string,
	lineWindow: string[],
	sentenceWindow: string[],
): ThinkingHit | undefined {
	const lineHit = noteThinkingLine(lineWindow, raw);
	if (lineHit !== undefined) return lineHit;
	for (const sentence of raw.split(/(?<=[.!?])\s+/).map(part => part.trim()).filter(Boolean)) {
		const key = thinkingSentenceKey(sentence);
		if (key !== undefined) {
			sentenceWindow.push(key);
			if (sentenceWindow.length > THINKING_SENTENCE_WINDOW) sentenceWindow.shift();
			const count = sentenceWindow.filter(item => item === key).length;
			if (count >= THINKING_SENTENCE_REPEAT_LIMIT) return { kind: "sentence", text: sentence.trim(), count };
		}
		const phrase = repeatedPhraseInLine(sentence);
		if (phrase !== undefined) return { kind: "phrase", ...phrase };
	}
	return undefined;
}

function repeatedThinking(content: unknown): ThinkingHit | undefined {
	const lineWindow: string[] = [];
	const sentenceWindow: string[] = [];
	let inFence = false;
	for (const text of thinkingTexts(content)) {
		for (const raw of text.split(/\r?\n/)) {
			if (isThinkingFence(raw)) {
				inFence = !inFence;
				continue;
			}
			if (inFence) continue;
			const hit = detectThinkingLine(raw, lineWindow, sentenceWindow);
			if (hit !== undefined) return hit;
		}
	}
	return undefined;
}

function feedThinkingDelta(state: GuardState, delta: string): ThinkingHit | undefined {
	if (delta === "") return undefined;
	state.thinkingStreamBuffer += delta;
	const lastNewline = state.thinkingStreamBuffer.lastIndexOf("\n");
	if (lastNewline < 0) {
		if (state.thinkingStreamBuffer.length > THINKING_STREAM_BUFFER_LIMIT) {
			state.thinkingStreamBuffer = state.thinkingStreamBuffer.slice(-THINKING_STREAM_BUFFER_LIMIT);
		}
		return undefined;
	}
	const complete = state.thinkingStreamBuffer.slice(0, lastNewline + 1);
	state.thinkingStreamBuffer = state.thinkingStreamBuffer.slice(lastNewline + 1);
	for (const raw of complete.split("\n")) {
		if (isThinkingFence(raw)) {
			state.thinkingStreamInFence = !state.thinkingStreamInFence;
			continue;
		}
		if (state.thinkingStreamInFence) continue;
		const hit = detectThinkingLine(raw, state.thinkingStreamLineWindow, state.thinkingStreamSentenceWindow);
		if (hit !== undefined) return hit;
	}
	return undefined;
}

function finishThinkingStream(state: GuardState, content: string | undefined): ThinkingHit | undefined {
	if (!state.thinkingStreamHasDelta && content !== undefined) {
		const hit = feedThinkingDelta(state, content.endsWith("\n") ? content : `${content}\n`);
		state.thinkingStreamHasDelta = false;
		return hit;
	}
	const hit =
		state.thinkingStreamBuffer === "" || state.thinkingStreamInFence
			? undefined
			: detectThinkingLine(state.thinkingStreamBuffer, state.thinkingStreamLineWindow, state.thinkingStreamSentenceWindow);
	state.thinkingStreamBuffer = "";
	state.thinkingStreamHasDelta = false;
	return hit;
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

	const stopLoop = (ctx: ExtensionContext, summary: string, thinking = false, loopKey = ""): string => {
		const isHeadlessMain = !ctx.hasUI && !isSubagent(ctx);
		const actionLine = thinking
			? "Do not repeat that thinking line. Close the thinking loop and act on the goal."
			: "Do not call that tool or a close variant of it again this turn.";
		const repeatLine = repeatTripLine(state, loopKey);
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
			state.recoveryPending = true;
			return `${GUARD_TAG} Loop detected (${summary}; ${state.recoveries}/${MAX_LOOP_RECOVERIES}). ${actionLine}${repeatLine ? ` ${repeatLine}` : ""} Next action: state the failed hypothesis in one sentence, then change approach, edit a file, run a different verification, or ask the user.`;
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
		state.recoveryPending = true;
		scheduleRecovery(ctx, RECOVERY_TEMPLATES[nextRecoveryTemplate(state)]!(summary, actionLine, repeatLine, goal).join("\n"));
		const notice = `${GUARD_TAG} Loop detected (${summary}); stopping the turn to auto-continue (${state.recoveries}/${MAX_LOOP_RECOVERIES}).`;
		if (ctx.hasUI) ctx.ui.notify(notice, "warning");
		return notice;
	};

	const stopStreamingThinkingLoop = (ctx: ExtensionContext, hit: ThinkingHit): void => {
		if (state.thinkingStreamStopped) return;
		state.thinkingStreamStopped = true;
		logThinkingLoop(pi, state, "streaming", hit, state.thinkingStreamRecent);
		const label = hit.kind === "line" ? "" : `${hit.kind} `;
		const clipped = hit.text.length > 160 ? `${hit.text.slice(0, 160)}…` : hit.text;
		stopLoop(
			ctx,
			`Thinking loop detected while streaming: ${label}"${clipped}" repeated ${hit.count} times`,
			true,
			`thinking:${hit.kind}:${hit.text.toLowerCase()}`,
		);
		// stopLoop() resets run state at the recoverable cap; keep this message from re-tripping.
		state.thinkingStreamStopped = true;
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

	pi.on("message_start", (_event, ctx) => {
		syncSession(state, ctx);
		resetThinkingStream(state);
	});

	pi.on("message_update", (event, ctx) => {
		syncSession(state, ctx);
		const update = event.assistantMessageEvent;
		if (update.type === "start") {
			resetThinkingStream(state);
			return;
		}
		if (state.thinkingStreamStopped) return;
		if (update.type === "thinking_delta") {
			state.thinkingStreamHasDelta = true;
			state.thinkingStreamRecent = (state.thinkingStreamRecent + update.delta).slice(-THINKING_LOG_EXCERPT_LIMIT);
			const line = feedThinkingDelta(state, update.delta);
			if (line !== undefined) stopStreamingThinkingLoop(ctx, line);
			return;
		}
		if (update.type === "thinking_end") {
			if (!state.thinkingStreamHasDelta && update.content !== undefined) {
				state.thinkingStreamRecent = update.content.slice(-THINKING_LOG_EXCERPT_LIMIT);
			}
			const line = finishThinkingStream(state, update.content);
			if (line !== undefined) stopStreamingThinkingLoop(ctx, line);
		}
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
		return { block: true, reason: stopLoop(ctx, summary, false, actionKeyFor(event.toolName, event.input)) };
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
		const notice = stopLoop(ctx, decision.notice, false, decision.loopKey);
		const noteBlock = { type: "text", text: `\n${notice}` };
		const content = Array.isArray(event.content) ? [...event.content, noteBlock] : [noteBlock];
		return { content, isError: true, additionalContext: notice };
	});

	pi.on("assistant_message", (event, ctx) => {
		syncSession(state, ctx);
		if (state.thinkingStreamStopped) return;
		const repeated = repeatedThinking(event.message.content);
		if (repeated === undefined) {
			const content = event.message.content;
			if (state.recoveryPending && Array.isArray(content) && !content.some(isToolCallBlock) && content.some(isNonEmptyTextBlock)) {
				resetRecoveryBudget(state);
			}
			return;
		}
		logThinkingLoop(pi, state, "final", repeated, thinkingTexts(event.message.content).join("\n"));
		const label = repeated.kind === "line" ? "" : `${repeated.kind} `;
		const clipped = repeated.text.length > 160 ? `${repeated.text.slice(0, 160)}…` : repeated.text;
		stopLoop(
			ctx,
			`Thinking loop detected: ${label}"${clipped}" repeated ${repeated.count} times`,
			true,
			`thinking:${repeated.kind}:${repeated.text.toLowerCase()}`,
		);
	});
}
