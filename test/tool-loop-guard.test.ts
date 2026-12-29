import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import toolLoopGuard, {
	IDENTICAL_CALL_LIMIT,
	UNCHANGED_RESULT_LIMIT,
	createGuardState,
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
	sessionManager: {
		getSessionId(): string;
	};
	hasUI: boolean;
	ui: { notify(message: string, kind?: string): void };
	abort(): void;
}

interface HookResult {
	content?: TextBlock[];
	isError?: boolean;
	additionalContext?: string;
	block?: boolean;
	reason?: string;
}

type Handler = (event: unknown, ctx: TestContext) => Promise<unknown> | unknown;

function createHook() {
	const handlers = new Map<string, Handler>();
	const pi = {
		on(name: string, handler: Handler) {
			handlers.set(name, handler);
		},
	};
	toolLoopGuard(pi as unknown as ExtensionAPI);
	const aborted: string[] = [];
	const notices: Array<[string, string | undefined]> = [];
	const ctx: TestContext = {
		sessionManager: { getSessionId: () => "session-1" },
		hasUI: true,
		ui: {
			notify(message: string, kind?: string) {
				notices.push([message, kind]);
			},
		},
		abort() {
			aborted.push("aborted");
		},
	};
	return { handlers, aborted, notices, ctx };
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

test("different commands with the same empty result stop at UNCHANGED_RESULT_LIMIT", () => {
	const state = createGuardState();

	for (let index = 1; index < UNCHANGED_RESULT_LIMIT; index += 1) {
		const decision = observeToolResult(state, {
			toolName: "bash",
			input: { command: `find /tmp -name '*qwen*' -grep-v-${index}` },
			content: emptyResult,
			isError: false,
		});
		assert.equal(decision.stop, false);
	}

	const decision = observeToolResult(state, {
		toolName: "bash",
		input: { command: `find /tmp -name '*qwen*' -grep-v-${UNCHANGED_RESULT_LIMIT}` },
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
			input: index % 2 === 1 ? { command: `cat note.txt # ${index}` } : { path: "note.txt" },
			content: noteResult,
			isError: false,
		});
		assert.equal(decision.stop, false);
	}

	const decision = observeToolResult(state, {
		toolName: "bash",
		input: { command: "cat note.txt # final" },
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
			input: { command: `cat note.txt # pass ${index}`, i: `pass ${index}` },
			content: noteResult,
			isError: false,
		});
		assert.equal(decision.stop, false);
	}

	const decision = observeToolResult(state, {
		toolName: "bash",
		input: { command: `cat note.txt # pass ${UNCHANGED_RESULT_LIMIT}`, i: "last pass" },
		content: noteResult,
		isError: false,
	});

	assert.equal(decision.stop, true);
	assert.match(decision.notice ?? "", new RegExp(`same result ${UNCHANGED_RESULT_LIMIT} times`));
});

