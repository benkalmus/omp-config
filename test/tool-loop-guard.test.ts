import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import toolLoopGuard, {
	ACTION_STREAK_LIMIT,
	IDENTICAL_CALL_LIMIT,
	MAX_LOOP_RECOVERIES,
	MULTI_FILE_EDIT_STREAK_LIMIT,
	OBSERVATION_WINDOW,
	QWEN4_IDENTICAL_CALL_LIMIT,
	QWEN4_UNCHANGED_RESULT_LIMIT,
	READ_LINES_DISCOVERY_LIMIT,
	READ_LINES_IMPL_LIMIT,
	READ_STREAK_DISCOVERY_LIMIT,
	READ_STREAK_IMPL_LIMIT,
	RECOVERY_MARKER,
	SEQUENCE_MAX_LENGTH,
	SEQUENCE_REPEAT_LIMIT,
	THINKING_LOOP_REPEAT_LIMIT,
	THINKING_PHRASE_REPEAT_LIMIT,
	THINKING_SENTENCE_REPEAT_LIMIT,
	UNCHANGED_RESULT_LIMIT,
	UNVERIFIED_EDIT_STREAK_LIMIT,
	createGuardState,
	isReadOnlyToolCall,
	observeToolResult,
	resetGuardState,
} from "../omp/.omp/agent/hooks/post/tool-loop-guard.ts";

const emptyResult = [{ type: "text", text: "(no output, exit code 0)" }];
const noteResult = [{ type: "text", text: "note body\n" }];

interface TextBlock {
	type: string;
	text?: string;
}

interface ToolResultEvent {
	toolName: string;
	input: unknown;
	content: TextBlock[];
	isError: boolean;
}

interface ToolCallEvent {
	toolName: string;
	input: unknown;
}

interface TestContext {
	agent: { kind: "main" | "sub" };
	sessionManager: {
		getSessionId(): string;
		getBranch(): unknown[];
	};
	hasUI: boolean;
	ui: { notify(message: string, kind?: string): void };
	abort(): void;
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	setTimeout(callback: () => void, ms?: number): number;
	clearTimer(timer: number): void;
}

interface HookResult {
	content?: TextBlock[];
	isError?: boolean;
	additionalContext?: string;
	block?: boolean;
	reason?: string;
}

type Handler = (event: unknown, ctx: TestContext) => Promise<unknown> | unknown;

interface ThinkingLogHarness {
	entries: Array<{ customType: string; data: unknown }>;
}

function thinkingDelta(delta: string): Record<string, unknown> {
	return {
		type: "message_update",
		message: { role: "assistant", content: [] },
		assistantMessageEvent: {
			type: "thinking_delta",
			contentIndex: 0,
			delta,
			partial: {},
		},
	};
}

function createHook(goal: string | null = "fix the loop bug", agentKind: "main" | "sub" = "main") {
	const handlers = new Map<string, Handler>();
	const sent: Array<{ content: string; attribution?: string }> = [];
	const entries: Array<{ customType: string; data: unknown }> = [];
	const pi = {
		on(name: string, handler: Handler) {
			handlers.set(name, handler);
		},
		appendEntry(customType: string, data?: unknown) {
			entries.push({ customType, data });
		},
		async sendUserMessage(content: unknown, options?: { attribution?: string }) {
			sent.push({ content: String(content), attribution: options?.attribution });
		},
	};
	toolLoopGuard(pi as unknown as ExtensionAPI);
	const aborted: string[] = [];
	const notices: Array<[string, string | undefined]> = [];
	let idle = true;
	let pending = false;
	let nextTimer = 0;
	const timers = new Map<number, () => void>();
	const branch =
		goal === null
			? []
			: [
					{
						type: "message",
						message: {
							role: "user",
							content: [{ type: "text", text: goal }],
							attribution: agentKind === "sub" ? "agent" : "user",
						},
					},
				];
	const ctx: TestContext = {
		agent: { kind: agentKind },
		sessionManager: { getSessionId: () => "session-1", getBranch: () => branch },
		hasUI: true,
		ui: {
			notify(message: string, kind?: string) {
				notices.push([message, kind]);
			},
		},
		abort() {
			aborted.push("aborted");
		},
		isIdle: () => idle,
		hasPendingMessages: () => pending,
		setTimeout(callback: () => void, _ms?: number) {
			nextTimer += 1;
			timers.set(nextTimer, callback);
			return nextTimer;
		},
		clearTimer(timer: number) {
			timers.delete(timer);
		},
	};
	const runTimers = async () => {
		let steps = 0;
		while (timers.size > 0 && steps < 100) {
			const next = timers.entries().next().value as [number, () => void];
			timers.delete(next[0]);
			next[1]();
			steps += 1;
			await Promise.resolve();
		}
	};
	return { handlers, sent, entries, aborted, notices, ctx, runTimers };
}

function assertThinkingLog(h: ThinkingLogHarness, kind: string, stage: string): void {
	assert.equal(h.entries.length, 1);
	assert.equal(h.entries[0]!.customType, "tool-loop-guard.thinking-loop");
	const logged = h.entries[0]!.data as { kind: string; stage: string; excerpt: string };
	assert.equal(logged.kind, kind);
	assert.equal(logged.stage, stage);
	assert.ok(logged.excerpt.length > 0);
}

test("same call and result stops at IDENTICAL_CALL_LIMIT", () => {
	const state = createGuardState();
	const observation = {
		toolName: "bash",
		input: { command: "find ~/.local/share/Steam/steamapps/compatdata -type f" },
		content: emptyResult,
		isError: false,
	};

	for (let i = 1; i < IDENTICAL_CALL_LIMIT; i += 1) {
		assert.equal(observeToolResult(state, observation).stop, false);
	}
	const decision = observeToolResult(state, observation);

	assert.equal(decision.stop, true);
	assert.match(decision.notice ?? "", /repeated the same call/);
});

test("intent text does not hide identical calls", () => {
	const state = createGuardState();

	for (let i = 1; i < IDENTICAL_CALL_LIMIT; i += 1) {
		const decision = observeToolResult(state, {
			toolName: "bash",
			input: { command: "cat note.txt", i: `checking pass ${i}` },
			content: noteResult,
			isError: false,
		});
		assert.equal(decision.stop, false);
	}

	const decision = observeToolResult(state, {
		toolName: "bash",
		input: { command: "cat note.txt", i: "final check" },
		content: noteResult,
		isError: false,
	});

	assert.equal(decision.stop, true);
	assert.match(decision.notice ?? "", /repeated the same call/);
});

test("different reads with the same empty result stop at UNCHANGED_RESULT_LIMIT", () => {
	const state = createGuardState();

	for (let index = 1; index < UNCHANGED_RESULT_LIMIT; index += 1) {
		const decision = observeToolResult(state, {
			toolName: "bash",
			input: { command: `cat missing-${index}` },
			content: emptyResult,
			isError: false,
		});
		assert.equal(decision.stop, false);
	}

	const decision = observeToolResult(state, {
		toolName: "bash",
		input: { command: `cat missing-${UNCHANGED_RESULT_LIMIT}` },
		content: emptyResult,
		isError: false,
	});

	assert.equal(decision.stop, true);
	assert.match(decision.notice ?? "", new RegExp(`same result ${UNCHANGED_RESULT_LIMIT} times`));
});

test("alternating tools with the same result stop at UNCHANGED_RESULT_LIMIT", () => {
	const state = createGuardState();

	for (let index = 1; index < UNCHANGED_RESULT_LIMIT; index += 1) {
		const decision = observeToolResult(state, {
			toolName: index % 2 === 1 ? "bash" : "read",
			input: index % 2 === 1 ? { command: "cat a.txt" } : { path: "b.txt" },
			content: noteResult,
			isError: false,
		});
		assert.equal(decision.stop, false);
	}

	const decision = observeToolResult(state, {
		toolName: "bash",
		input: { command: "cat a.txt # final" },
		content: noteResult,
		isError: false,
	});

	assert.equal(decision.stop, true);
	assert.match(decision.notice ?? "", new RegExp(`same result ${UNCHANGED_RESULT_LIMIT} times`));
});

