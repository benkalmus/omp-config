import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import goalWatchdog, { buildGoalWatchdogNudge } from "../omp/.omp/agent/extensions/goal-watchdog.ts";

interface ModeState {
	plan: { status: "inactive" | "active"; planFilePath?: string };
	vibe: { status: "inactive" | "active" };
	precise: { status: "inactive" | "active" };
	goal: { status: "inactive" | "active" | "paused"; objective?: string; tokenBudget?: number };
	loop: { status: "inactive" | "active" | "paused" };
}

function makeHarness(initial: Partial<ModeState> = {}) {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const sent: { text: string; options?: { attribution?: string } }[] = [];
	const notifications: { message: string; level: string }[] = [];
	const timers = new Map<number, () => void>();
	const timerDelays: number[] = [];
	let nextTimer = 1;
	const flags = { idle: true, pending: false, failSend: false };
	const state: ModeState = {
		plan: { status: "inactive" },
		vibe: { status: "inactive" },
		precise: { status: "inactive" },
		goal: { status: "active", objective: "Finish feature X" },
		loop: { status: "inactive" },
		...initial,
	};

	const pi = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(event, handler);
		},
		sendUserMessage(text: string, options?: { attribution?: string }) {
			sent.push({ text, options });
			return flags.failSend ? Promise.reject(new Error("dropped")) : Promise.resolve();
		},
	} as unknown as ExtensionAPI;

	goalWatchdog(pi);

	const ctx = {
		agent: { kind: "main" },
		mode: "tui",
		sessionManager: { getSessionId: () => "sess-1" },
		sessionModes: { getState: () => structuredClone(state) },
		isIdle: () => flags.idle,
		hasPendingMessages: () => flags.pending,
		setTimeout(callback: () => void, ms = 0) {
			const id = nextTimer++;
			timerDelays.push(ms);
			timers.set(id, callback);
			return id;
		},
		clearTimer(id: number) {
			timers.delete(id);
		},
		ui: {
			notify(message: string, level = "info") {
				notifications.push({ message, level });
			},
		},
	};

	const emit = (event: string, payload: unknown = { type: event }) => {
		const handler = handlers.get(event);
		assert.ok(handler, `missing handler for ${event}`);
		return handler(payload, ctx);
	};

	const fireTimer = async () => {
		const due = [...timers.values()];
		timers.clear();
		for (const callback of due) callback();
		await Promise.resolve();
	};

	if (state.goal.status === "active") {
		const objective = state.goal.objective ?? "Finish feature X";
		emit("goal_updated", {
			type: "goal_updated",
			goal: { id: "g0", status: "active", objective },
			state: { enabled: true, mode: "active", goal: { status: "active", objective } },
		});
		timers.clear();
		timerDelays.length = 0;
	}

	return {
		ctx,
		state,
		flags,
		sent,
		notifications,
		timers,
		timerDelays,
		emit,
		fireTimer,
	};
}

test("nudges an active goal as soon as the stop-continuation window passes", async () => {
	const h = makeHarness();
	h.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(h.timers.size, 1);
	assert.deepEqual(h.timerDelays, [1000]);

	await h.fireTimer();

	assert.equal(h.sent.length, 1);
	assert.equal(h.sent[0].options?.attribution, "agent");
	assert.ok(h.sent[0].text.includes("Finish feature X"));
	assert.ok(h.sent[0].text.includes('goal({op:"complete"})'));
	assert.equal(buildGoalWatchdogNudge("  ").includes("(objective unavailable)"), true);
});

test("caps total goal nudges at three and notifies the user", async () => {
	const h = makeHarness();

	for (let attempt = 0; attempt < 3; attempt++) {
		h.emit("agent_end", { type: "agent_end", messages: [] });
		await h.fireTimer();
		assert.equal(h.sent.length, attempt + 1);
		h.emit("agent_start");
		h.emit("agent_end", { type: "agent_end", messages: [] });
	}

	assert.equal(h.sent.length, 3);
	assert.equal(h.notifications.length, 1);
	assert.match(h.notifications[0].message, /stopped after 3 goal-assessment nudges/);
	assert.equal(h.notifications[0].level, "warning");
	assert.equal(h.timers.size, 0);
});

test("ignores accounting-only goal updates during a nudged turn", async () => {
	const h = makeHarness();
	h.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g0", status: "active", objective: "Finish feature X" },
		state: { enabled: true, mode: "active", goal: { status: "active", objective: "Finish feature X" } },
	});
	h.emit("agent_end", { type: "agent_end", messages: [] });
	await h.fireTimer();
	h.emit("agent_start");
	h.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g0", status: "active", objective: "Finish feature X" },
		state: { enabled: true, mode: "active", goal: { status: "active", objective: "Finish feature X" } },
	});
	h.emit("agent_end", { type: "agent_end", messages: [] });

	assert.equal(h.sent.length, 1);
	assert.equal(h.timers.size, 1);
});

