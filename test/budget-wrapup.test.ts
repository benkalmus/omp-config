import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import budgetWrapup, {
	LATE_COMMIT_FREEZE_PCT,
	MAX_PREMATURE_STOP_CONTINUATIONS,
	STOP_CONTINUE_MAX_PCT,
	checkMilestones,
	extractBillableTokens,
	parseTokenBudget,
	parseWallBudgetSec,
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

test("parseWallBudgetSec prefers env over argv flags and defaults to 0 when absent", () => {
	assert.equal(parseWallBudgetSec(["node", "omp"], {}), 0);
	assert.equal(parseWallBudgetSec(["node", "omp", "--max-time", "600"], {}), 600);
	assert.equal(parseWallBudgetSec(["node", "omp", "--max-time=450"], {}), 450);
	assert.equal(parseWallBudgetSec(["node", "omp", "--max-time", "600"], { OMP_WRAPUP_MAX_TIME_SEC: "300" }), 300);
	assert.equal(parseWallBudgetSec(["node", "omp", "--max-time=-10"], { OMP_WRAPUP_MAX_TIME_SEC: "0" }), 0);
	assert.equal(parseWallBudgetSec(["node", "omp", "--max-time", "bad"], { OMP_WRAPUP_MAX_TIME_SEC: "NaN" }), 0);
});

test("fires 40%, 62%, and 76% wall-time checkpoints once each and joins simultaneous token checkpoints", () => {
	const state = {
		sessionId: "s-time",
		budgetTokens: 100_000,
		budgetTimeSec: 100,
		usedTokens: 0,
		startedAtMs: 1_000,
		fired: new Set<number>(),
		pendingNotice: null,
	};

	assert.equal(checkMilestones(state, 40_000), null);

	const t40 = checkMilestones(state, 41_000);
	assert.ok(t40);
	assert.match(t40, /40% time checkpoint \(40s\/100s elapsed\)/);
	assert.equal(checkMilestones(state, 42_000), null);

	state.usedTokens = 50_000;
	const both = checkMilestones(state, 63_000);
	assert.ok(both);
	const lines = both.split("\n");
	assert.equal(lines.length, 2);
	assert.match(lines[0], /50% token checkpoint/);
	assert.match(lines[1], /62% time checkpoint \(62s\/100s elapsed\)/);
	assert.match(lines[1], /fast scoped tests on touched packages only/);
	assert.match(lines[1], /evaluates diff vs HEAD and allows reduced legacy functions/);

	const t76 = checkMilestones(state, 77_000);
	assert.ok(t76);
	assert.match(t76, /76% time checkpoint \(76s\/100s elapsed\)/);
	assert.match(t76, /run fast scoped package tests only and run git commit \/ commit\.draft\(\) immediately/);
	assert.match(t76, /NEVER exit with uncommitted passing changes/);
	assert.equal(checkMilestones(state, 95_000), null);
});

test("surfaces wall-time checkpoint on tool_result, merges pending and live notices, and clears on /wrapup off", async () => {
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

		// Two message_end notices accumulate without dropping, and a live tool_result milestone appends too.
		onSessionStart({}, ctx);
		await cmd("100k", ctx);
		fakeNow = 56_000;
		onMsgEnd({ message: { role: "assistant", usage: { input: 25_000, output: 0 } } }, ctx);
		onMsgEnd({ message: { role: "assistant", usage: { input: 25_000, output: 0 } } }, ctx);
		fakeNow = 79_000;
		const combined = onToolResult({}, ctx) as { additionalContext?: string } | undefined;
		const text = combined?.additionalContext ?? "";
		assert.match(text, /25% token checkpoint/);
		assert.match(text, /40% time checkpoint/);
		assert.match(text, /50% token checkpoint/);
		assert.match(text, /62% time checkpoint/);
		assert.equal(onToolResult({}, ctx), undefined);

		await cmd("status", ctx);
		assert.match(notifications.at(-1) ?? "", /time 69s\/100s/);

		await cmd("off", ctx);
		fakeNow = 110_000;
		assert.equal(onToolResult({}, ctx), undefined);
	} finally {
		Date.now = realNow;
		if (prevEnv === undefined) delete process.env.OMP_WRAPUP_MAX_TIME_SEC;
		else process.env.OMP_WRAPUP_MAX_TIME_SEC = prevEnv;
	}
});