test("drifting arguments with the same result stop at UNCHANGED_RESULT_LIMIT", () => {
	const state = createGuardState();

	for (let index = 1; index < UNCHANGED_RESULT_LIMIT; index += 1) {
		const decision = observeToolResult(state, {
			toolName: "bash",
			input: { command: `cat note.txt # pass-${index}`, i: `pass ${index}` },
			content: noteResult,
			isError: false,
		});
		assert.equal(decision.stop, false);
	}

	const decision = observeToolResult(state, {
		toolName: "bash",
		input: { command: `cat note.txt # pass-${UNCHANGED_RESULT_LIMIT}`, i: "last pass" },
		content: noteResult,
		isError: false,
	});

	assert.equal(decision.stop, true);
	assert.match(decision.notice ?? "", new RegExp(`same result ${UNCHANGED_RESULT_LIMIT} times`));
});

test("a repeating cycle of distinct tool calls trips the sequence detector", () => {
	const state = createGuardState();
	const cycle = [
		{ toolName: "bash", input: { command: "cat a" }, text: "a" },
		{ toolName: "bash", input: { command: "head b" }, text: "b" },
		{ toolName: "bash", input: { command: "grep c" }, text: "c" },
		{ toolName: "bash", input: { command: "find d" }, text: "d" },
	];
	const total = cycle.length * SEQUENCE_REPEAT_LIMIT;

	for (let step = 0; step < total - 1; step += 1) {
		const entry = cycle[step % cycle.length]!;
		const decision = observeToolResult(state, {
			toolName: entry.toolName,
			input: entry.input,
			content: [{ type: "text", text: entry.text }],
			isError: false,
		});
		assert.equal(decision.stop, false);
	}
	const entry = cycle[(total - 1) % cycle.length]!;
	const decision = observeToolResult(state, {
		toolName: entry.toolName,
		input: entry.input,
		content: [{ type: "text", text: entry.text }],
		isError: false,
	});

	assert.equal(decision.stop, true);
	assert.match(decision.notice ?? "", /sequence/);
});

test("alternating distinct calls trip the sequence detector", () => {
	const state = createGuardState();
	const cycle = [
		{ toolName: "read", input: { path: "a.ts" }, text: "same a" },
		{ toolName: "read", input: { path: "b.ts" }, text: "same b" },
	];

	for (let step = 0; step < cycle.length * SEQUENCE_REPEAT_LIMIT; step += 1) {
		const entry = cycle[step % cycle.length]!;
		const decision = observeToolResult(state, {
			toolName: entry.toolName,
			input: entry.input,
			content: [{ type: "text", text: entry.text }],
			isError: false,
		});
		if (step < cycle.length * SEQUENCE_REPEAT_LIMIT - 1) assert.equal(decision.stop, false);
		else {
			assert.equal(decision.stop, true);
			assert.match(decision.notice ?? "", /sequence/);
		}
	}
});

test("a three-call sequence trips after three cycles", () => {
	const state = createGuardState();
	const cycle = [
		{ toolName: "read", input: { path: "a.ts" }, text: "same a" },
		{ toolName: "read", input: { path: "b.ts" }, text: "same b" },
		{ toolName: "read", input: { path: "c.ts" }, text: "same c" },
	];
	let decision;
	for (let step = 0; step < cycle.length * SEQUENCE_REPEAT_LIMIT; step += 1) {
		const entry = cycle[step % cycle.length]!;
		decision = observeToolResult(state, {
			toolName: entry.toolName,
			input: entry.input,
			content: [{ type: "text", text: entry.text }],
			isError: false,
		});
	}
	assert.equal(decision?.stop, true);
	assert.match(decision?.notice ?? "", /sequence/);
});

test("a six-call sequence trips after three cycles", () => {
	const state = createGuardState();
	const cycle = Array.from({ length: SEQUENCE_MAX_LENGTH }, (_, index) => ({
		toolName: "read",
		input: { path: `file-${index}.ts` },
		text: `same ${index}`,
	}));
	let decision;
	for (let step = 0; step < cycle.length * SEQUENCE_REPEAT_LIMIT; step += 1) {
		const entry = cycle[step % cycle.length]!;
		decision = observeToolResult(state, {
			toolName: entry.toolName,
			input: entry.input,
			content: [{ type: "text", text: entry.text }],
			isError: false,
		});
	}
	assert.equal(decision?.stop, true);
	assert.match(decision?.notice ?? "", /sequence/);
});

test("a partial sequence does not trip", () => {
	const state = createGuardState();
	const cycle = [
		{ toolName: "read", input: { path: "a.ts" }, text: "same a" },
		{ toolName: "read", input: { path: "b.ts" }, text: "same b" },
	];
	for (let step = 0; step < cycle.length * (SEQUENCE_REPEAT_LIMIT - 1); step += 1) {
		const entry = cycle[step % cycle.length]!;
		const decision = observeToolResult(state, {
			toolName: entry.toolName,
			input: entry.input,
			content: [{ type: "text", text: entry.text }],
			isError: false,
		});
		assert.equal(decision.stop, false);
	}
});

test("input key order does not hide identical calls", () => {
	const state = createGuardState();
	const forward = { path: "README.md", input: "@@:open README.md" };
	const reversed = { input: "@@:open README.md", path: "README.md" };

	for (let i = 1; i < IDENTICAL_CALL_LIMIT; i += 1) {
		const res = observeToolResult(state, {
			toolName: "edit",
			input: i % 2 === 1 ? forward : reversed,
			content: [{ type: "text", text: "ok" }],
			isError: false,
		});
		assert.equal(res.stop, false);
	}
	const decision = observeToolResult(state, {
		toolName: "edit",
		input: IDENTICAL_CALL_LIMIT % 2 === 1 ? forward : reversed,
		content: [{ type: "text", text: "ok" }],
		isError: false,
	});

	assert.equal(decision.stop, true);
});

test("distinct successful silent bash mutations do not trigger unchanged-result stop", () => {
	const state = createGuardState();
	for (const command of [
		"mkdir -p tmp/a",
		"gofmt -w main.go",
		"find pkg/a -name '*.go' -exec gofmt -w {} +",
		"find pkg/b -name '*.go' -exec gofmt -w {} +",
		"cp a.txt b.txt",
		"touch done.flag",
	]) {
		const decision = observeToolResult(state, {
			toolName: "bash",
			input: { command },
			content: emptyResult,
			isError: false,
		});
		assert.equal(decision.stop, false);
	}
});

test("drifting silent commands with the same shape still trip", () => {
	const state = createGuardState();
	let stopped = false;
	for (let index = 1; index <= UNCHANGED_RESULT_LIMIT + 1; index += 1) {
		const decision = observeToolResult(state, {
			toolName: "bash",
			input: { command: `sed -n '${index},1p' note.txt` },
			content: emptyResult,
			isError: false,
		});
		if (decision.stop) stopped = true;
	}
	assert.equal(stopped, true);
});

test("growing silent pipelines under one command head trip unchanged-result stop", () => {
	const state = createGuardState();
	let stopped = false;
	for (let index = 1; index <= UNCHANGED_RESULT_LIMIT + 1; index += 1) {
		const exclusions = Array.from({ length: index }, (_, term) => `term${term}`).join("|");
		const decision = observeToolResult(state, {
			toolName: "bash",
			input: {
				command: `journalctl --user -u livekit-bridge --no-pager 2>/dev/null | grep -viE '${exclusions}' | tail -20`,
			},
			content: emptyResult,
			isError: false,
		});
		if (decision.stop) stopped = true;
	}
	assert.equal(stopped, true);
});

test("alternating silent commands under repeating heads trip unchanged-result stop", () => {
	const state = createGuardState();
	let stopped = false;
	for (let index = 1; index <= UNCHANGED_RESULT_LIMIT * 2; index += 1) {
		const command =
			index % 2 === 1
				? `journalctl --user -u livekit-bridge --no-pager | grep -v term${index} | tail -5`
				: `rg -n --glob '!vendor' term${index} pkg | head -5`;
		const decision = observeToolResult(state, {
			toolName: "bash",
			input: { command },
			content: emptyResult,
			isError: false,
		});
		if (decision.stop) stopped = true;
	}
	assert.equal(stopped, true);
});

test("cd prefixes do not hide the command head", () => {
	const state = createGuardState();
	let stopped = false;
	for (let index = 1; index <= UNCHANGED_RESULT_LIMIT + 1; index += 1) {
		const decision = observeToolResult(state, {
			toolName: "bash",
			input: {
				command: `cd ~/repos/demo && journalctl --user -u demo --since '${index} minutes ago' | grep -v x | tail -5`,
			},
			content: emptyResult,
			isError: false,
		});
		if (decision.stop) stopped = true;
	}
	assert.equal(stopped, true);
});

