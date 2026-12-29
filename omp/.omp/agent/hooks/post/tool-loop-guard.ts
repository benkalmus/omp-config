import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createHash } from "node:crypto";

export const IDENTICAL_CALL_LIMIT = 4;
export const UNCHANGED_RESULT_LIMIT = 6;
export const OBSERVATION_WINDOW = 20;
const GUARD_TAG = "[tool-loop-guard]";
const IGNORED_TOOLS = new Set(["wait"]);
const MUTATING_FILE_TOOLS: Record<string, true> = { edit: true, write: true };

interface Observation {
	toolName: string;
	callKey: string;
	shapeKey: string;
	identicalKey: string;
	resultHash: string;
	countsResult: boolean;
}

interface GuardState {
	sessionId: string;
	window: Observation[];
	blockedCalls: Set<string>;
	blockedShapes: Set<string>;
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
}

export function createGuardState(): GuardState {
	return {
		sessionId: "",
		window: [],
		blockedCalls: new Set(),
		blockedShapes: new Set(),
	};
}

function resetRunState(state: GuardState): void {
	state.window = [];
	state.blockedCalls.clear();
	state.blockedShapes.clear();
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

function isTextChunk(chunk: unknown): chunk is { type: "text"; text?: unknown } {
	return Boolean(chunk && typeof chunk === "object" && "type" in chunk && chunk.type === "text");
}

function resultText(content: unknown): string {
	if (!Array.isArray(content)) return String(content ?? "");
	return content
		.map(chunk => (isTextChunk(chunk) ? String(chunk.text ?? "") : JSON.stringify(chunk)))
		.join("\n");
}

const SILENT_SUCCESS_OUTPUT = new Set(["", "(no output, exit code 0)"]);
const READONLY_SEARCH_CMDS = new Set(["find", "fd", "rg", "grep", "ls", "ag", "ack"]);

function isSilentBashSuccess(observation: ToolObservation, normalized: string): boolean {
	if (observation.isError || observation.toolName !== "bash" || !SILENT_SUCCESS_OUTPUT.has(normalized)) {
		return false;
	}
	const cmd =
		observation.input && typeof observation.input === "object" && "command" in observation.input
			? String(observation.input.command ?? "").trim()
			: "";
	const firstToken = cmd.split(/\s+/, 1)[0] ?? "";
	if (!READONLY_SEARCH_CMDS.has(firstToken)) return true;
	return /(?:^|\s)(?:-exec|-execdir|-ok|-okdir|-delete)(?:\s|$)|>/.test(cmd);
}

function resultFingerprint(normalized: string, isError: boolean): string {
	return createHash("sha256").update(`${isError ? "error" : "ok"}\n${normalized}`).digest("hex");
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
	const sameResult = state.window.filter(entry => entry.countsResult && entry.resultHash === resultHash);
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

export function observeToolResult(state: GuardState, observation: ToolObservation): GuardDecision {
	if (IGNORED_TOOLS.has(observation.toolName)) {
		return { stop: false };
	}
	const normalized = resultText(observation.content).replace(/\r\n/g, "\n").trim();
	const callKey = callKeyFor(observation.toolName, observation.input);
	const shapeKey = shapeKeyFor(observation.toolName, observation.input);
	const resultHash = resultFingerprint(normalized, observation.isError);
	const identicalKey = `${callKey}\n${resultHash}`;

	// Any different, unblocked successful call clears prior blocks so headless
	// sessions recover once strategy changes, while keeping window for cycles.
	if (!observation.isError && !state.blockedCalls.has(callKey) && !state.blockedShapes.has(shapeKey)) {
		state.blockedCalls.clear();
		state.blockedShapes.clear();
	}

	// A distinct successful file edit/write invalidates prior read/build/test
	// observations, while keeping prior edit/write entries so A->B->A->B still trips.
	const isMutatingFileTool = Boolean(MUTATING_FILE_TOOLS[observation.toolName]);
	if (
		!observation.isError &&
		isMutatingFileTool &&
		!state.window.some(entry => entry.callKey === callKey)
	) {
		state.window = state.window
			.filter(entry => MUTATING_FILE_TOOLS[entry.toolName])
			.map(entry => ({ ...entry, countsResult: false }));
	}

	const repeatedShape = state.window.some(entry => entry.shapeKey === shapeKey);
	const countsResult =
		isMutatingFileTool && !observation.isError
			? false
			: !isSilentBashSuccess(observation, normalized) || repeatedShape;
	pushObservation(state, {
		toolName: observation.toolName,
		callKey,
		shapeKey,
		identicalKey,
		resultHash,
		countsResult,
	});
	return detectLoop(state, observation.toolName, identicalKey, resultHash);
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

export default function toolLoopGuard(pi: ExtensionAPI): void {
	const state = createGuardState();

	const steerNotice = (ctx: ExtensionContext, summary: string): string => {
		const notice =
			`${GUARD_TAG} Loop detected (${summary}). ` +
			`Do not repeat that tool call; change strategy or edit code before retrying.`;
		if (ctx.hasUI) ctx.ui.notify(notice, "warning");
		return notice;
	};

	pi.on("session_start", () => {
		resetGuardState(state);
	});
	pi.on("session_clear", () => {
		resetGuardState(state);
	});
	pi.on("input", event => {
		if (event.source === "extension") return;
		resetRunState(state);
	});

	pi.on("tool_call", async (event, ctx) => {
		syncSession(state, ctx);
		if (!isBlockedCall(state, event.toolName, event.input)) return;
		return { block: true, reason: steerNotice(ctx, `blocked repeat of ${event.toolName}`) };
	});

	pi.on("tool_result", async (event, ctx) => {
		syncSession(state, ctx);
		const decision = observeToolResult(state, {
			toolName: event.toolName,
			input: event.input,
			content: event.content,
			isError: event.isError,
		});
		if (!decision.stop || !decision.notice) return;
		const notice = steerNotice(ctx, decision.notice);
		const noteBlock = { type: "text", text: `\n${notice}` };
		const content = Array.isArray(event.content) ? [...event.content, noteBlock] : [noteBlock];
		return { content, isError: true, additionalContext: notice };
	});
}
