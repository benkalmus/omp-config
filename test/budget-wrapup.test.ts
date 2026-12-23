import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import budgetWrapup, {
	checkMilestones,
	extractBillableTokens,
	parseTokenBudget,
} from "../omp/.omp/agent/hooks/post/budget-wrapup.ts";

test("parses token budget strings and excludes cacheRead tokens", () => {
	assert.equal(parseTokenBudget("200k"), 200_000);
	assert.equal(parseTokenBudget("1.5m"), 1_500_000);
	assert.equal(parseTokenBudget("150000"), 150_000);
	assert.equal(parseTokenBudget("bad"), null);
	assert.equal(extractBillableTokens({ input: 1000, output: 500, cacheWrite: 200, cacheRead: 50_000 }), 1700);
});

test("fires 25%, 50%, 75%, and 90% checkpoints once each with token and wall-time metrics", () => {
	const state = {
		sessionId: "s1",
		budgetTokens: 100_000,
		usedTokens: 24_999,
		startedAtMs: 1_000,
		fired: new Set<number>(),
		pendingNotice: null,
	};

	assert.equal(checkMilestones(state, 11_000), null);

	state.usedTokens = 25_000;
	const m25 = checkMilestones(state, 11_000);
	assert.ok(m25 && m25.includes("25%") && m25.includes("10s elapsed"));
	assert.equal(checkMilestones(state, 12_000), null);

	state.usedTokens = 55_000;
	const m50 = checkMilestones(state, 21_000);
	assert.ok(m50 && m50.includes("50%") && m50.includes("20s elapsed"));

	state.usedTokens = 76_000;
	const m75 = checkMilestones(state, 31_000);
	assert.ok(m75 && m75.includes("75%") && m75.includes("30s elapsed"));

	state.usedTokens = 92_000;
	const m90 = checkMilestones(state, 41_000);
	assert.ok(m90 && m90.includes("90%") && m90.includes("40s elapsed"));
	assert.equal(checkMilestones(state, 42_000), null);
});

test("wires /wrapup command, message_end accounting, and tool_result context injection", async () => {
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const notifications: string[] = [];

	const pi = {
		registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			commands.set(name, def.handler);
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;

	budgetWrapup(pi);

	const ctx = {
		agent: { kind: "main" },
		sessionManager: { getSessionId: () => "sess-1" },
		hasUI: true,
		ui: { notify: (msg: string) => notifications.push(msg) },
	};

	const cmd = commands.get("wrapup");
	const onMsgEnd = handlers.get("message_end");
	const onToolResult = handlers.get("tool_result");
	assert.ok(cmd && onMsgEnd && onToolResult);

	await cmd("100k", ctx);
	onMsgEnd({ message: { role: "assistant", usage: { input: 20_000, output: 5_000, cacheWrite: 1_000, cacheRead: 99_000 } } }, ctx);

	const injected = onToolResult({}, ctx) as { additionalContext?: string } | undefined;
	assert.ok(injected?.additionalContext?.includes("25% token checkpoint"));
	// Consumed once
	assert.equal(onToolResult({}, ctx), undefined);

	// /wrapup off disables further checkpoints
	await cmd("off", ctx);
	onMsgEnd({ message: { role: "assistant", usage: { input: 90_000, output: 10_000 } } }, ctx);
	assert.equal(onToolResult({}, ctx), undefined);
});