test("repeated silent formatting runs trip unchanged-result stop", () => {
	const state = createGuardState();
	let stopped = false;
	for (let index = 1; index <= UNCHANGED_RESULT_LIMIT + 1; index += 1) {
		const decision = observeToolResult(state, {
			toolName: "bash",
			input: { command: `gofmt -w pkg/f${index}.go` },
			content: emptyResult,
			isError: false,
		});
		if (decision.stop) stopped = true;
	}
	assert.equal(stopped, true);
});

test("session reset clears counts", () => {
	const state = createGuardState();
	const observation = {
		toolName: "bash",
		input: { command: "cat note.txt" },
		content: noteResult,
		isError: false,
	};

	for (let i = 1; i < IDENTICAL_CALL_LIMIT; i += 1) {
		assert.equal(observeToolResult(state, observation).stop, false);
	}
	resetGuardState(state, "session-2");
	for (let i = 1; i < IDENTICAL_CALL_LIMIT; i += 1) {
		assert.equal(observeToolResult(state, observation).stop, false);
	}
	assert.equal(observeToolResult(state, observation).stop, true);
});

test("wait calls are ignored by loop guard", () => {
	const state = createGuardState();
	const obs = {
		toolName: "wait",
		input: {},
		content: [{ type: "text", text: "Still running" }],
		isError: false,
	};
	for (let i = 0; i < UNCHANGED_RESULT_LIMIT + 2; i += 1) {
		assert.equal(observeToolResult(state, obs).stop, false);
	}
});

test("trip aborts the turn and sends an agent-attributed recovery message with the goal", async () => {
	const h = createHook("please fix the task");
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const input = { command: "cat note.txt", i: "checking" };
	const event: ToolResultEvent = { toolName: "bash", input, content: noteResult, isError: false };

	for (let i = 1; i < IDENTICAL_CALL_LIMIT; i += 1) {
		assert.equal(await onToolResult(event, h.ctx), undefined);
		assert.deepEqual(h.aborted, []);
	}
	const result = (await onToolResult(event, h.ctx)) as HookResult;

	assert.equal(result.isError, true);
	assert.match(result.additionalContext ?? "", /\[tool-loop-guard\]/);
	assert.deepEqual(h.aborted, ["aborted"]);
	await h.runTimers();
	assert.equal(h.sent.length, 1);
	assert.equal(h.sent[0]!.attribution, "agent");
	assert.ok(h.sent[0]!.content.includes(RECOVERY_MARKER));
	assert.match(h.sent[0]!.content, /please fix the task/);
	assert.equal(h.notices[0]?.[1], "warning");
});

test("qwen4 profile lowers identical and unchanged thresholds", () => {
	assert.equal(QWEN4_IDENTICAL_CALL_LIMIT, 3);
	assert.equal(QWEN4_UNCHANGED_RESULT_LIMIT, 5);
	const state = createGuardState("qwen4-unbound-llamacpp-parallel2");
	const observation = {
		toolName: "bash",
		input: { command: "grep -n foo src/app.ts" },
		content: [{ type: "text", text: "match" }],
		isError: false,
	};
	for (let i = 1; i < QWEN4_IDENTICAL_CALL_LIMIT; i += 1) {
		assert.equal(observeToolResult(state, observation).stop, false);
	}
	const decision = observeToolResult(state, observation);
	assert.equal(decision.stop, true);
	assert.match(decision.notice ?? "", /repeated the same call/);
});

test("action signature trips when variants share one result", () => {
	const state = createGuardState("qwen4-unbound-llamacpp-parallel2");
	const content = [{ type: "text", text: "same match" }];
	const commands = ["grep -n foo src/app.ts", "rg foo src/app.ts", "rg -n foo src/app.ts"];
	for (const command of commands.slice(0, ACTION_STREAK_LIMIT - 1)) {
		const decision = observeToolResult(state, {
			toolName: "bash",
			input: { command },
			content,
			isError: false,
		});
		assert.equal(decision.stop, false);
	}
	const decision = observeToolResult(state, {
		toolName: "bash",
		input: { command: commands[ACTION_STREAK_LIMIT - 1]! },
		content,
		isError: false,
	});
	assert.equal(decision.stop, true);
	assert.match(decision.notice ?? "", /same action/);
});

test("action signature catches grep and rg variants before the identical window trips", () => {
	const state = createGuardState("qwen4-unbound-llamacpp-parallel2");
	const calls = [
		{ toolName: "bash", input: { command: "grep -n foo src/app.ts" }, content: [{ type: "text", text: "grep output" }] },
		{ toolName: "bash", input: { command: "rg foo src/app.ts" }, content: [{ type: "text", text: "rg output" }] },
		{ toolName: "bash", input: { command: "rg -n foo src/app.ts" }, content: [{ type: "text", text: "rg second output" }] },
	];
	for (const call of calls.slice(0, ACTION_STREAK_LIMIT - 1)) {
		assert.equal(observeToolResult(state, { ...call, isError: false }).stop, false);
	}
	const decision = observeToolResult(state, { ...calls[ACTION_STREAK_LIMIT - 1]!, isError: false });
	assert.equal(decision.stop, true);
	assert.match(decision.notice ?? "", /same action/);
});

test("action streaks decay after a long gap", () => {
	const state = createGuardState("qwen4-unbound-llamacpp-parallel2");
	const grep = {
		toolName: "bash",
		input: { command: "grep -n foo src/app.ts" },
		content: [{ type: "text", text: "match" }],
		isError: false,
	};
	for (let round = 0; round < 3; round += 1) {
		assert.equal(observeToolResult(state, grep).stop, false);
		for (let i = 0; i < OBSERVATION_WINDOW; i += 1) {
			observeToolResult(state, {
				toolName: "read",
				input: { path: `filler-${round}-${i}.go` },
				content: [{ type: "text", text: `filler-${round}-${i}` }],
				isError: false,
			});
		}
	}
});

test("per-signature counters catch a long rotation outside the observation window", () => {
	const state = createGuardState("qwen4-unbound-llamacpp-parallel2");
	let last;
	for (let round = 0; round < 4 && !last?.stop; round += 1) {
		for (let i = 0; i < 7; i += 1) {
			last = observeToolResult(state, {
				toolName: "bash",
				input: { command: `grep -n pattern-${i} src/app.ts` },
				content: [{ type: "text", text: `result-${i}-${round}` }],
				isError: false,
			});
			if (last.stop) break;
		}
	}
	assert.equal(last?.stop, true);
	assert.match(last?.notice ?? "", /same action/);
});

test("recovery counter resets after distinct file edit progress", async () => {
	assert.equal(MAX_LOOP_RECOVERIES, 8);
	const h = createHook("recover and continue");
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const input = { command: "cat note.txt", i: "checking" };
	const event: ToolResultEvent = { toolName: "bash", input, content: noteResult, isError: false };

	for (let cycle = 0; cycle < MAX_LOOP_RECOVERIES; cycle += 1) {
		for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
			await onToolResult(event, h.ctx);
		}
		await h.runTimers();
		assert.equal(h.sent.length, cycle + 1);
		await onToolResult(
			{ toolName: "edit", input: { path: "src/app.ts", content: `progress-${cycle}` }, content: [{ type: "text", text: "ok" }], isError: false },
			h.ctx,
		);
	}
	assert.equal(h.aborted.length, MAX_LOOP_RECOVERIES);
});

test("recovery templates vary between recoveries", async () => {
	const h = createHook("vary the recovery");
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const onToolCall = h.handlers.get("tool_call") as Handler;
	const first = { command: "cat note-a.txt" };
	const second = { command: "cat note-b.txt" };

	for (const input of [first, second]) {
		for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
			await onToolResult({ toolName: "bash", input, content: noteResult, isError: false }, h.ctx);
		}
		await h.runTimers();
	}

	await onToolCall({ toolName: "bash", input: first }, h.ctx);
	await h.runTimers();
	await onToolCall({ toolName: "bash", input: second }, h.ctx);
	await h.runTimers();

	assert.equal(h.sent.length, 4);
	assert.notEqual(h.sent[2]!.content, h.sent[3]!.content);
	assert.match(h.sent[2]!.content, /Next action/);
	assert.match(h.sent[3]!.content, /Next action/);
});