test("a repeating cycle of distinct tool calls stops at IDENTICAL_CALL_LIMIT", () => {
	const state = createGuardState();
	const cycle = [
		{ toolName: "bash", input: { command: "cat a" }, text: "a" },
		{ toolName: "bash", input: { command: "cat b" }, text: "b" },
		{ toolName: "read", input: { path: "a" }, text: "a-read" },
		{ toolName: "read", input: { path: "b" }, text: "b-read" },
	];

	for (let step = 0; step < (IDENTICAL_CALL_LIMIT - 1) * cycle.length; step += 1) {
		const entry = cycle[step % cycle.length]!;
		const decision = observeToolResult(state, {
			toolName: entry.toolName,
			input: entry.input,
			content: [{ type: "text", text: entry.text }],
			isError: false,
		});
		assert.equal(decision.stop, false);
	}
	const entry = cycle[0]!;
	const decision = observeToolResult(state, {
		toolName: entry.toolName,
		input: entry.input,
		content: [{ type: "text", text: entry.text }],
		isError: false,
	});

	assert.equal(decision.stop, true);
	assert.match(decision.notice ?? "", /repeated the same call/);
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

test("distinct edit and go build cycles do not trip the identical-call limit", () => {
	const state = createGuardState();
	for (let i = 1; i <= IDENTICAL_CALL_LIMIT + 2; i += 1) {
		const editDec = observeToolResult(state, {
			toolName: "edit",
			input: { input: `open a.go\nfind x${i}\nrep y${i}` },
			content: [{ type: "text", text: "ok" }],
			isError: false,
		});
		assert.equal(editDec.stop, false);
		const buildDec = observeToolResult(state, {
			toolName: "bash",
			input: { command: "go build ./..." },
			content: emptyResult,
			isError: false,
		});
		assert.equal(buildDec.stop, false);
	}
});

test("alternating A/B/A/B edits still trip IDENTICAL_CALL_LIMIT", () => {
	const state = createGuardState();
	const editA = { toolName: "edit", input: { input: "open a.go\nfind x\nrep y" }, content: [{ type: "text", text: "ok" }], isError: false };
	const editB = { toolName: "edit", input: { input: "open a.go\nfind y\nrep x" }, content: [{ type: "text", text: "ok" }], isError: false };

	for (let i = 1; i < IDENTICAL_CALL_LIMIT; i += 1) {
		assert.equal(observeToolResult(state, editA).stop, false);
		assert.equal(observeToolResult(state, editB).stop, false);
	}
	assert.equal(observeToolResult(state, editA).stop, true);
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

test("trip steers and blocks exact retry without aborting, and allows different read ranges", async () => {
	const h = createHook();
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const onToolCall = h.handlers.get("tool_call") as Handler;
	const input = { path: "foo.go:1-50", i: "reading" };
	const event: ToolResultEvent = { toolName: "read", input, content: noteResult, isError: false };

	for (let i = 1; i < IDENTICAL_CALL_LIMIT; i += 1) {
		assert.equal(await onToolResult(event, h.ctx), undefined);
	}
	const result = (await onToolResult(event, h.ctx)) as HookResult;

	assert.equal(result.isError, true);
	assert.match(result.additionalContext ?? "", /\[tool-loop-guard\]/);
	assert.deepEqual(h.aborted, []);

	// Exact retry is blocked without calling ctx.abort().
	const blocked = (await onToolCall({ toolName: "read", input: { path: "foo.go:1-50", i: "other" } }, h.ctx)) as HookResult;
	assert.equal(blocked.block, true);
	assert.deepEqual(h.aborted, []);

	// Different line range on the same file is NOT over-blocked.
	const otherRange = await onToolCall({ toolName: "read", input: { path: "foo.go:51-100" } }, h.ctx);
	assert.equal(otherRange, undefined);
});

test("drifting-argument trip blocks matching shape until a distinct edit or operator input", async () => {
	const h = createHook();
	const onToolResult = h.handlers.get("tool_result") as Handler;
	const onToolCall = h.handlers.get("tool_call") as Handler;
	const onInput = h.handlers.get("input") as Handler;

	for (let index = 1; index <= UNCHANGED_RESULT_LIMIT; index += 1) {
		await onToolResult(
			{
				toolName: "bash",
				input: { command: `cat note.txt # pass ${index}`, i: `pass ${index}` },
				content: noteResult,
				isError: false,
			},
			h.ctx,
		);
	}

	const other = await onToolCall({ toolName: "read", input: { path: "note.txt" } }, h.ctx);
	assert.equal(other, undefined);

	const blocked = (await onToolCall(
		{ toolName: "bash", input: { command: "cat note.txt # pass 999", i: "different intent" } },
		h.ctx,
	)) as HookResult;
	assert.equal(blocked.block, true);
	assert.deepEqual(h.aborted, []);

	// A different unblocked successful call clears the block so headless sessions recover.
	await onToolResult(
		{ toolName: "bash", input: { command: "gofmt -w main.go" }, content: emptyResult, isError: false },
		h.ctx,
	);
	const allowedAfterDifferent = await onToolCall(
		{ toolName: "bash", input: { command: "cat note.txt # pass 999" } },
		h.ctx,
	);
	assert.equal(allowedAfterDifferent, undefined);

	// Operator input also resets blocked calls/shapes.
	await onInput({ source: "interactive", text: "new task" }, h.ctx);
	assert.equal(
		await onToolCall({ toolName: "bash", input: { command: "cat note.txt # pass 999" } }, h.ctx),
		undefined,
	);
});

test("guard state is independent between sessions", async () => {
	const first = createHook();
	const second = createHook();
	const onFirstResult = first.handlers.get("tool_result") as Handler;
	const onSecondCall = second.handlers.get("tool_call") as Handler;
	const input = { command: "cat note.txt", i: "checking" };

	for (let i = 1; i <= IDENTICAL_CALL_LIMIT; i += 1) {
		await onFirstResult({ toolName: "bash", input, content: noteResult, isError: false }, first.ctx);
	}

	const allowed = await onSecondCall({ toolName: "bash", input }, second.ctx);
	assert.equal(allowed, undefined);
	assert.deepEqual(first.aborted, []);
	assert.deepEqual(second.aborted, []);
});
