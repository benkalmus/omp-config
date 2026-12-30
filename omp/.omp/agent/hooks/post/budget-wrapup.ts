import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const WRAPUP_TAG = "[budget-wrapup]";
const CHECKPOINTS = [25, 50, 75, 90] as const;

export interface WrapupState {
	sessionId: string;
	budgetTokens: number;
	usedTokens: number;
	startedAtMs: number;
	fired: Set<number>;
	pendingNotice: string | null;
}

export function parseTokenBudget(raw: string): number | null {
	const text = raw.trim().toLowerCase().replace(/[,_\s]/g, "");
	const match = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(text);
	if (!match) return null;
	const value = Number(match[1]);
	if (!Number.isFinite(value) || value <= 0) return null;
	const unit = match[2];
	const mult = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
	return Math.round(value * mult);
}

export function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return String(tokens);
}

function numericField(record: Record<string, unknown>, primary: string, fallback: string): number {
	return Number(record[primary] ?? record[fallback] ?? 0) || 0;
}

export function extractBillableTokens(usage: unknown): number {
	if (!usage || typeof usage !== "object") return 0;
	const u = usage as Record<string, unknown>;
	return (
		numericField(u, "input", "inputTokens") +
		numericField(u, "output", "outputTokens") +
		numericField(u, "cacheWrite", "cacheCreationInputTokens")
	);
}

function extractAssistantUsage(event: unknown): unknown {
	if (!event || typeof event !== "object" || !("message" in event)) return undefined;
	const msg = event.message;
	if (!msg || typeof msg !== "object" || !("role" in msg) || msg.role !== "assistant") return undefined;
	return "usage" in msg ? msg.usage : undefined;
}

function checkpointGuidance(pct: number): string {
	if (pct === 25) return "Scope check: finish discovery soon and start implementing.";
	if (pct === 50) return "Halfway: unify duplicates now and avoid expanding scope.";
	if (pct === 75) return "Wrap-up: stop refactoring, run final verification, and prepare your commit.";
	return "Finalize now: finish verification, commit/amend cleanly, and deliver.";
}

export function checkMilestones(state: WrapupState, nowMs: number): string | null {
	if (state.budgetTokens <= 0) return null;
	const pct = (state.usedTokens / state.budgetTokens) * 100;
	let highestNew: number | null = null;
	for (const mark of CHECKPOINTS) {
		if (pct >= mark && !state.fired.has(mark)) {
			state.fired.add(mark);
			highestNew = mark;
		}
	}
	if (highestNew === null) return null;
	const elapsedSec = Math.max(0, Math.round((nowMs - state.startedAtMs) / 1000));
	return `${WRAPUP_TAG} ${highestNew}% token checkpoint (${formatTokens(state.usedTokens)}/${formatTokens(state.budgetTokens)}, ${elapsedSec}s elapsed). ${checkpointGuidance(highestNew)}`;
}

export default function budgetWrapup(pi: ExtensionAPI): void {
	const state: WrapupState = {
		sessionId: "",
		budgetTokens: 0,
		usedTokens: 0,
		startedAtMs: Date.now(),
		fired: new Set<number>(),
		pendingNotice: null,
	};

	const reset = (sessionId = "") => {
		state.sessionId = sessionId;
		state.usedTokens = 0;
		state.startedAtMs = Date.now();
		state.fired.clear();
		state.pendingNotice = null;
	};

	pi.registerCommand("wrapup", {
		description: "Token-budget checkpoints (25/50/75/90%): /wrapup <tokens|off|status>",
		handler: async (args, ctx) => {
			const arg = String(args ?? "").trim().toLowerCase() || "status";
			if (arg === "off") {
				state.budgetTokens = 0;
				state.fired.clear();
				state.pendingNotice = null;
				ctx.ui.notify(`${WRAPUP_TAG} Disabled (free-cooking / /goal mode uninterrupted).`, "info");
				return;
			}
			if (arg === "status") {
				if (state.budgetTokens <= 0) {
					ctx.ui.notify(`${WRAPUP_TAG} off (used=${formatTokens(state.usedTokens)})`, "info");
					return;
				}
				const pct = ((state.usedTokens / state.budgetTokens) * 100).toFixed(1);
				const elapsedSec = Math.max(0, Math.round((Date.now() - state.startedAtMs) / 1000));
				const fired = [...state.fired].sort((a, b) => a - b).join(",") || "none";
				ctx.ui.notify(
					`${WRAPUP_TAG} ${formatTokens(state.usedTokens)}/${formatTokens(state.budgetTokens)} (${pct}%, ${elapsedSec}s, fired=[${fired}])`,
					"info",
				);
				return;
			}
			const parsed = parseTokenBudget(arg);
			if (!parsed) {
				ctx.ui.notify(`${WRAPUP_TAG} Invalid budget "${arg}". Examples: /wrapup 200k, /wrapup 500k, /wrapup off`, "warning");
				return;
			}
			state.budgetTokens = parsed;
			state.usedTokens = 0;
			state.startedAtMs = Date.now();
			state.fired.clear();
			state.pendingNotice = null;
			ctx.ui.notify(`${WRAPUP_TAG} Budget set to ${formatTokens(parsed)} tokens (checkpoints at 25/50/75/90%).`, "info");
		},
	});

	pi.on("session_start", (_event, ctx) => reset(ctx.sessionManager.getSessionId()));
	pi.on("session_clear", () => reset(state.sessionId));

	pi.on("message_end", (event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		const sessionId = ctx.sessionManager.getSessionId();
		if (state.sessionId !== sessionId) reset(sessionId);

		const usage = extractAssistantUsage(event);
		if (usage === undefined) return;
		state.usedTokens += extractBillableTokens(usage);

		const notice = checkMilestones(state, Date.now());
		if (!notice) return;
		state.pendingNotice = notice;
		if (ctx.hasUI) ctx.ui.notify(notice, "warning");
	});

	pi.on("tool_result", (_event, ctx) => {
		if (ctx.agent?.kind === "sub" || !state.pendingNotice) return;
		const notice = state.pendingNotice;
		state.pendingNotice = null;
		return { additionalContext: notice };
	});
}