test("recovery templates cycle through every variant", async () => {
	const h = createHook("vary the recovery");
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const originalRandom = Math.random;
	const expected = [
		"The previous turn was stopped because",
		"Loop stop:",
		"I stopped that turn before it burned more calls",
		"Same loop, different wording:",
	];
	Math.random = () => 0;
	try {
		for (let cycle = 0; cycle < expected.length; cycle += 1) {
			for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
				await onToolResult(
					{ toolName: "bash", input: { command: `cat note-${cycle}.txt` }, content: noteResult, isError: false },
					h.ctx,
				);
			}
			await h.runTimers();
			if (cycle < expected.length - 1) {
				await onToolResult(
					{
						toolName: "edit",
						input: { path: `src/app-${cycle}.ts`, content: "fixed" },
						content: [{ type: "text", text: "ok" }],
						isError: false,
					},
					h.ctx,
				);
			}
		}

		assert.equal(h.sent.length, expected.length);
		for (let index = 0; index < expected.length; index += 1) {
			assert.ok(h.sent[index]!.content.includes(expected[index]!));
		}
	} finally {
		Math.random = originalRandom;
	}
});

test("reads do not reset the recovery budget", async () => {
	const h = createHook("keep going");
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const inputFor = (cycle: number) => ({ command: `cat note-${cycle}.txt` });

	for (let cycle = 0; cycle < MAX_LOOP_RECOVERIES; cycle += 1) {
		const input = inputFor(cycle);
		for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
			await onToolResult({ toolName: "bash", input, content: noteResult, isError: false }, h.ctx);
		}
		await h.runTimers();
		assert.equal(h.sent.length, cycle + 1);
		for (let i = 0; i < 2; i += 1) {
			await onToolResult(
				{ toolName: "read", input: { path: `recovery-${cycle}-${i}.go` }, content: [{ type: "text", text: `read-${cycle}-${i}` }], isError: false },
				h.ctx,
			);
		}
	}

	const input = inputFor(MAX_LOOP_RECOVERIES);
	let last: HookResult | undefined;
	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		last = (await onToolResult({ toolName: "bash", input, content: noteResult, isError: false }, h.ctx)) as HookResult | undefined;
	}
	await h.runTimers();
	assert.equal(h.sent.length, MAX_LOOP_RECOVERIES);
	assert.match(last?.additionalContext ?? "", /Runaway tool-call loop/);
});

test("repeat trip escalates the recovery instruction", async () => {
	const h = createHook("stop repeating");
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const onToolCall = h.handlers.get("tool_call") as Handler;
	const input = { command: "cat note.txt" };
	const event: ToolResultEvent = { toolName: "bash", input, content: noteResult, isError: false };

	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		await onToolResult(event, h.ctx);
	}
	await h.runTimers();
	const blocked = (await onToolCall({ toolName: "bash", input }, h.ctx)) as HookResult;
	assert.equal(blocked.block, true);
	await h.runTimers();
	assert.equal(h.sent.length, 2);
	assert.match(h.sent[1]!.content, /same loop after a recovery/);
	assert.match(h.sent[1]!.content, /Do not restate the failed hypothesis/);
});

test("recovery message names the repeated call and requires a next action", async () => {
	const h = createHook("fix the broken parser");
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const input = { command: "grep -n missing src/app.ts" };
	const event: ToolResultEvent = { toolName: "bash", input, content: [{ type: "text", text: "no matches" }], isError: false };

	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		await onToolResult(event, h.ctx);
	}
	await h.runTimers();

	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0]!.content, /grep -n missing src\/app\.ts/);
	assert.match(h.sent[0]!.content, /Do not call/);
	assert.match(h.sent[0]!.content, /next action/i);
});

test("streaming thinking loop aborts before the message finalizes", async () => {
	const h = createHook("fix the parser");
	const onStart = h.handlers.get("message_start") as Handler | undefined;
	const onUpdate = h.handlers.get("message_update") as Handler | undefined;
	const onAssistant = h.handlers.get("assistant_message") as Handler;
	assert.ok(onStart, "message_start handler is registered");
	assert.ok(onUpdate, "message_update handler is registered");

	await onStart({ type: "message_start", message: { role: "assistant", content: [] } }, h.ctx);
	for (let i = 0; i < THINKING_LOOP_REPEAT_LIMIT; i += 1) {
		await onUpdate(
			{
				type: "message_update",
				message: { role: "assistant", content: [] },
				assistantMessageEvent: {
					type: "thinking_delta",
					contentIndex: 0,
					delta: "OK. Let me write.\n",
					partial: {},
				},
			},
			h.ctx,
		);
	}
	assert.equal(h.aborted.length, 1);
	assertThinkingLog(h, "line", "streaming");
	await h.runTimers();
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0]!.content, /Thinking loop detected while streaming/);

	await onAssistant(
		{
			type: "assistant_message",
			message: { role: "assistant", content: [{ type: "thinking", thinking: "OK. Let me write.\n" }] },
		},
		h.ctx,
	);
	assert.equal(h.aborted.length, 1);
	assert.equal(h.sent.length, 1);
});

test("streaming thinking ignores repeated code-shaped lines", async () => {
	const h = createHook("write the templates");
	const onUpdate = h.handlers.get("message_update") as Handler | undefined;
	assert.ok(onUpdate, "message_update handler is registered");
	const code = "`${GUARD_TAG} ${RECOVERY_MARKER}.`,\n";
	for (let i = 0; i < THINKING_LOOP_REPEAT_LIMIT + 2; i += 1) {
		await onUpdate(
			{
				type: "message_update",
				message: { role: "assistant", content: [] },
				assistantMessageEvent: {
					type: "thinking_delta",
					contentIndex: 0,
					delta: code,
					partial: {},
				},
			},
			h.ctx,
		);
	}
	assert.equal(h.aborted.length, 0);
	await h.runTimers();
	assert.equal(h.sent.length, 0);
});

test("streaming thinking catches a sentence repeated inside one paragraph", async () => {
	const h = createHook("fix the parser");
	const onUpdate = h.handlers.get("message_update") as Handler | undefined;
	assert.ok(onUpdate, "message_update handler is registered");
	const sentence = "I need to make the edit now.";
	const line = `${Array.from({ length: THINKING_SENTENCE_REPEAT_LIMIT }, () => sentence).join(" ")}\n`;
	await onUpdate(thinkingDelta(line), h.ctx);
	assert.equal(h.aborted.length, 1);
	assertThinkingLog(h, "sentence", "streaming");
	await h.runTimers();
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0]!.content, /sentence/);
});

test("streaming thinking catches a phrase repeated inside one line", async () => {
	const h = createHook("fix the parser");
	const onUpdate = h.handlers.get("message_update") as Handler | undefined;
	assert.ok(onUpdate, "message_update handler is registered");
	const phrase = "make the edit";
	const line = `${Array.from({ length: THINKING_PHRASE_REPEAT_LIMIT }, () => phrase).join(" ")}\n`;
	await onUpdate(thinkingDelta(line), h.ctx);
	assert.equal(h.aborted.length, 1);
	assertThinkingLog(h, "phrase", "streaming");
	await h.runTimers();
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0]!.content, /phrase/);
});

test("streaming thinking catches a long sentence on separate lines", async () => {
	const h = createHook("fix the parser");
	const onUpdate = h.handlers.get("message_update") as Handler | undefined;
	assert.ok(onUpdate, "message_update handler is registered");
	const sentence = "I need to make the edit to the voice agent now.";
	const lines = `${Array.from({ length: THINKING_SENTENCE_REPEAT_LIMIT }, () => sentence).join("\n")}\n`;
	await onUpdate(thinkingDelta(lines), h.ctx);
	assert.equal(h.aborted.length, 1);
	await h.runTimers();
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0]!.content, /sentence/);
});

test("streaming thinking ignores four repeats below the limit", async () => {
	const h = createHook("read the log");
	const onUpdate = h.handlers.get("message_update") as Handler | undefined;
	assert.ok(onUpdate, "message_update handler is registered");
	const line = `${Array.from({ length: 4 }, () => "Let me read the log.").join("\n")}\n`;
	await onUpdate(thinkingDelta(line), h.ctx);
	assert.equal(h.aborted.length, 0);
	await h.runTimers();
	assert.equal(h.sent.length, 0);
});

