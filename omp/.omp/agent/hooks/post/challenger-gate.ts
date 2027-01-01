import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const GATE_TAG = "[challenger-gate]";
const CHALLENGER_ALLOWED_TOOLS: Record<string, true> = {
	read: true,
	grep: true,
	glob: true,
	find: true,
	ast_grep: true,
};
const DIRECT_MUTATING_TOOLS: Record<string, true> = {
	edit: true,
	write: true,
	ast_edit: true,
};
const MUTATING_LSP_ACTIONS: Record<string, true> = {
	rename: true,
	code_actions: true,
	codeAction: true,
	move: true,
};
const SHELL_MUTATION_RE =
	/\b(sed\s+-i|perl\s+-[a-zA-Z]*i|tee\s+(-a\s+)?(?!\/dev\/null\b)[^\s|]+|cat\s*<<|(cat|echo|printf)\b[^>\n;|]*>>?(?![=&])\s*(?!\/dev\/null\b)[^\s&|;]+|python3?\b[^\n]*(\.write_(text|bytes)\(|open\([^,)]+,\s*(?:mode\s*=\s*)?['"][wax])|gofmt\s+[^\n]*-w|gofumpt\s+[^\n]*-w|mv\s+|cp\s+|rm\s+|git\s+(checkout|reset|apply|commit)\b)/;
const EVAL_MUTATION_RE = /\b(write\s*\(|Bun\.write\s*\(|write_text\s*\(|write_bytes\s*\(|open\([^,)]+,\s*(?:mode\s*=\s*)?['"][wax])/;

interface GateState {
	sessionId: string;
	enabled: boolean;
	passed: boolean;
}

export function createGateState(enabled = false): GateState {
	return { sessionId: "", enabled, passed: false };
}

function isMutatingBashOrEval(toolName: string, input: Record<string, unknown>): boolean {
	if (toolName === "bash" && "command" in input) {
		return SHELL_MUTATION_RE.test(String(input.command ?? ""));
	}
	if (toolName === "eval" && "code" in input) {
		return EVAL_MUTATION_RE.test(String(input.code ?? ""));
	}
	return false;
}

export function isMutatingToolCall(toolName: string, input: unknown): boolean {
	if (DIRECT_MUTATING_TOOLS[toolName]) return true;
	if (!input || typeof input !== "object") return false;
	const obj = input as Record<string, unknown>;
	if (toolName === "lsp") {
		return "action" in obj && Boolean(MUTATING_LSP_ACTIONS[String(obj.action ?? "")]);
	}
	return isMutatingBashOrEval(toolName, obj);
}

export function isChallengerTaskCall(toolName: string, input: unknown): boolean {
	if (toolName !== "task" || !input || typeof input !== "object" || !("tasks" in input)) {
		return false;
	}
	const tasks = input.tasks;
	if (!Array.isArray(tasks)) return false;
	return tasks.some(item => Boolean(item && typeof item === "object" && "agent" in item && item.agent === "challenger"));
}

export default function challengerGate(pi: ExtensionAPI): void {
	const state = createGateState(false);

	pi.registerCommand("challenger", {
		description: "Toggle pre-edit cross-family challenger gate: /challenger on|off|status",
		handler: async (args, ctx) => {
			const mode = String(args ?? "").trim().toLowerCase() || "status";
			if (mode === "on") {
				state.enabled = true;
				state.passed = false;
				ctx.ui.notify(`${GATE_TAG} Enabled: first repository mutation requires a completed challenger review.`, "info");
				return;
			}
			if (mode === "off") {
				state.enabled = false;
				ctx.ui.notify(`${GATE_TAG} Disabled for this session.`, "info");
				return;
			}
			ctx.ui.notify(`${GATE_TAG} enabled=${state.enabled} passed=${state.passed}`, "info");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		state.sessionId = ctx.sessionManager.getSessionId();
		state.passed = false;
	});
	pi.on("session_clear", () => {
		state.passed = false;
	});

	pi.on("tool_call", async (event, ctx) => {
		if (ctx.agent?.kind === "sub") {
			if (ctx.agent.name === "challenger" && !CHALLENGER_ALLOWED_TOOLS[event.toolName]) {
				return {
					block: true,
					reason: `${GATE_TAG} Subagent "challenger" is strictly read-only; tool "${event.toolName}" is disallowed.`,
				};
			}
			return;
		}
		const sessionId = ctx.sessionManager.getSessionId();
		if (state.sessionId !== sessionId) {
			state.sessionId = sessionId;
			state.passed = false;
		}
		if (!state.enabled || state.passed) return;
		if (!isMutatingToolCall(event.toolName, event.input)) return;

		return {
			block: true,
			reason: `${GATE_TAG} Pre-edit challenger gate is active. Draft a brief 2-option design proposal and run task with agent="challenger" before modifying repository files (or run /challenger off).`,
		};
	});

	pi.on("tool_result", async (event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		if (!state.enabled || state.passed || event.isError) return;
		if (isChallengerTaskCall(event.toolName, event.input)) {
			state.passed = true;
		}
	});
}
