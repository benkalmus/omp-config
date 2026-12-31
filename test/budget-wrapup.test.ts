import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import budgetWrapup, {
	LATE_COMMIT_FREEZE_PCT,
	MAX_NO_TOOL_STOP_STREAK,
	MAX_PREMATURE_STOP_CONTINUATIONS,
	STOP_CONTINUE_MAX_PCT,
	TIME_CHECKPOINTS,
	checkMilestones,
	extractBillableTokens,
	parseTokenBudget,
	parseWallBudgetSec,
} from "../omp/.omp/agent/hooks/post/budget-wrapup.ts";

test("parses-token-budget-strings-and-excludes-cache-read-tokens", () => {
	assert.equal(parseTokenBudget("200k"), 200_000);
	assert.equal(parseTokenBudget("1.5m"), 1_500_000);
	assert.equal(parseTokenBudget("150000"), 150_000);
	assert.equal(parseTokenBudget("bad"), null);
	assert.equal(extractBillableTokens({ input: 1000, output: 500, cacheWrite: 200, cacheRead: 50_000 }), 1700);
});

test("fires-25-50-75-and-90-percent-checkpoints-once-each-with-token-and-wall-time-metrics", () => {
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

test("wires-wrapup-command-message-end-accounting-and-tool-result-context-injection", async () => {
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
	assert.equal(onToolResult({}, ctx), undefined);

	await cmd("off", ctx);
	onMsgEnd({ message: { role: "assistant", usage: { input: 90_000, output: 10_000 } } }, ctx);
	assert.equal(onToolResult({}, ctx), undefined);
});

test("parse-wall-budget-sec-prefers-env-over-argv-flags-and-defaults-to-zero", () => {
	assert.equal(parseWallBudgetSec(["node", "omp"], {}), 0);
	assert.equal(parseWallBudgetSec(["node", "omp", "--max-time", "600"], {}), 600);
	assert.equal(parseWallBudgetSec(["node", "omp", "--max-time=450"], {}), 450);
	assert.equal(parseWallBudgetSec(["node", "omp", "--max-time", "600"], { OMP_WRAPUP_MAX_TIME_SEC: "300" }), 300);
	assert.equal(parseWallBudgetSec(["node", "omp", "--max-time=-10"], { OMP_WRAPUP_MAX_TIME_SEC: "0" }), 0);
	assert.equal(parseWallBudgetSec(["node", "omp", "--max-time", "bad"], { OMP_WRAPUP_MAX_TIME_SEC: "NaN" }), 0);
});

test("fires-78-percent-wall-time-checkpoint-once-and-joins-simultaneous-token-checkpoint", () => {
	assert.deepEqual(TIME_CHECKPOINTS, [78]);
	const state = {
		sessionId: "s-time",
		budgetTokens: 100_000,
		budgetTimeSec: 100,
		usedTokens: 0,
		startedAtMs: 1_000,
		fired: new Set<number>(),
		pendingNotice: null,
	};

	assert.equal(checkMilestones(state, 41_000), null);
	assert.equal(checkMilestones(state, 78_000), null);

	state.usedTokens = 50_000;
	const both = checkMilestones(state, 79_000);
	assert.ok(both);
	const lines = both.split("\n");
	assert.equal(lines.length, 2);
	assert.match(lines[0], /50% token checkpoint/);
	assert.match(lines[1], /78% time checkpoint \(78s\/100s elapsed\)/);
	assert.match(
		lines[1],
		/Final wrap-up window: finish verification on your current slice and commit your verified changes cleanly before the deadline\./,
	);
	assert.equal(checkMilestones(state, 95_000), null);
});

test("surfaces-78-percent-wall-time-checkpoint-on-tool-result-and-clears-on-off", async () => {
	const prevEnv = process.env.OMP_WRAPUP_MAX_TIME_SEC;
	const realNow = Date.now;
	let fakeNow = 10_000;
	Date.now = () => fakeNow;
	process.env.OMP_WRAPUP_MAX_TIME_SEC = "100";
	try {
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
		const cmd = commands.get("wrapup")!;
		const onSessionStart = handlers.get("session_start")!;
		const onMsgEnd = handlers.get("message_end")!;
		const onToolResult = handlers.get("tool_result")!;
		const ctx = {
			agent: { kind: "main" },
			sessionManager: { getSessionId: () => "sess-time" },
			hasUI: true,
			ui: { notify: (msg: string) => notifications.push(msg) },
		};

		onSessionStart({}, ctx);
		await cmd("100k", ctx);
		fakeNow = 56_000;
		onMsgEnd({ message: { role: "assistant", usage: { input: 25_000, output: 0 } } }, ctx);
		onMsgEnd({ message: { role: "assistant", usage: { input: 25_000, output: 0 } } }, ctx);
		fakeNow = 88_000;
		const combined = onToolResult({}, ctx) as { additionalContext?: string } | undefined;
		const text = combined?.additionalContext ?? "";
		assert.match(text, /25% token checkpoint/);
		assert.match(text, /50% token checkpoint/);
		assert.match(text, /78% time checkpoint/);
		assert.equal(onToolResult({}, ctx), undefined);

		await cmd("status", ctx);
		assert.match(notifications.at(-1) ?? "", /time 78s\/100s/);

		await cmd("off", ctx);
		fakeNow = 110_000;
		assert.equal(onToolResult({}, ctx), undefined);
	} finally {
		Date.now = realNow;
		if (prevEnv === undefined) delete process.env.OMP_WRAPUP_MAX_TIME_SEC;
		else process.env.OMP_WRAPUP_MAX_TIME_SEC = prevEnv;
	}
});

test("late-commit-freeze-at-82-percent-blocks-non-todo-tools-on-clean-committed-head", async () => {
	assert.equal(LATE_COMMIT_FREEZE_PCT, 82);
	const prevEnv = process.env.OMP_WRAPUP_MAX_TIME_SEC;
	const realNow = Date.now;
	let fakeNow = 10_000;
	let currentHead = "sha-base";
	let currentStatus = "";
	Date.now = () => fakeNow;
	process.env.OMP_WRAPUP_MAX_TIME_SEC = "100";
	try {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
		const pi = {
			registerCommand() {},
			on(event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) {
				handlers.set(event, handler);
			},
			async exec(cmd: string, args: string[]) {
				assert.equal(cmd, "git");
				if (args[0] === "rev-parse") return { code: 0, stdout: `${currentHead}\n`, stderr: "" };
				if (args[0] === "status") return { code: 0, stdout: currentStatus, stderr: "" };
				return { code: 1, stdout: "", stderr: "unexpected" };
			},
		} as unknown as ExtensionAPI;

		budgetWrapup(pi);
		const onSessionStart = handlers.get("session_start")!;
		const onToolCall = handlers.get("tool_call")!;
		const ctx = {
			agent: { kind: "main" },
			cwd: "/tmp/fake-repo",
			sessionManager: { getSessionId: () => "sess-freeze" },
		};

		await onSessionStart({}, ctx);

		currentHead = "sha-commit-1";
		currentStatus = "";
		fakeNow = 91_000;
		assert.equal(await onToolCall({ toolName: "edit" }, ctx), undefined);

		fakeNow = 92_000;
		const editBlocked = (await onToolCall({ toolName: "edit" }, ctx)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(editBlocked?.block, true);
		assert.match(editBlocked?.reason ?? "", /82% of wall-time budget elapsed \(82s\/100s\) and HEAD already has a clean commit/);
		assert.equal(await onToolCall({ toolName: "todo" }, ctx), undefined);
		assert.equal(await onToolCall({ toolName: "edit" }, { ...ctx, agent: { kind: "sub" } }), undefined);

		currentHead = "sha-base";
		currentStatus = "";
		assert.equal(await onToolCall({ toolName: "edit" }, ctx), undefined);

		currentHead = "sha-commit-1";
		currentStatus = " M foo.go\n";
		assert.equal(await onToolCall({ toolName: "edit" }, ctx), undefined);
	} finally {
		Date.now = realNow;
		if (prevEnv === undefined) delete process.env.OMP_WRAPUP_MAX_TIME_SEC;
		else process.env.OMP_WRAPUP_MAX_TIME_SEC = prevEnv;
	}
});

test("session-stop-prevents-premature-stops-caps-no-tool-streak-and-resets-on-tool-call", async () => {
	assert.equal(MAX_PREMATURE_STOP_CONTINUATIONS, 6);
	assert.equal(MAX_NO_TOOL_STOP_STREAK, 2);
	assert.equal(STOP_CONTINUE_MAX_PCT, 88);
	const prevEnv = process.env.OMP_WRAPUP_MAX_TIME_SEC;
	const realNow = Date.now;
	let fakeNow = 10_000;
	let currentHead = "sha-base";
	let currentStatus = "";
	Date.now = () => fakeNow;
	process.env.OMP_WRAPUP_MAX_TIME_SEC = "100";
	try {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
		const pi = {
			registerCommand() {},
			on(event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) {
				handlers.set(event, handler);
			},
			async exec(cmd: string, args: string[]) {
				assert.equal(cmd, "git");
				if (args[0] === "rev-parse") return { code: 0, stdout: `${currentHead}\n`, stderr: "" };
				if (args[0] === "status") return { code: 0, stdout: currentStatus, stderr: "" };
				return { code: 1, stdout: "", stderr: "unexpected" };
			},
		} as unknown as ExtensionAPI;

		budgetWrapup(pi);
		const onSessionStart = handlers.get("session_start")!;
		const onToolCall = handlers.get("tool_call")!;
		const onSessionStop = handlers.get("session_stop")!;
		const headlessCtx = {
			agent: { kind: "main" },
			cwd: "/tmp/fake-repo",
			hasUI: false,
			sessionManager: { getSessionId: () => "sess-stop-1" },
		};

		await onSessionStart({}, headlessCtx);

		fakeNow = 50_000;
		assert.equal(await onSessionStop({}, { ...headlessCtx, hasUI: true }), undefined);
		assert.equal(await onSessionStop({}, { ...headlessCtx, agent: { kind: "sub" } }), undefined);

		fakeNow = 98_000;
		assert.equal(await onSessionStop({}, headlessCtx), undefined);

		fakeNow = 50_000;
		const stop1 = (await onSessionStop({}, headlessCtx)) as { continue?: boolean; additionalContext?: string } | undefined;
		assert.equal(stop1?.continue, true);
		assert.match(stop1?.additionalContext ?? "", /1\/6, 60s of 100s remaining.*1-shot Advisory review/);
		const stop2 = (await onSessionStop({}, headlessCtx)) as { continue?: boolean; additionalContext?: string } | undefined;
		assert.equal(stop2?.continue, true);
		assert.equal(await onSessionStop({}, headlessCtx), undefined);

		for (let i = 3; i <= 6; i += 1) {
			await onToolCall({ toolName: "bash" }, headlessCtx);
			const res = (await onSessionStop({}, headlessCtx)) as { continue?: boolean; additionalContext?: string } | undefined;
			assert.equal(res?.continue, true);
			assert.match(res?.additionalContext ?? "", new RegExp(`Premature stop prevented \\(${i}/6`));
		}
		await onToolCall({ toolName: "bash" }, headlessCtx);
		assert.equal(await onSessionStop({}, headlessCtx), undefined);

		fakeNow = 10_000;
		currentHead = "sha-base";
		await onSessionStart({}, { ...headlessCtx, sessionManager: { getSessionId: () => "sess-stop-2" } });
		currentHead = "sha-commit-1";
		currentStatus = " M foo.go\n";
		fakeNow = 60_000;
		const dirtyRes = (await onSessionStop({}, headlessCtx)) as { continue?: boolean; additionalContext?: string } | undefined;
		assert.equal(dirtyRes?.continue, true);
		assert.match(dirtyRes?.additionalContext ?? "", /uncommitted changes remain in git status/);

		currentStatus = "";
		assert.equal(await onSessionStop({}, headlessCtx), undefined);
	} finally {
		Date.now = realNow;
		if (prevEnv === undefined) delete process.env.OMP_WRAPUP_MAX_TIME_SEC;
		else process.env.OMP_WRAPUP_MAX_TIME_SEC = prevEnv;
	}
});