test("streaming thinking ignores repeated code lines inside a fence", async () => {
	const h = createHook("read the code");
	const onUpdate = h.handlers.get("message_update") as Handler | undefined;
	assert.ok(onUpdate, "message_update handler is registered");
	const lines = Array.from({ length: THINKING_LOOP_REPEAT_LIMIT }, () => "return task, nil").join("\n");
	await onUpdate(thinkingDelta(`\`\`\`go\n${lines}\n\`\`\`\n`), h.ctx);
	assert.equal(h.aborted.length, 0);
	await h.runTimers();
	assert.equal(h.sent.length, 0);
});

test("streaming thinking ignores repeated steps in a structured plan", async () => {
	const h = createHook("read the plan");
	const onUpdate = h.handlers.get("message_update") as Handler | undefined;
	assert.ok(onUpdate, "message_update handler is registered");
	const step = "wait first audio.";
	const text = Array.from(
		{ length: 4 },
		(_, index) => `alpha ${index} one. beta ${index} two. gamma ${index} three. ${step} delta ${index} four.`,
	).join("\n");
	await onUpdate(thinkingDelta(`${text}\n`), h.ctx);
	assert.equal(h.aborted.length, 0);
	await h.runTimers();
	assert.equal(h.sent.length, 0);
});

test("streaming thinking does not merge punctuation variants", async () => {
	const h = createHook("read the parser");
	const onUpdate = h.handlers.get("message_update") as Handler | undefined;
	assert.ok(onUpdate, "message_update handler is registered");
	const line = "Let me make the edit. Let me make the edit! Let me make the edit? Let me make the edit:\n";
	await onUpdate(thinkingDelta(line), h.ctx);
	assert.equal(h.aborted.length, 0);
	await h.runTimers();
	assert.equal(h.sent.length, 0);
});

test("streaming thinking ignores normal prose", async () => {
	const h = createHook("read the parser");
	const onUpdate = h.handlers.get("message_update") as Handler | undefined;
	assert.ok(onUpdate, "message_update handler is registered");
	const line =
		"I need to check the parser. The parser reads the config. The config has a path. The path points at the file.\n";
	await onUpdate(thinkingDelta(line), h.ctx);
	assert.equal(h.aborted.length, 0);
	await h.runTimers();
	assert.equal(h.sent.length, 0);
});

test("final thinking fallback catches a sentence repeated inside one paragraph", async () => {
	const h = createHook("fix the parser");
	const onAssistant = h.handlers.get("assistant_message") as Handler;
	const sentence = "I need to make the edit now.";
	const line = `${Array.from({ length: THINKING_SENTENCE_REPEAT_LIMIT }, () => sentence).join(" ")}\n`;
	await onAssistant(
		{ type: "assistant_message", message: { role: "assistant", content: [{ type: "thinking", thinking: line }] } },
		h.ctx,
	);
	assert.equal(h.aborted.length, 1);
	assertThinkingLog(h, "sentence", "final");
	await h.runTimers();
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0]!.content, /sentence/);
});

test("streaming thinking catches a final thinking_end without deltas", async () => {
	const h = createHook("fix the parser");
	const onUpdate = h.handlers.get("message_update") as Handler | undefined;
	assert.ok(onUpdate, "message_update handler is registered");
	const repeated = Array.from({ length: THINKING_LOOP_REPEAT_LIMIT }, () => "Let me do it.").join("\n");
	await onUpdate(
		{
			type: "message_update",
			message: { role: "assistant", content: [] },
			assistantMessageEvent: {
				type: "thinking_end",
				contentIndex: 0,
				content: repeated,
				partial: {},
			},
		},
		h.ctx,
	);
	assert.equal(h.aborted.length, 1);
	await h.runTimers();
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0]!.content, /Thinking loop detected while streaming/);
});

test("thinking loop ignores repeated code-shaped lines", async () => {
	const h = createHook("write the templates");
	const onAssistant = h.handlers.get("assistant_message") as Handler;
	const code = "`${GUARD_TAG} ${RECOVERY_MARKER}.`,";
	const repeated = Array.from({ length: THINKING_LOOP_REPEAT_LIMIT + 2 }, () => code).join("\n");
	await onAssistant(
		{ type: "assistant_message", message: { role: "assistant", content: [{ type: "thinking", thinking: repeated }] } },
		h.ctx,
	);
	assert.equal(h.aborted.length, 0);
	await h.runTimers();
	assert.equal(h.sent.length, 0);
});

test("thinking loop recovery aborts and sends an explicit instruction", async () => {
	const h = createHook("fix the parser");
	const onAssistant = h.handlers.get("assistant_message") as Handler | undefined;
	assert.ok(onAssistant, "assistant_message handler is registered");
	const repeated = Array.from({ length: THINKING_LOOP_REPEAT_LIMIT + 1 }, () => "OK. Let me write.").join("\n");
	await onAssistant(
		{ type: "assistant_message", message: { role: "assistant", content: [{ type: "thinking", thinking: repeated }] } },
		h.ctx,
	);
	assert.equal(h.aborted.length, 1);
	await h.runTimers();
	assert.equal(h.sent.length, 1);
	assert.equal(h.sent[0]!.attribution, "agent");
	assert.match(h.sent[0]!.content, /Thinking loop detected/);
	assert.match(h.sent[0]!.content, /Close the thinking loop/);
	assert.doesNotMatch(h.sent[0]!.content, /Do not call that tool/);
	assert.match(h.sent[0]!.content, /fix the parser/);
});

test("block stays set across interleaved different tool calls and drifting arguments", async () => {
	const h = createHook();
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const onToolCall = h.handlers.get("tool_call") as Handler;

	for (let index = 1; index <= UNCHANGED_RESULT_LIMIT; index += 1) {
		await onToolResult(
			{
				toolName: "bash",
				input: { command: `cat note.txt # pass-${index}`, i: `pass ${index}` },
				content: noteResult,
				isError: false,
			},
			h.ctx,
		);
	}
	await h.runTimers();

	// A different tool call passes and must not clear the sticky block.
	const other = await onToolCall({ toolName: "read", input: { path: "note.txt" } }, h.ctx);
	assert.equal(other, undefined);

	const blocked = (await onToolCall(
		{ toolName: "bash", input: { command: "cat note.txt # pass-999", i: "different intent" } },
		h.ctx,
	)) as HookResult;
	assert.equal(blocked.block, true);
	assert.match(blocked.reason ?? "", /\[tool-loop-guard\]/);
	assert.equal(h.aborted.length, 2);
});

test("auto-continue stops at MAX_LOOP_RECOVERIES and leaves the session idle", async () => {
	const h = createHook();
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const onToolCall = h.handlers.get("tool_call") as Handler;
	const input = { command: "cat note.txt", i: "checking" };
	const event: ToolResultEvent = { toolName: "bash", input, content: noteResult, isError: false };

	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		await onToolResult(event, h.ctx);
	}
	await h.runTimers();
	assert.equal(h.sent.length, 1);

	for (let attempt = 2; attempt <= MAX_LOOP_RECOVERIES; attempt += 1) {
		const blocked = (await onToolCall({ toolName: "bash", input }, h.ctx)) as HookResult;
		assert.equal(blocked.block, true);
		await h.runTimers();
	}
	assert.equal(h.sent.length, MAX_LOOP_RECOVERIES);

	const runaway = (await onToolCall({ toolName: "bash", input }, h.ctx)) as HookResult;
	assert.equal(runaway.block, true);
	assert.match(runaway.reason ?? "", /Runaway tool-call loop/);
	assert.ok(h.notices.some(([message]) => message.includes("Runaway tool-call loop")));
	await h.runTimers();
	assert.equal(h.sent.length, MAX_LOOP_RECOVERIES);
});

test("operator input cancels pending recovery and resets blocked calls", async () => {
	const h = createHook();
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const onToolCall = h.handlers.get("tool_call") as Handler;
	const onInput = h.handlers.get("input") as Handler;
	const input = { command: "cat note.txt", i: "checking" };
	const event: ToolResultEvent = { toolName: "bash", input, content: noteResult, isError: false };

	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		await onToolResult(event, h.ctx);
	}
	await onInput({ source: "interactive", text: "new task" }, h.ctx);
	await h.runTimers();

	assert.equal(h.sent.length, 0);
	const allowed = await onToolCall({ toolName: "bash", input }, h.ctx);
	assert.equal(allowed, undefined);
});

