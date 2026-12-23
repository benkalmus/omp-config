import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import toolLoopGuard, {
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

test("same call and result stops on the second occurrence", () => {
	const state = createGuardState();
	const observation = {
		toolName: "bash",
		input: { command: "find ~/.local/share/Steam/steamapps/compatdata -type f" },
		content: [{ type: "text", text: "(no output, exit code 0)" }],
		isError: false,
	};

	assert.equal(observeToolResult(state, observation).stop, false);
	const second = observeToolResult(state, observation);

	assert.equal(second.stop, true);
	assert.match(second.notice ?? "", /repeated the same call/);
});

test("different commands with the same empty result stop on the fourth call", () => {
	const state = createGuardState();

	for (let index = 1; index <= 3; index += 1) {
		const decision = observeToolResult(state, {
			toolName: "bash",
			input: { command: `find /tmp -name '*qwen*' -grep-v-${index}` },
			content: emptyResult,
			isError: false,
		});
		assert.equal(decision.stop, false);
	}

	const fourth = observeToolResult(state, {
		toolName: "bash",
		input: { command: "find /tmp -name '*qwen*' -grep-v-4" },
		content: emptyResult,
		isError: false,
	});

	assert.equal(fourth.stop, true);
	assert.match(fourth.notice ?? "", /same result 4 consecutive times/);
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

	assert.equal(run("find a", "(no output, exit code 0)").stop, false);
	assert.equal(run("find b", "(no output, exit code 0)").stop, false);
	assert.equal(run("find c", "unexpected output").stop, false);
	assert.equal(run("find d", "(no output, exit code 0)").stop, false);
	assert.equal(run("find e", "(no output, exit code 0)").stop, false);
	assert.equal(run("find f", "(no output, exit code 0)").stop, false);
});

test("input key order does not hide identical calls", () => {
	const state = createGuardState();
	const first = observeToolResult(state, {
		toolName: "edit",
		input: { path: "README.md", input: "@@:open README.md" },
		content: [{ type: "text", text: "ok" }],
		isError: false,
	});
	const second = observeToolResult(state, {
		toolName: "edit",
		input: { input: "@@:open README.md", path: "README.md" },
		content: [{ type: "text", text: "ok" }],
		isError: false,
	});

	assert.equal(first.stop, false);
	assert.equal(second.stop, true);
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

	observeToolResult(state, observation);
	resetGuardState(state, "session-2");
	const decision = observeToolResult(state, observation);

	assert.equal(decision.stop, false);
});

test("hook aborts the turn and appends a guard notice", async () => {
	const handlers = new Map<string, ToolResultHandler>();
	const pi = {
		on(name: string, handler: ToolResultHandler) {
			if (name === "tool_result") handlers.set(name, handler);
		},
	};
	// The hook factory only needs pi.on; this test double omits the rest of ExtensionAPI.
	const extensionApi = pi as unknown as ExtensionAPI;
	toolLoopGuard(extensionApi);
	const run = handlers.get("tool_result")!;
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

	assert.equal(await run(event, ctx), undefined);
	assert.deepEqual(aborted, []);
	const result = await run(event, ctx);
	assert.ok(result);

	assert.deepEqual(aborted, ["aborted"]);
	assert.equal(result.isError, true);
	assert.match(result.additionalContext, /\[tool-loop-guard\]/);
	assert.match(result.content.at(-1)?.text ?? "", /\[tool-loop-guard\]/);
	assert.equal(notices.length, 1);
	assert.equal(notices[0][1], "warning");
});
