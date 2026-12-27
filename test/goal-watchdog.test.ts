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

test("caps consecutive no-progress nudges and notifies the user", async () => {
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
	assert.match(h.notifications[0].message, /Goal stalled after 3/);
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

test("tool activity resets the stall count", async () => {
	const h = makeHarness();

	h.emit("agent_end", { type: "agent_end", messages: [] });
	await h.fireTimer();
	h.emit("agent_start");
	h.emit("tool_call", { type: "tool_call", toolName: "read", input: {} });
	h.emit("agent_end", { type: "agent_end", messages: [] });

	for (let attempt = 0; attempt < 2; attempt++) {
		await h.fireTimer();
		h.emit("agent_start");
		h.emit("agent_end", { type: "agent_end", messages: [] });
	}

	assert.equal(h.sent.length, 3);
	assert.equal(h.notifications.length, 0);
	assert.equal(h.timers.size, 1);
});

test("ignores paused goals, conflicts, non-TUI sessions, and completed goals", () => {
	const paused = makeHarness({ goal: { status: "paused", objective: "Paused" } });
	paused.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(paused.timers.size, 0);

	const looped = makeHarness({ loop: { status: "active" } });
	looped.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(looped.timers.size, 0);

	const h = makeHarness();
	h.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(h.timers.size, 1);
	h.emit("goal_updated", {
		type: "goal_updated",
		goal: { id: "g1", status: "complete" },
	});
	assert.equal(h.timers.size, 0);

	h.state.goal.status = "active";
	h.ctx.mode = "print";
	h.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(h.timers.size, 0);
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

test("a dropped nudge does not poison the next turn's stall count", async () => {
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