test("no auto-continue when the original request is unavailable", async () => {
	const h = createHook(null);
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const input = { command: "cat note.txt", i: "checking" };
	const event: ToolResultEvent = { toolName: "bash", input, content: noteResult, isError: false };

	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		await onToolResult(event, h.ctx);
	}
	await h.runTimers();

	assert.equal(h.sent.length, 0);
	assert.equal(h.aborted.length, 1);
	assert.ok(h.notices.some(([message]) => message.includes("original request was unavailable")));
});

test("subagent sessions auto-continue with their task prompt as the goal", async () => {
	const h = createHook("child loop task", "sub");
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const input = { command: "cat note.txt", i: "checking" };
	const event: ToolResultEvent = { toolName: "bash", input, content: noteResult, isError: false };

	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		await onToolResult(event, h.ctx);
	}
	await h.runTimers();

	assert.equal(h.sent.length, 1);
	assert.equal(h.sent[0]!.attribution, "agent");
	assert.ok(h.sent[0]!.content.includes(RECOVERY_MARKER));
	assert.match(h.sent[0]!.content, /child loop task/);
	assert.equal(h.aborted.length, 1);
});

test("guard state and recovery budget are independent between sessions", async () => {
	const first = createHook("first task");
	const second = createHook("second task");
	const onFirstResult = first.handlers.get("tool_result") as Handler;
	const onSecondCall = second.handlers.get("tool_call") as Handler;
	const onSecondResult = second.handlers.get("tool_result") as Handler;
	const input = { command: "cat note.txt", i: "checking" };

	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		await onFirstResult({ toolName: "bash", input, content: noteResult, isError: false }, first.ctx);
	}
	await first.runTimers();
	assert.equal(first.sent.length, 1);
	assert.equal(second.sent.length, 0);

	const allowed = await onSecondCall({ toolName: "bash", input }, second.ctx);
	assert.equal(allowed, undefined);

	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		await onSecondResult({ toolName: "bash", input, content: noteResult, isError: false }, second.ctx);
	}
	await second.runTimers();
	assert.equal(second.sent.length, 1);
	assert.ok(second.sent[0]!.content.includes("second task"));
	assert.equal(first.sent.length, 1);
});

test("distinct edit and go build cycles do not trip IDENTICAL_CALL_LIMIT", () => {
	const state = createGuardState();
	for (let i = 1; i <= IDENTICAL_CALL_LIMIT + 2; i += 1) {
		const editRes = observeToolResult(state, {
			toolName: "edit",
			input: { input: `open main.go\nfind v${i - 1}\nrep v${i}` },
			content: [{ type: "text", text: "ok" }],
			isError: false,
		});
		assert.equal(editRes.stop, false);
		const buildRes = observeToolResult(state, {
			toolName: "bash",
			input: { command: "go build ./..." },
			content: emptyResult,
			isError: false,
		});
		assert.equal(buildRes.stop, false);
	}
});

test("alternating A/B/A/B edits trip the sequence detector", () => {
	const state = createGuardState();
	const editA = { toolName: "edit", input: { input: "open a.go\nfind x\nrep y" }, content: [{ type: "text", text: "ok" }], isError: false };
	const editB = { toolName: "edit", input: { input: "open a.go\nfind y\nrep x" }, content: [{ type: "text", text: "ok" }], isError: false };

	for (let i = 1; i < SEQUENCE_REPEAT_LIMIT; i += 1) {
		assert.equal(observeToolResult(state, editA).stop, false);
		assert.equal(observeToolResult(state, editB).stop, false);
	}
	const beforeTrip = observeToolResult(state, editA);
	assert.equal(beforeTrip.stop, false);
	const decision = observeToolResult(state, editB);
	assert.equal(decision.stop, true);
	assert.match(decision.notice ?? "", /sequence/);
});

test("repeated failing edits with distinct arguments trip UNCHANGED_RESULT_LIMIT", () => {
	const state = createGuardState();
	const errContent = [{ type: "text", text: "hunk failed to match target file" }];

	for (let i = 1; i < UNCHANGED_RESULT_LIMIT; i += 1) {
		const decision = observeToolResult(state, {
			toolName: "edit",
			input: { input: `open a.go\nfind line ${i}\nrep updated ${i}` },
			content: errContent,
			isError: true,
		});
		assert.equal(decision.stop, false);
	}

	const finalDecision = observeToolResult(state, {
		toolName: "edit",
		input: { input: `open a.go\nfind line ${UNCHANGED_RESULT_LIMIT}\nrep updated ${UNCHANGED_RESULT_LIMIT}` },
		content: errContent,
		isError: true,
	});
	assert.equal(finalDecision.stop, true);
	assert.match(finalDecision.notice ?? "", /same result 6 times/);
});

test("classifies read-only tools and bash readers without treating mutating bash as read-only", () => {
	assert.equal(isReadOnlyToolCall("read", { path: "a.go" }), true);
	assert.equal(isReadOnlyToolCall("grep", { pattern: "foo" }), true);
	assert.equal(isReadOnlyToolCall("bash", { command: "sed -n '1,20p' a.go" }), true);
	assert.equal(isReadOnlyToolCall("bash", { command: "cat a.go | head -n 10" }), true);
	assert.equal(isReadOnlyToolCall("bash", { command: "rg TODO pkg/" }), true);
	assert.equal(isReadOnlyToolCall("bash", { command: "git -C repo show HEAD:a.go" }), true);
	assert.equal(isReadOnlyToolCall("bash", { command: "grep -i foo a.go" }), true);
	assert.equal(isReadOnlyToolCall("bash", { command: "rg -i foo pkg/ 2>/dev/null" }), true);
	assert.equal(isReadOnlyToolCall("bash", { command: "git log -n 5 2>&1" }), true);
	assert.equal(
		isReadOnlyToolCall("bash", {
			command: "journalctl --user -u demo --no-pager 2>/dev/null | grep -v term | tail -20",
		}),
		true,
	);

	assert.equal(isReadOnlyToolCall("bash", { command: "sed -i '' 's/a/b/' a.go" }), false);
	assert.equal(isReadOnlyToolCall("bash", { command: "sed -i.bak 's/a/b/' a.go" }), false);
	assert.equal(isReadOnlyToolCall("bash", { command: "cat a.go > b.go" }), false);
	assert.equal(isReadOnlyToolCall("bash", { command: "cat a.go && go test ./..." }), false);
	assert.equal(isReadOnlyToolCall("bash", { command: "ls; npm install" }), false);
	assert.equal(isReadOnlyToolCall("bash", { command: "git branch -D old" }), false);
	assert.equal(isReadOnlyToolCall("bash", { command: "go test ./..." }), false);
	assert.equal(isReadOnlyToolCall("edit", { input: "..." }), false);
});

function makeLines(count: number, tag: string): string {
	return Array.from({ length: count }, (_, idx) => `${tag}-${idx}`).join("\n");
}