test("late-commit freeze at >= 82% blocks all non-todo tools on clean committed HEAD and allows uncommitted or dirty trees", async () => {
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

		// Below 82%: always allowed even with a clean commit.
		currentHead = "sha-commit-1";
		currentStatus = "";
		fakeNow = 91_000;
		assert.equal(await onToolCall({ toolName: "edit" }, ctx), undefined);
		assert.equal(await onToolCall({ toolName: "read" }, ctx), undefined);
		assert.equal(await onToolCall({ toolName: "bash" }, ctx), undefined);

		// At >= 82% with clean committed HEAD: blocks edit, write, read, bash, etc.; allows todo and subagents.
		fakeNow = 92_000;
		const editBlocked = (await onToolCall({ toolName: "edit" }, ctx)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(editBlocked?.block, true);
		assert.match(editBlocked?.reason ?? "", /82% of wall-time budget elapsed \(82s\/100s\) and HEAD already has a clean commit/);
		assert.match(editBlocked?.reason ?? "", /Stop all further tool calls and finish your turn immediately/);

		const writeBlocked = (await onToolCall({ toolName: "write" }, ctx)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(writeBlocked?.block, true);
		const readBlocked = (await onToolCall({ toolName: "read" }, ctx)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(readBlocked?.block, true);
		const bashBlocked = (await onToolCall({ toolName: "bash" }, ctx)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(bashBlocked?.block, true);
		assert.equal(await onToolCall({ toolName: "todo" }, ctx), undefined);
		assert.equal(await onToolCall({ toolName: "edit" }, { ...ctx, agent: { kind: "sub" } }), undefined);

		// At >= 82% when HEAD === baseHeadSha (0 commits yet): all tools allowed.
		currentHead = "sha-base";
		currentStatus = "";
		assert.equal(await onToolCall({ toolName: "read" }, ctx), undefined);
		assert.equal(await onToolCall({ toolName: "bash" }, ctx), undefined);
		assert.equal(await onToolCall({ toolName: "edit" }, ctx), undefined);
		assert.equal(await onToolCall({ toolName: "write" }, ctx), undefined);

		// At >= 82% when HEAD !== baseHeadSha but worktree is dirty: all tools allowed.
		currentHead = "sha-commit-1";
		currentStatus = " M foo.go\n";
		assert.equal(await onToolCall({ toolName: "read" }, ctx), undefined);
		assert.equal(await onToolCall({ toolName: "bash" }, ctx), undefined);
		assert.equal(await onToolCall({ toolName: "edit" }, ctx), undefined);
		assert.equal(await onToolCall({ toolName: "write" }, ctx), undefined);
	} finally {
		Date.now = realNow;
		if (prevEnv === undefined) delete process.env.OMP_WRAPUP_MAX_TIME_SEC;
		else process.env.OMP_WRAPUP_MAX_TIME_SEC = prevEnv;
	}
});

test("session_stop prevents premature 0-commit and dirty-tree stops up to cap and allows clean/interactive/late stops", async () => {
	assert.equal(MAX_PREMATURE_STOP_CONTINUATIONS, 6);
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
		const onSessionStop = handlers.get("session_stop")!;
		assert.ok(onSessionStop);
		const headlessCtx = {
			agent: { kind: "main" },
			cwd: "/tmp/fake-repo",
			hasUI: false,
			sessionManager: { getSessionId: () => "sess-stop-1" },
		};

		await onSessionStart({}, headlessCtx);

		// Interactive sessions and subagents are never blocked.
		fakeNow = 50_000;
		assert.equal(await onSessionStop({}, { ...headlessCtx, hasUI: true }), undefined);
		assert.equal(await onSessionStop({}, { ...headlessCtx, agent: { kind: "sub" } }), undefined);

		// At >= 88% wall-time, allow exit even with 0 commits.
		fakeNow = 98_000;
		assert.equal(await onSessionStop({}, headlessCtx), undefined);

		// Below 88% with 0 commits: returns continue:true up to 6 times, then undefined on 7th.
		fakeNow = 50_000;
		for (let i = 1; i <= 6; i += 1) {
			const res = (await onSessionStop({}, headlessCtx)) as { continue?: boolean; additionalContext?: string } | undefined;
			assert.equal(res?.continue, true);
			assert.match(res?.additionalContext ?? "", new RegExp(`Premature stop prevented \\(${i}/6, 60s of 100s remaining\\): 0 commits exist on HEAD yet`));
			assert.match(res?.additionalContext ?? "", /headless autonomous session — no human user is present/);
			assert.match(res?.additionalContext ?? "", /NEVER re-run git commit unchanged/);
		}
		assert.equal(await onSessionStop({}, headlessCtx), undefined);

		// Fresh session resets stopContinuations counter.
		fakeNow = 10_000;
		currentHead = "sha-base";
		await onSessionStart({}, { ...headlessCtx, sessionManager: { getSessionId: () => "sess-stop-2" } });

		// Committed + dirty worktree below 82%: prevents premature stop.
		currentHead = "sha-commit-1";
		currentStatus = " M foo.go\n";
		fakeNow = 60_000;
		const dirtyRes = (await onSessionStop({}, headlessCtx)) as { continue?: boolean; additionalContext?: string } | undefined;
		assert.equal(dirtyRes?.continue, true);
		assert.match(dirtyRes?.additionalContext ?? "", /Premature stop prevented \(1\/6, 50s of 100s remaining\): uncommitted changes remain in git status/);

		// Committed + dirty worktree at >= 82%: allows stop.
		fakeNow = 92_000;
		assert.equal(await onSessionStop({}, headlessCtx), undefined);

		// Committed + clean worktree: returns undefined immediately.
		fakeNow = 60_000;
		currentStatus = "";
		assert.equal(await onSessionStop({}, headlessCtx), undefined);
	} finally {
		Date.now = realNow;
		if (prevEnv === undefined) delete process.env.OMP_WRAPUP_MAX_TIME_SEC;
		else process.env.OMP_WRAPUP_MAX_TIME_SEC = prevEnv;
	}
});
