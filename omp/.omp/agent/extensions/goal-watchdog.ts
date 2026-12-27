import type { ExtensionAPI, ExtensionContext, SessionModeState } from "@oh-my-pi/pi-coding-agent";

// Interactive goal continuation fires its hidden prompt 800ms after agent_end.
// Wait just past that window so the watchdog fires as soon as the goal loop
// actually fails to resume, without racing a normal continuation.
const CONTINUATION_SETTLE_MS = 1_000;
const MAX_STALL_NUDGES = 3;
const WATCHDOG_TAG = "[goal-watchdog]";

export function buildGoalWatchdogNudge(objective: string | undefined): string {
	const goal = objective?.trim() || "(objective unavailable)";
	return [
		`${WATCHDOG_TAG} The goal is still active, but the agent stopped before completion.`,
		`Objective: ${goal}`,
		"Compare your results against the objective's success criteria using the current repository state and command output.",
		"If any criterion is unmet or unverified, continue with the next concrete tool call toward it.",
		"Do not end a turn with only a status report.",
		'Call goal({op:"complete"}) only when every criterion is verified.',
	].join("\n");
}

function isMainTui(ctx: ExtensionContext): boolean {
	return ctx.agent?.kind !== "sub" && ctx.mode === "tui" && ctx.sessionModes !== undefined;
}

export default function goalWatchdog(pi: ExtensionAPI): void {
	let cancelScheduled: (() => void) | undefined;
	let sessionId = "";
	let goalId: string | undefined;
	let goalStatus: string | undefined;
	let nudgePending = false;
	let awaitingNudgeTurn = false;
	let turnSawToolCall = false;
	let noProgressNudges = 0;
	let stoppedForStall = false;

	const cancelTimer = () => {
		cancelScheduled?.();
		cancelScheduled = undefined;
	};

	const resetSession = () => {
		cancelTimer();
		sessionId = "";
		goalId = undefined;
		goalStatus = undefined;
		nudgePending = false;
		awaitingNudgeTurn = false;
		turnSawToolCall = false;
		noProgressNudges = 0;
		stoppedForStall = false;
	};

	const resetStall = () => {
		noProgressNudges = 0;
		stoppedForStall = false;
	};

	const eligibleGoal = (ctx: ExtensionContext): SessionModeState | undefined => {
		if (!isMainTui(ctx)) return undefined;
		let state: SessionModeState;
		try {
			state = ctx.sessionModes!.getState();
		} catch {
			return undefined;
		}
		if (state.goal.status !== "active") return undefined;
		if (state.plan.status !== "inactive" || state.vibe.status !== "inactive" || state.loop.status !== "inactive") {
			return undefined;
		}
		return state;
	};

	const schedule = (ctx: ExtensionContext) => {
		cancelTimer();
		if (stoppedForStall || !eligibleGoal(ctx)) return;
		const handle = ctx.setTimeout(() => {
			cancelScheduled = undefined;
			void checkAndNudge(ctx);
		}, CONTINUATION_SETTLE_MS);
		cancelScheduled = () => {
			ctx.clearTimer(handle);
			cancelScheduled = undefined;
		};
	};

	const checkAndNudge = async (ctx: ExtensionContext) => {
		if (!isMainTui(ctx) || ctx.agent?.kind === "sub") return;
		if (stoppedForStall || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		const state = eligibleGoal(ctx);
		if (!state) return;
		nudgePending = true;
		try {
			await pi.sendUserMessage(buildGoalWatchdogNudge(state.goal.objective), { attribution: "agent" });
		} catch (error) {
			nudgePending = false;
			stoppedForStall = true;
			ctx.ui.notify(`${WATCHDOG_TAG} Failed to send goal nudge: ${String(error)}`, "error");
		}
	};

	const syncSession = (ctx: ExtensionContext) => {
		const current = ctx.sessionManager.getSessionId();
		if (current === sessionId) return;
		resetSession();
		sessionId = current;
	};

	pi.on("session_start", (_event, ctx) => {
		resetSession();
		if (!isMainTui(ctx)) return;
		syncSession(ctx);
		schedule(ctx);
	});

	pi.on("session_shutdown", () => {
		resetSession();
	});

	pi.on("agent_start", (_event, ctx) => {
		if (!isMainTui(ctx)) return;
		syncSession(ctx);
		cancelTimer();
		if (nudgePending) {
			nudgePending = false;
			awaitingNudgeTurn = true;
			turnSawToolCall = false;
		}
	});

	pi.on("tool_call", (_event, ctx) => {
		if (!isMainTui(ctx)) return;
		if (ctx.agent?.kind === "sub") return;
		if (awaitingNudgeTurn) turnSawToolCall = true;
		if (!stoppedForStall) noProgressNudges = 0;
	});

	pi.on("input", (event, ctx) => {
		if (!isMainTui(ctx) || event.source === "extension") return;
		syncSession(ctx);
		nudgePending = false;
		awaitingNudgeTurn = false;
		turnSawToolCall = false;
		resetStall();
		cancelTimer();
	});

	pi.on("goal_updated", (event, ctx) => {
		if (!isMainTui(ctx)) return;
		syncSession(ctx);
		const status = event.state?.goal?.status ?? event.goal?.status;
		const nextGoalId = event.goal?.id;
		if (nextGoalId === goalId && status === goalStatus) return;
		const firstObservation = goalId === undefined && goalStatus === undefined;
		goalId = nextGoalId;
		goalStatus = status;
		if (status !== "active") {
			cancelTimer();
			nudgePending = false;
			awaitingNudgeTurn = false;
			turnSawToolCall = false;
			resetStall();
			return;
		}
		if (!firstObservation) {
			nudgePending = false;
			awaitingNudgeTurn = false;
			turnSawToolCall = false;
			resetStall();
			schedule(ctx);
		} else if (!nudgePending && !awaitingNudgeTurn) {
			schedule(ctx);
		}
	});

	pi.on("mode_changed", (_event, ctx) => {
		if (!isMainTui(ctx)) return;
		syncSession(ctx);
		schedule(ctx);
	});

	pi.on("agent_end", (event, ctx) => {
		if (!isMainTui(ctx)) return;
		syncSession(ctx);
		cancelTimer();
		if (awaitingNudgeTurn) {
			awaitingNudgeTurn = false;
			if (turnSawToolCall) {
				noProgressNudges = 0;
			} else {
				noProgressNudges++;
			}
			turnSawToolCall = false;
			if (noProgressNudges >= MAX_STALL_NUDGES) {
				stoppedForStall = true;
				ctx.ui.notify(
					`${WATCHDOG_TAG} Goal stalled after ${MAX_STALL_NUDGES} goal-assessment nudges with no tool activity. Inspect /goal show.`,
					"warning",
				);
				return;
			}
		}
		if (event.willContinue || event.awaitingAsyncWork) return;
		schedule(ctx);
	});
}