test("read-focus-nudge-requires-both-calls-and-lines-across-discovery-and-impl", () => {
	// Setup
	const state = createGuardState();
	assert.equal(READ_STREAK_DISCOVERY_LIMIT, 18);
	assert.equal(READ_LINES_DISCOVERY_LIMIT, 3000);
	assert.equal(READ_STREAK_IMPL_LIMIT, 12);
	assert.equal(READ_LINES_IMPL_LIMIT, 1800);

	// 18 short reads totaling < 3000 lines (18 * 15 = 270 lines) do NOT trigger discovery nudge.
	for (let i = 1; i <= READ_STREAK_DISCOVERY_LIMIT; i += 1) {
		const res = observeToolResult(state, {
			toolName: i % 2 === 0 ? "read" : "bash",
			input: i % 2 === 0 ? { path: `short-${i}.go` } : { command: `sed -n '${i}p' f.go` },
			content: [{ type: "text", text: makeLines(15, `short-${i}`) }],
			isError: false,
		});
		assert.equal(res.stop, false);
		assert.equal(res.nudge, undefined);
	}

	// Crossing 3000 cumulative lines on call 19 triggers discovery nudge once.
	const firstDiscovery = observeToolResult(state, {
		toolName: "read",
		input: { path: "big-discovery.go" },
		content: [{ type: "text", text: makeLines(2730, "big") }],
		isError: false,
	});
	assert.equal(firstDiscovery.stop, false);
	assert.equal(
		firstDiscovery.nudge,
		"[tool-loop-guard] You have read 3000 lines across 19 consecutive read-only calls. Decide whether you have enough context to plan your next edit or verification step, or continue reading if specific files are still needed.",
	);

	// Second discovery nudge requires another full window of 18 calls AND 3000 lines.
	for (let i = 1; i < READ_STREAK_DISCOVERY_LIMIT; i += 1) {
		const res = observeToolResult(state, {
			toolName: "read",
			input: { path: `window2-${i}.go` },
			content: [{ type: "text", text: makeLines(200, `w2-${i}`) }],
			isError: false,
		});
		assert.equal(res.nudge, undefined);
	}
	const secondDiscovery = observeToolResult(state, {
		toolName: "read",
		input: { path: "window2-18.go" },
		content: [{ type: "text", text: makeLines(200, "w2-18") }],
		isError: false,
	});
	assert.equal(secondDiscovery.stop, false);
	assert.equal(
		secondDiscovery.nudge,
		"[tool-loop-guard] You have read 6600 lines across 37 consecutive read-only calls. Decide whether you have enough context to plan your next edit or verification step, or continue reading if specific files are still needed.",
	);

	// An edit resets the streak and switches thresholds to 12 calls + 1800 lines.
	observeToolResult(state, {
		toolName: "edit",
		input: { path: "f1.go" },
		content: [{ type: "text", text: "ok" }],
		isError: false,
	});
	for (let i = 1; i <= READ_STREAK_IMPL_LIMIT; i += 1) {
		const res = observeToolResult(state, {
			toolName: "bash",
			input: { command: `grep -n foo impl-${i}.go` },
			content: [{ type: "text", text: makeLines(100, `impl-short-${i}`) }],
			isError: false,
		});
		assert.equal(res.nudge, undefined);
	}
	const implNudge = observeToolResult(state, {
		toolName: "read",
		input: { path: "impl-13.go" },
		content: [{ type: "text", text: makeLines(600, "impl-big") }],
		isError: false,
	});
	assert.equal(implNudge.stop, false);
	assert.equal(
		implNudge.nudge,
		"[tool-loop-guard] You have read 1800 lines across 13 consecutive read-only calls. Decide whether you have enough context to plan your next edit or verification step, or continue reading if specific files are still needed.",
	);

	// Next read immediately after nudge does not re-fire.
	const afterImplNudge = observeToolResult(state, {
		toolName: "read",
		input: { path: "impl-14.go" },
		content: [{ type: "text", text: makeLines(2000, "impl-after") }],
		isError: false,
	});
	assert.equal(afterImplNudge.nudge, undefined);
});

test("identical-call trip on read does not block different line ranges", async () => {
	const h = createHook("read file");
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const onToolCall = h.handlers.get("tool_call") as Handler;

	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		await onToolResult(
			{ toolName: "read", input: { path: "app.go:1-50" }, content: noteResult, isError: false },
			h.ctx,
		);
	}
	const exactBlocked = (await onToolCall({ toolName: "read", input: { path: "app.go:1-50" } }, h.ctx)) as HookResult;
	assert.equal(exactBlocked.block, true);
	const otherRange = await onToolCall({ toolName: "read", input: { path: "app.go:51-100" } }, h.ctx);
	assert.equal(otherRange, undefined);
});

test("runaway stop resets recovery counter for a subsequent loop", async () => {
	const h = createHook("recover after runaway");
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const onToolCall = h.handlers.get("tool_call") as Handler;
	const input = { command: "cat note.txt" };
	const event: ToolResultEvent = { toolName: "bash", input, content: noteResult, isError: false };

	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		await onToolResult(event, h.ctx);
	}
	await h.runTimers();
	for (let retry = 1; retry <= MAX_LOOP_RECOVERIES; retry += 1) {
		await onToolCall({ toolName: "bash", input }, h.ctx);
		await h.runTimers();
	}
	assert.equal(h.sent.length, MAX_LOOP_RECOVERIES);

	// Counter and blocks were reset when runaway stopped the turn.
	assert.equal(await onToolCall({ toolName: "bash", input }, h.ctx), undefined);
	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		await onToolResult(event, h.ctx);
	}
	await h.runTimers();
	assert.equal(h.sent.length, MAX_LOOP_RECOVERIES + 1);
});

test("headless main sessions steer up to MAX_LOOP_RECOVERIES then abort and reset", async () => {
	const h = createHook("headless task", "main");
	h.ctx.hasUI = false;
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const onToolCall = h.handlers.get("tool_call") as Handler;
	const input = { command: "echo looptest" };
	const event: ToolResultEvent = { toolName: "bash", input, content: emptyResult, isError: false };

	let last: HookResult | undefined;
	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		last = (await onToolResult(event, h.ctx)) as HookResult | undefined;
	}
	assert.equal(h.aborted.length, 0);
	assert.equal(h.sent.length, 0);
	assert.match(last?.additionalContext ?? "", new RegExp(`1/${MAX_LOOP_RECOVERIES}`));

	// Remaining retries up to MAX_LOOP_RECOVERIES steer and block without aborting.
	for (let retry = 2; retry <= MAX_LOOP_RECOVERIES; retry += 1) {
		const blocked = (await onToolCall({ toolName: "bash", input }, h.ctx)) as HookResult;
		assert.equal(blocked.block, true);
		assert.equal(h.aborted.length, 0);
	}

	// Reaching the cap aborts once and resets state.
	const runaway = (await onToolCall({ toolName: "bash", input }, h.ctx)) as HookResult;
	assert.equal(runaway.block, true);
	assert.match(runaway.reason ?? "", /Runaway tool-call loop/);
	assert.equal(h.aborted.length, 1);
	assert.equal(await onToolCall({ toolName: "bash", input }, h.ctx), undefined);
});

test("nudges on unverified code edit streaks and resets on bash or eval verification", () => {
	const state = createGuardState();

	// Non-code edits and failed edits do not increment editStreak.
	for (let i = 1; i <= 4; i += 1) {
		const md = observeToolResult(state, {
			toolName: "edit",
			input: { path: `docs/note${i}.md`, input: `change ${i}` },
			content: [{ type: "text", text: "ok" }],
			isError: false,
		});
		assert.equal(md.nudge, undefined);
	}
	const failedEdit = observeToolResult(state, {
		toolName: "edit",
		input: { path: "pkg/a.go", input: "bad" },
		content: [{ type: "text", text: "failed" }],
		isError: true,
	});
	assert.equal(failedEdit.nudge, undefined);

	// MULTI_FILE_EDIT_STREAK_LIMIT edits across 3 code files triggers multi-file edit streak nudge.
	const files = ["pkg/a.go", "pkg/b.go", "pkg/c.go"];
	for (let i = 1; i < MULTI_FILE_EDIT_STREAK_LIMIT; i += 1) {
		const res = observeToolResult(state, {
			toolName: i % 2 === 0 ? "write" : "edit",
			input: { path: files[(i - 1) % files.length], content: `v${i}` },
			content: [{ type: "text", text: `ok ${i}` }],
			isError: false,
		});
		assert.equal(res.stop, false);
		assert.equal(res.nudge, undefined);
	}
	const multiNudge = observeToolResult(state, {
		toolName: "edit",
		input: { path: "./pkg/c.go", content: `v${MULTI_FILE_EDIT_STREAK_LIMIT}` },
		content: [{ type: "text", text: `ok ${MULTI_FILE_EDIT_STREAK_LIMIT}` }],
		isError: false,
	});
	assert.equal(multiNudge.stop, false);
	assert.match(multiNudge.nudge ?? "", /12 code edits across 3 file\(s\) without compiling or running tests/);

	// Verification via bash resets the streak.
	const verifyBash = observeToolResult(state, {
		toolName: "bash",
		input: { command: "go test ./pkg/..." },
		content: [{ type: "text", text: "ok" }],
		isError: false,
	});
	assert.equal(verifyBash.nudge, undefined);

	// UNVERIFIED_EDIT_STREAK_LIMIT edits across 2 code files does not trigger at 12, triggers at 16.
	for (let i = 1; i < UNVERIFIED_EDIT_STREAK_LIMIT; i += 1) {
		const res = observeToolResult(state, {
			toolName: "edit",
			input: { path: i % 2 === 0 ? "src/a.ts" : "src/b.ts", content: `s${i}` },
			content: [{ type: "text", text: `ok ${i}` }],
			isError: false,
		});
		assert.equal(res.nudge, undefined);
	}
	const streakNudge = observeToolResult(state, {
		toolName: "edit",
		input: { path: "src/a.ts", content: `s${UNVERIFIED_EDIT_STREAK_LIMIT}` },
		content: [{ type: "text", text: `ok ${UNVERIFIED_EDIT_STREAK_LIMIT}` }],
		isError: false,
	});
	assert.equal(streakNudge.stop, false);
	assert.match(streakNudge.nudge ?? "", /16 code edits across 2 file\(s\) without compiling or running tests/);

	// Verification via eval resets the streak as well.
	observeToolResult(state, {
		toolName: "eval",
		input: { code: "await sh('npm run typecheck')" },
		content: [{ type: "text", text: "ok" }],
		isError: false,
	});
	const postReset = observeToolResult(state, {
		toolName: "edit",
		input: { path: "src/a.ts", content: "s9" },
		content: [{ type: "text", text: "ok 9" }],
		isError: false,
	});
	assert.equal(postReset.nudge, undefined);
});