test("user input neither resets the nudge budget nor arms the watchdog", async () => {
	const h = makeHarness();

	h.emit("agent_end", { type: "agent_end", messages: [] });
	await h.fireTimer();
	assert.equal(h.sent.length, 1);
	h.emit("agent_start");
	h.emit("input", { type: "input", source: "user" });
	h.emit("agent_end", { type: "agent_end", messages: [] });
	await h.fireTimer();
	assert.equal(h.sent.length, 2);
	h.emit("agent_start");
	h.emit("agent_end", { type: "agent_end", messages: [] });
	await h.fireTimer();
	assert.equal(h.sent.length, 3);
	h.emit("agent_start");
	h.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(h.notifications.length, 1);
	assert.equal(h.timers.size, 0);

	const paused = makeHarness({ goal: { status: "paused", objective: "Paused" } });
	paused.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(paused.timers.size, 0);
	paused.emit("input", { type: "input", source: "user" });
	paused.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(paused.timers.size, 0);
});

test("ignores paused goals, conflicts, non-TUI sessions, and restored completed goals", () => {
	const paused = makeHarness({ goal: { status: "paused", objective: "Paused" } });
	paused.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(paused.timers.size, 0);

	const looped = makeHarness({ loop: { status: "active" } });
	looped.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(looped.timers.size, 0);

	const h = makeHarness();
	h.ctx.mode = "print";
	h.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(h.timers.size, 0);

	const stale = makeHarness({ goal: { status: "inactive" } });
	stale.emit("goal_updated", { type: "goal_updated", goal: { id: "g1", status: "complete" } });
	stale.emit("mode_changed");
	assert.equal(stale.timers.size, 0);
});

test("a completed goal is audited until the nudge cap, and a new goal resets the budget", async () => {
	const h = makeHarness();

	h.emit("agent_end", { type: "agent_end", messages: [] });
	await h.fireTimer();
	assert.equal(h.sent.length, 1);

	h.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g0", status: "complete", objective: "Finish feature X" },
	});
	assert.equal(h.timers.size, 1);
	await h.fireTimer();
	assert.equal(h.sent.length, 2);
	assert.match(h.sent[1].text, /marked the goal complete/);
	assert.match(h.sent[1].text, /Finish feature X/);

	h.emit("agent_start");
	h.emit("agent_end", { type: "agent_end", messages: [] });
	await h.fireTimer();
	assert.equal(h.sent.length, 3);
	h.emit("agent_start");
	h.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(h.notifications.length, 1);
	assert.equal(h.timers.size, 0);

	h.state.goal.objective = "New goal";
	h.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g1", status: "active", objective: "New goal" },
		state: { enabled: true, mode: "active", goal: { status: "active", objective: "New goal" } },
	});
	assert.equal(h.timers.size, 1);
	await h.fireTimer();
	assert.equal(h.sent.length, 4);
	assert.match(h.sent[3].text, /New goal/);
});

test("user follow-up stops completion-audit nudges", async () => {
	const h = makeHarness();
	h.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g0", status: "complete", objective: "Finish feature X" },
	});
	assert.equal(h.timers.size, 1);
	await h.fireTimer();
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0].text, /marked the goal complete/);

	h.state.goal.status = "inactive";
	h.emit("input", { type: "input", source: "interactive" });
	h.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(h.timers.size, 0);
	await h.fireTimer();
	assert.equal(h.sent.length, 1);
});

test("does not nudge while busy or when messages are pending", async () => {
	const h = makeHarness();
	h.flags.idle = false;
	h.emit("agent_end", { type: "agent_end", messages: [] });
	await h.fireTimer();
	assert.equal(h.sent.length, 0);

	h.flags.idle = true;
	h.flags.pending = true;
	h.emit("agent_end", { type: "agent_end", messages: [] });
	await h.fireTimer();
	assert.equal(h.sent.length, 0);
});

