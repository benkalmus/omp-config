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

interface TextBlock {
	type: string;
	text?: string;
}

interface TestEvent {
	toolName: string;
	input: unknown;
	content: TextBlock[];
	isError: boolean;
}

interface TestContext {
	sessionManager: { getSessionId(): string };
	hasUI: boolean;
	ui: { notify(message: string, kind?: string): void };
	abort(): void;
}

interface HookResult {
	content: TextBlock[];
	isError: boolean;
	additionalContext: string;
}

type ToolResultHandler = (event: TestEvent, ctx: TestContext) => Promise<HookResult | undefined> | HookResult | undefined;

test("same call and result stops at IDENTICAL_CALL_LIMIT", () => {
	const state = createGuardState();
	const observation = {
		toolName: "bash",
		input: { command: "find ~/.local/share/Steam/steamapps/compatdata -type f" },
		content: [{ type: "text", text: "(no output, exit code 0)" }],
		isError: false,
	};

	for (let i = 1; i < IDENTICAL_CALL_LIMIT; i += 1) {
		assert.equal(observeToolResult(state, observation).stop, false);
	}
	const decision = observeToolResult(state, observation);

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
	assert.match(decision.notice ?? "", new RegExp(`same result ${UNCHANGED_RESULT_LIMIT} consecutive times`));
});

test("a changed result resets the unchanged-result chain", () => {
	const state = createGuardState();
	const run = (command: string, text: string) =>
		observeToolResult(state, {
			toolName: "bash",
			input: { command },
			content: [{ type: "text", text }],
			isError: false,
		});

	for (let i = 1; i < UNCHANGED_RESULT_LIMIT; i += 1) {
		assert.equal(run(`find pre-${i}`, "(no output, exit code 0)").stop, false);
	}
	assert.equal(run("find break", "unexpected output").stop, false);
	for (let i = 1; i < UNCHANGED_RESULT_LIMIT; i += 1) {
		assert.equal(run(`find post-${i}`, "(no output, exit code 0)").stop, false);
	}
	assert.equal(run("find trigger", "(no output, exit code 0)").stop, true);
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


test("session reset clears counts", () => {
	const state = createGuardState();
	const observation = {
		toolName: "bash",
		input: { command: "ls" },
		content: [{ type: "text", text: "same" }],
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

test("hook steers, blocks an identical retry, then stops the turn when it repeats", async () => {
	const handlers = new Map<string, (event: unknown, ctx: TestContext) => Promise<unknown> | unknown>();
	const pi = {
		on(name: string, handler: (event: unknown, ctx: TestContext) => Promise<unknown> | unknown) {
			handlers.set(name, handler);
		},
	};
	// The hook factory only needs pi.on; this test double omits the rest of ExtensionAPI.
	const extensionApi = pi as unknown as ExtensionAPI;
	toolLoopGuard(extensionApi);
	const onToolResult = handlers.get("tool_result") as ToolResultHandler;
	const onToolCall = handlers.get("tool_call")!;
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
	const event: TestEvent = {
		toolName: "bash",
		input: { command: "find /tmp -name '*.sock'" },
		content: emptyResult,
		isError: false,
	};

	for (let i = 1; i < IDENTICAL_CALL_LIMIT; i += 1) {
		assert.equal(await onToolResult(event, ctx), undefined);
		assert.deepEqual(aborted, []);
	}
	const result = await onToolResult(event, ctx);
	assert.ok(result);

	// Model stays alive (no abort) and receives steering error.
	assert.deepEqual(aborted, []);
	assert.equal(result.isError, true);
	assert.match(result.additionalContext, /\[tool-loop-guard\]/);
	assert.match(result.content.at(-1)?.text ?? "", /Repeating it will stop the turn/);
	assert.equal(notices.length, 1);
	assert.equal(notices[0][1], "warning");

	// First identical retry is blocked with guidance and one more chance to switch.
	const blocked = (await onToolCall({ toolName: "bash", input: { command: "find /tmp -name '*.sock'" } }, ctx)) as { block?: boolean; reason?: string };
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /Blocked another identical/);
	assert.deepEqual(aborted, []);

	// A second identical retry ignores the steer, so the guard stops the turn.
	const stopped = (await onToolCall({ toolName: "bash", input: { command: "find /tmp -name '*.sock'" } }, ctx)) as { block?: boolean; reason?: string };
	assert.equal(stopped?.block, true);
	assert.match(stopped?.reason ?? "", /Stopped the turn/);
	assert.deepEqual(aborted, ["aborted"]);
	assert.equal(notices.length, 2);
	assert.equal(notices[1][1], "error");

	// The block holds for the stopped call; switching arguments clears it.
	const resumed = await onToolCall({ toolName: "bash", input: { command: "ls /tmp" } }, ctx);
	assert.equal(resumed, undefined);
});
