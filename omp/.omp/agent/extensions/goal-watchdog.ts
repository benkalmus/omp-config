import type { ExtensionAPI, ExtensionContext, SessionModeState } from "@oh-my-pi/pi-coding-agent";

// Interactive goal continuation fires its hidden prompt 800ms after agent_end.
// Wait just past that window so the watchdog fires as soon as the goal loop
// actually fails to resume, without racing a normal continuation.
const CONTINUATION_SETTLE_MS = 1_000;
const MAX_GOAL_NUDGES = 3;
const WATCHDOG_TAG = "[goal-watchdog]";
const USER_INTERRUPT_LABEL = "Interrupted by user";

interface EndMessageLike {
	role?: string;
	stopReason?: string;
	errorMessage?: string;
}

function endedWithUserInterrupt(messages: readonly unknown[] | undefined): boolean {
	if (!messages) return false;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i] as EndMessageLike | undefined;
		if (!message || message.role !== "assistant") continue;
		return message.stopReason === "aborted" && message.errorMessage === USER_INTERRUPT_LABEL;
	}
	return false;
}

export function buildGoalWatchdogNudge(
	objective: string | undefined,
	kind: "active" | "completed" = "active",
): string {
	const goal = objective?.trim() || "(objective unavailable)";
	if (kind === "completed") {
		return [
			`${WATCHDOG_TAG} The agent marked the goal complete. Audit your results before treating it as finished.`,
			`Objective: ${goal}`,
			"Compare your results against the objective's success criteria using the current repository state and command output.",
			"If any criterion is unmet or unverified, say so explicitly and continue the remaining work.",
			"Do not report completion without direct evidence for every criterion.",
		].join("\n");
	}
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
	let completedGoal: { id: string; objective?: string } | undefined;
	let armed = false;
	let goalNudges = 0;
	let limitReached = false;

	const cancelTimer = () => {
		cancelScheduled?.();
		cancelScheduled = undefined;
	};

	const resetSession = () => {
		cancelTimer();
		sessionId = "";
		goalId = undefined;
		goalStatus = undefined;
		completedGoal = undefined;
		armed = false;
		goalNudges = 0;
		limitReached = false;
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

	const stopAtLimit = (ctx: ExtensionContext) => {
		if (limitReached) return;
		limitReached = true;
		cancelTimer();
		ctx.ui.notify(
			`${WATCHDOG_TAG} Goal watchdog stopped after ${MAX_GOAL_NUDGES} goal-assessment nudges. Inspect /goal show.`,
			"warning",
		);
	};

	const schedule = (ctx: ExtensionContext) => {
		cancelTimer();
		if (!armed || limitReached) return;
		if (!completedGoal && !eligibleGoal(ctx)) return;
		const handle = ctx.setTimeout(() => {
			cancelScheduled = undefined;
			void checkAndNudge(ctx);
		}, CONTINUATION_SETTLE_MS);
		cancelScheduled = () => {
			ctx.clearTimer(handle);
			cancelScheduled = undefined;
		};
	};

	const takeNudgeTarget = (ctx: ExtensionContext): { kind: GoalNudgeKind; objective?: string } | undefined => {
		if (completedGoal) {
			const objective = completedGoal.objective;
			completedGoal = undefined;
			armed = false;
			return { kind: "completed", objective };
		}
		const state = eligibleGoal(ctx);
		return state ? { kind: "active", objective: state.goal.objective } : undefined;
	};

	const checkAndNudge = async (ctx: ExtensionContext) => {
		if (!isMainTui(ctx) || ctx.agent?.kind === "sub") return;
		if (!armed || limitReached || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		if (goalNudges >= MAX_GOAL_NUDGES) {
			stopAtLimit(ctx);
			return;
		}
		const target = takeNudgeTarget(ctx);
		if (!target) return;
		goalNudges++;
		try {
			await pi.sendUserMessage(buildGoalWatchdogNudge(target.objective, target.kind), { attribution: "agent" });
		} catch (error) {
			limitReached = true;
			ctx.ui.notify(`${WATCHDOG_TAG} Failed to send goal nudge: ${String(error)}`, "error");
		}
	};

	const armGoal = (ctx: ExtensionContext) => {
		cancelTimer();
		completedGoal = undefined;
		armed = true;
		goalNudges = 0;
		limitReached = false;
		schedule(ctx);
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
	});

	pi.on("session_shutdown", () => {
		resetSession();
	});

	pi.on("agent_start", (_event, ctx) => {
		if (!isMainTui(ctx)) return;
		syncSession(ctx);
		cancelTimer();
	});

	pi.on("input", (event, ctx) => {
		if (!isMainTui(ctx) || event.source === "extension") return;
		syncSession(ctx);
		completedGoal = undefined;
		cancelTimer();
	});

	pi.on("goal_updated", (event, ctx) => {
		if (!isMainTui(ctx)) return;
		syncSession(ctx);
		const status = event.state?.goal?.status ?? event.goal?.status;
		const nextGoalId = event.goal?.id;
		if (nextGoalId === goalId && status === goalStatus) return;
		const previousGoalId = goalId;
		const previousStatus = goalStatus;
		goalId = nextGoalId;
		goalStatus = status;
		if (status === "complete") {
			// Schedule one completion audit against the objective (within the remaining
			// nudge budget), then disarm once that audit fires.
			completedGoal =
				nextGoalId === undefined ? undefined : { id: nextGoalId, objective: event.goal?.objective };
			if (armed && nextGoalId !== undefined) schedule(ctx);
			return;
		}
		if (status !== "active") {
			cancelTimer();
			completedGoal = undefined;
			armed = false;
			limitReached = false;
			return;
		}
		completedGoal = undefined;
		const newGoal = previousGoalId !== nextGoalId;
		const manuallyResumed = previousStatus !== "active";
		if (newGoal || manuallyResumed) armGoal(ctx);
	});

	pi.on("mode_changed", (_event, ctx) => {
		if (!isMainTui(ctx)) return;
		syncSession(ctx);
		if (armed) schedule(ctx);
	});

	pi.on("agent_end", (event, ctx) => {
		if (!isMainTui(ctx)) return;
		syncSession(ctx);
		cancelTimer();
		if (endedWithUserInterrupt(event.messages)) {
			armed = false;
			return;
		}
		if (!armed) return;
		if (event.willContinue || event.awaitingAsyncWork) return;
		if (goalNudges >= MAX_GOAL_NUDGES) {
			stopAtLimit(ctx);
			return;
		}
		schedule(ctx);
	});
}