test("does not nudge after a user interrupt", async () => {
	const h = makeHarness();
	const aborted = {
		type: "agent_end",
		messages: [
			{
				role: "assistant",
				content: [],
				stopReason: "aborted",
				errorMessage: "Interrupted by user",
			},
		],
	};
	h.emit("agent_end", aborted);
	assert.equal(h.timers.size, 0);
	assert.equal(h.sent.length, 0);

	h.state.goal.status = "paused";
	h.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g0", status: "paused" },
		state: { enabled: false, mode: "paused", goal: { status: "paused", objective: "Finish feature X" } },
	});
	assert.equal(h.timers.size, 0);

	h.state.goal.status = "active";
	h.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g0", status: "active", objective: "Finish feature X" },
		state: { enabled: true, mode: "active", goal: { status: "active", objective: "Finish feature X" } },
	});
	assert.equal(h.timers.size, 1);

	const fresh = makeHarness();
	fresh.emit("agent_end", aborted);
	fresh.emit("input", { type: "input", source: "user" });
	fresh.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(fresh.timers.size, 0);
	fresh.emit("goal_updated", { type: "goal_updated", goal: { id: "g0", status: "paused" } });
	fresh.state.goal.status = "active";
	fresh.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g0", status: "active", objective: "Finish feature X" },
		state: { enabled: true, mode: "active", goal: { status: "active", objective: "Finish feature X" } },
	});
	assert.equal(fresh.timers.size, 1);

	const nextSession = makeHarness();
	nextSession.emit("agent_end", aborted);
	nextSession.emit("session_shutdown");
	nextSession.emit("session_start");
	assert.equal(nextSession.timers.size, 0);
	nextSession.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g0", status: "active", objective: "Finish feature X" },
		state: { enabled: true, mode: "active", goal: { status: "active", objective: "Finish feature X" } },
	});
	assert.equal(nextSession.timers.size, 1);

	const completed = makeHarness();
	completed.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g0", status: "complete", objective: "Finish feature X" },
	});
	assert.equal(completed.timers.size, 1);
	completed.emit("agent_end", aborted);
	assert.equal(completed.timers.size, 0);
	await completed.fireTimer();
	assert.equal(completed.sent.length, 0);
	completed.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(completed.timers.size, 0);
});

test("cancels a pending nudge when the goal pauses", async () => {
	const h = makeHarness();
	h.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(h.timers.size, 1);

	h.state.goal.status = "paused";
	h.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g0", status: "paused" },
		state: { enabled: false, mode: "paused", goal: { status: "paused", objective: "Finish feature X" } },
	});
	assert.equal(h.timers.size, 0);
	await h.fireTimer();
	assert.equal(h.sent.length, 0);
});

test("cancels a pending nudge when the user interrupts the turn", async () => {
	const h = makeHarness();
	h.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(h.timers.size, 1);

	h.emit("agent_end", {
		type: "agent_end",
		messages: [
			{
				role: "assistant",
				content: [],
				stopReason: "aborted",
				errorMessage: "Interrupted by user",
			},
		],
	});
	assert.equal(h.timers.size, 0);
	await h.fireTimer();
	assert.equal(h.sent.length, 0);
});

test("manual goal resume rearms and resets the nudge budget", async () => {
	const h = makeHarness();
	for (let attempt = 0; attempt < 3; attempt++) {
		h.emit("agent_end", { type: "agent_end", messages: [] });
		await h.fireTimer();
		h.emit("agent_start");
	}
	h.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(h.sent.length, 3);
	assert.equal(h.notifications.length, 1);
	assert.equal(h.timers.size, 0);

	h.state.goal.status = "paused";
	h.emit("goal_updated", { type: "goal_updated", goal: { id: "g0", status: "paused" } });
	h.state.goal.status = "active";
	h.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g0", status: "active", objective: "Finish feature X" },
		state: { enabled: true, mode: "active", goal: { status: "active", objective: "Finish feature X" } },
	});
	assert.equal(h.timers.size, 1);
	await h.fireTimer();
	assert.equal(h.sent.length, 4);
});

test("a new goal id arms a fresh nudge budget", async () => {
	const h = makeHarness();
	for (let attempt = 0; attempt < 3; attempt++) {
		h.emit("agent_end", { type: "agent_end", messages: [] });
		await h.fireTimer();
		h.emit("agent_start");
	}
	h.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(h.sent.length, 3);
	assert.equal(h.notifications.length, 1);

	h.state.goal.objective = "New goal";
	h.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g1", status: "active", objective: "New goal" },
		state: { enabled: true, mode: "active", goal: { status: "active", objective: "New goal" } },
	});
	assert.equal(h.timers.size, 1);
	await h.fireTimer();
	assert.equal(h.sent.length, 4);
	assert.ok(h.sent[3].text.includes("New goal"));
});

test("a dropped nudge stops the watchdog until rearmed", async () => {
	const h = makeHarness();
	h.flags.failSend = true;
	h.emit("agent_end", { type: "agent_end", messages: [] });
	await h.fireTimer();

	assert.equal(h.sent.length, 1);
	assert.equal(h.notifications.length, 1);
	assert.match(h.notifications[0].message, /Failed to send goal nudge/);

	h.emit("agent_start");
	h.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(h.notifications.length, 1);
	assert.equal(h.timers.size, 0);
});