test("tracks real edit tool @@open inputs across 3 files and fires multi-file edit streak nudge", () => {
	const state = createGuardState();
	const openPrefix = "@" + "@:open ";
	const files = ["pkg/a.go", "pkg/b.go", "pkg/c.go"];
	for (let i = 1; i < MULTI_FILE_EDIT_STREAK_LIMIT; i += 1) {
		const target = files[(i - 1) % files.length];
		const res = observeToolResult(state, {
			toolName: "edit",
			input: { input: `${openPrefix}${target}\n// edit ${i}` },
			content: [{ type: "text", text: `ok ${i}` }],
			isError: false,
		});
		assert.equal(res.stop, false);
		assert.equal(res.nudge, undefined);
	}
	const nudge = observeToolResult(state, {
		toolName: "edit",
		input: { input: `${openPrefix}./pkg/c.go\n// edit ${MULTI_FILE_EDIT_STREAK_LIMIT}` },
		content: [{ type: "text", text: `ok ${MULTI_FILE_EDIT_STREAK_LIMIT}` }],
		isError: false,
	});
	assert.equal(nudge.stop, false);
	assert.match(nudge.nudge ?? "", /12 code edits across 3 file\(s\) without compiling or running tests/);
});

test("iter26-readonly-analyzer-and-which-commands-preserve-read-streak", () => {
	const state = createGuardState();
	const cmds = [
		"which go astcheck golangci-lint",
		"astcheck -dir internal/pkg -shallow | head -60",
		"pycheck -dir src",
		"tscheck -dir src | jq .summary",
		"shcheck -dir scripts",
	];
	for (let i = 0; i < READ_STREAK_DISCOVERY_LIMIT; i += 1) {
		const cmd = `${cmds[i % cmds.length]} # pass-${i}`;
		const res = observeToolResult(state, {
			toolName: "bash",
			input: { command: cmd },
			content: [{ type: "text", text: makeLines(170, `out-${i}`) }],
			isError: false,
		});
		if (i < READ_STREAK_DISCOVERY_LIMIT - 1) {
			assert.equal(res.nudge, undefined);
		} else {
			assert.match(res.nudge ?? "", /18 consecutive read-only calls/);
		}
	}
});

test("untested-multi-file-drift-nudges-even-after-go-build-and-resets-on-go-test", () => {
	const state = createGuardState();
	for (const rel of ["pkg/a.go", "pkg/b.go", "pkg/c.go"]) {
		observeToolResult(state, {
			toolName: "write",
			input: { path: rel, content: "package pkg\n" },
			content: [{ type: "text", text: `wrote ${rel}` }],
			isError: false,
		});
	}
	observeToolResult(state, {
		toolName: "bash",
		input: { command: "go build ./pkg/..." },
		content: [{ type: "text", text: "build ok" }],
		isError: false,
	});
	let sawNudge = false;
	for (let i = 0; i < 52; i += 1) {
		const isEdit = i % 5 === 4;
		const res = observeToolResult(
			state,
			isEdit
				? {
					toolName: "edit",
					input: { path: "pkg/a.go", input: `// step ${i}` },
					content: [{ type: "text", text: `edited ${i}` }],
					isError: false,
				}
				: {
					toolName: "read",
					input: { path: `pkg/other_${i}.go` },
					content: [{ type: "text", text: `line ${i}` }],
					isError: false,
				},
		);
		if (res.nudge?.includes("without running tests or committing")) sawNudge = true;
	}
	assert.equal(sawNudge, true, "expected untested multi-file drift nudge across interleaved go build + read + edit");

	const afterFailingTest = observeToolResult(state, {
		toolName: "bash",
		input: { command: "go test -race ./pkg/..." },
		content: [{ type: "text", text: "--- FAIL: TestRun (0.01s)" }],
		isError: false,
	});
	assert.equal(afterFailingTest.nudge, undefined, "failing test output must not fire post-green commit nudge");

	const afterGreenTest = observeToolResult(state, {
		toolName: "bash",
		input: { command: "go test -race ./pkg/..." },
		content: [{ type: "text", text: "ok pkg 0.12s" }],
		isError: false,
	});
	assert.match(afterGreenTest.nudge ?? "", /Test suite passed across 3 edited files with 0 commits recorded yet/);

	const secondGreenTest = observeToolResult(state, {
		toolName: "bash",
		input: { command: "go test ./pkg/..." },
		content: [{ type: "text", text: "ok pkg 0.05s" }],
		isError: false,
	});
	assert.equal(secondGreenTest.nudge, undefined, "post-green commit nudge must fire at most once");
});

test("headless-main-blocks-writing-task-subagents-while-allowing-readonly-subagents-and-ui-sessions", async () => {
	// Setup
	const headless = createHook("refactor injection", "main");
	headless.ctx.hasUI = false;
	const onHeadlessCall = headless.handlers.get("tool_call") as Handler;

	const ui = createHook("refactor injection", "main");
	ui.ctx.hasUI = true;
	const onUiCall = ui.handlers.get("tool_call") as Handler;

	// Action
	const blockedDefault = (await onHeadlessCall(
		{ toolName: "task", input: { context: "g", tasks: [{ task: "edit mainsearch.go", solutionSpace: "s" }] } },
		headless.ctx,
	)) as HookResult;
	const blockedSonic = (await onHeadlessCall(
		{ toolName: "task", input: { context: "g", tasks: [{ agent: "sonic", task: "edit", solutionSpace: "s" }] } },
		headless.ctx,
	)) as HookResult;
	const allowedReadonly = await onHeadlessCall(
		{
			toolName: "task",
			input: {
				context: "g",
				tasks: [
					{ agent: "scout", task: "inspect", solutionSpace: "s" },
					{ agent: "architect", task: "blueprint", solutionSpace: "s" },
				],
			},
		},
		headless.ctx,
	);
	const allowedUi = await onUiCall(
		{ toolName: "task", input: { context: "g", tasks: [{ task: "edit mainsearch.go", solutionSpace: "s" }] } },
		ui.ctx,
	);

	// Assert
	assert.equal(blockedDefault.block, true);
	assert.match(blockedDefault.reason ?? "", /do not delegate code edits to writing subagents/);
	assert.equal(blockedSonic.block, true);
	assert.equal(allowedReadonly, undefined);
	assert.equal(allowedUi, undefined);
});

test("post-commit-wrapup-nudges-once-after-clean-commit-drift", () => {
	// Setup
	const state = createGuardState();
	observeToolResult(state, {
		toolName: "write",
		input: { path: "pkg/a.go" },
		content: "ok",
		isError: false,
	});
	observeToolResult(state, {
		toolName: "bash",
		input: { command: "git commit -m 'feat: clean'" },
		content: "[main 1234567] feat: clean",
		isError: false,
	});

	// Action
	let nudge: string | undefined;
	for (let i = 1; i <= 12; i++) {
		const res = observeToolResult(state, {
			toolName: "bash",
			input: { command: `git log -n ${i}` },
			content: `commit ${i}`,
			isError: false,
		});
		if (res.nudge) nudge = res.nudge;
	}
	const afterNudge = observeToolResult(state, {
		toolName: "bash",
		input: { command: "git status --short" },
		content: "",
		isError: false,
	});

	// Assert
	assert.match(nudge ?? "", /since your commit without editing new files/);
	assert.equal(afterNudge.nudge, undefined);
});
