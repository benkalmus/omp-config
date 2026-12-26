import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createHash } from "node:crypto";

export const IDENTICAL_CALL_LIMIT = 4;
export const UNCHANGED_RESULT_LIMIT = 6;
export const BLOCKED_RETRY_LIMIT = 2;
const GUARD_TAG = "[tool-loop-guard]";
const IGNORED_TOOLS = new Set(["wait"]);

interface GuardState {
	sessionId: string;
	identicalKey: string;
	identicalCount: number;
	unchangedKey: string;
	unchangedCount: number;
	blockedCallKey: string;
	blockedRetries: number;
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
		identicalKey: "",
		identicalCount: 0,
		unchangedKey: "",
		unchangedCount: 0,
		blockedCallKey: "",
		blockedRetries: 0,
	};
}

function resetCounters(state: GuardState): void {
	state.identicalKey = "";
	state.identicalCount = 0;
	state.unchangedKey = "";
	state.unchangedCount = 0;
}

export function resetGuardState(state: GuardState, sessionId = ""): void {
	state.sessionId = sessionId;
	state.blockedCallKey = "";
	state.blockedRetries = 0;
	resetCounters(state);
}

function callKeyFor(toolName: string, input: unknown): string {
	return `${toolName}\n${stableStringify(input)}`;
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

export function observeToolResult(state: GuardState, observation: ToolObservation): GuardDecision {
	if (IGNORED_TOOLS.has(observation.toolName)) {
		return { stop: false };
	}
	const normalized = resultText(observation.content).replace(/\r\n/g, "\n").trim();
	const result = resultFingerprint(normalized, observation.isError);
	const callKey = callKeyFor(observation.toolName, observation.input);
	const identicalKey = `${callKey}\n${result}`;
	const unchangedKey = `${observation.toolName}\n${result}`;

	state.identicalCount = identicalKey === state.identicalKey ? state.identicalCount + 1 : 1;
	state.identicalKey = identicalKey;
	if (isSilentBashSuccess(observation, normalized)) {
		state.unchangedKey = "";
		state.unchangedCount = 0;
	} else {
		state.unchangedCount = unchangedKey === state.unchangedKey ? state.unchangedCount + 1 : 1;
		state.unchangedKey = unchangedKey;
	}

	if (state.identicalCount >= IDENTICAL_CALL_LIMIT) {
		const count = state.identicalCount;
		resetCounters(state);
		state.blockedCallKey = callKey;
		state.blockedRetries = 0;
		return {
			stop: true,
			notice: `${observation.toolName} repeated the same call with the same result ${count} times in a row`,
		};
	}
	if (state.unchangedCount >= UNCHANGED_RESULT_LIMIT) {
		const count = state.unchangedCount;
		resetCounters(state);
		state.blockedCallKey = callKey;
		state.blockedRetries = 0;
		return {
			stop: true,
			notice: `${observation.toolName} returned the same result ${count} consecutive times with different arguments`,
		};
	}
	return { stop: false };
}

export default function toolLoopGuard(pi: ExtensionAPI): void {
	const state = createGuardState();
	pi.on("session_start", () => resetGuardState(state));
	pi.on("session_clear", () => resetGuardState(state));

	pi.on("tool_call", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (state.sessionId !== sessionId) resetGuardState(state, sessionId);
		if (!state.blockedCallKey || IGNORED_TOOLS.has(event.toolName)) return;

		const key = callKeyFor(event.toolName, event.input);
		if (key === state.blockedCallKey) {
			state.blockedRetries += 1;
			const stop = state.blockedRetries >= BLOCKED_RETRY_LIMIT;
			const reason = stop
				? `${GUARD_TAG} Stopped the turn: "${event.toolName}" was called with the same arguments again after the loop guard blocked it. The result cannot change; report the blocker to the user instead of retrying.`
				: `${GUARD_TAG} Blocked another identical "${event.toolName}" call. The result cannot change. Change arguments, use a different tool, or end the turn and report the blocker.`;
			if (stop) {
				state.blockedRetries = 0;
				if (ctx.hasUI) ctx.ui.notify(reason, "error");
				ctx.abort();
			}
			return { block: true, reason };
		}
		state.blockedCallKey = "";
		state.blockedRetries = 0;
	});

	pi.on("tool_result", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (state.sessionId !== sessionId) resetGuardState(state, sessionId);

		const decision = observeToolResult(state, {
			toolName: event.toolName,
			input: event.input,
			content: event.content,
			isError: event.isError,
		});
		if (!decision.stop || !decision.notice) return;

		const notice = `${GUARD_TAG} Repeated tool-call loop detected: ${decision.notice}. Do not repeat this call; change your approach, arguments, or tool. Repeating it will stop the turn.`;
		const noteBlock = { type: "text", text: `\n${notice}` };
		const content = Array.isArray(event.content) ? [...event.content, noteBlock] : [noteBlock];
		if (ctx.hasUI) ctx.ui.notify(notice, "warning");
		return { content, isError: true, additionalContext: notice };
	});
}
