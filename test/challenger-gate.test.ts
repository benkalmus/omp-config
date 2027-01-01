import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import challengerGate, {
	isChallengerTaskCall,
	isMutatingToolCall,
} from "../omp/.omp/agent/hooks/post/challenger-gate.ts";

test("detects mutating tool calls across edit, write, bash, and eval", () => {
	assert.equal(isMutatingToolCall("edit", {}), true);
	assert.equal(isMutatingToolCall("write", {}), true);
	assert.equal(isMutatingToolCall("ast_edit", {}), true);
	assert.equal(isMutatingToolCall("bash", { command: "sed -i '' 's/a/b/' foo.go" }), true);
	assert.equal(isMutatingToolCall("bash", { command: "cat <<'EOF' > file.go" }), true);
	assert.equal(isMutatingToolCall("bash", { command: "printf 'x' > file.go" }), true);
	assert.equal(isMutatingToolCall("bash", { command: "python3 -c \"Path('file.go').write_text('x')\"" }), true);
	assert.equal(isMutatingToolCall("bash", { command: "gofmt -w foo.go" }), true);
	assert.equal(isMutatingToolCall("bash", { command: "gofumpt -w foo.go" }), true);
	assert.equal(isMutatingToolCall("eval", { code: "Path('a.go').write_text('x')" }), true);
	assert.equal(isMutatingToolCall("lsp", { action: "rename", new_name: "Bar" }), true);
	assert.equal(isMutatingToolCall("lsp", { action: "hover" }), false);
	assert.equal(isMutatingToolCall("read", { path: "foo.go" }), false);
	assert.equal(isMutatingToolCall("bash", { command: "python3 -c \"open('app.go').read()\"" }), false);
	assert.equal(isMutatingToolCall("bash", { command: "go test -race ./..." }), false);
	assert.equal(isMutatingToolCall("bash", { command: "echo hi > /dev/null" }), false);
	assert.equal(
		isMutatingToolCall("bash", {
			command: "printf '\\nBUILD=%s\\n' \"$?\"\nastcheck -dir pkg -shallow | jq 'select(.cyclomatic > 10)'",
		}),
		false,
	);

	const ruleMd = readFileSync(
		join(import.meta.dirname, "../omp/.omp/agent/rules/bash-no-file-edits.md"),
		"utf8",
	);
	const condLine = ruleMd.split("\n").find(l => l.startsWith("condition:")) ?? "";
	const rawPattern = condLine.replace(/^condition:\s*'/, "").replace(/'$/, "").replace(/''/g, "'");
	const ruleRe = new RegExp(rawPattern);
	assert.equal(ruleRe.test("printf 'x' > file.go"), true);
	assert.equal(
		ruleRe.test(
			"gofmt -w mainsearch.go; printf '\\nFORMAT=%s\\n' \"$?\"\ngo test -race ./pkg\nastcheck -dir pkg | jq 'select(.cyclomatic > 10)'",
		),
		false,
	);
});

test("detects challenger task calls accurately", () => {
	assert.equal(isChallengerTaskCall("task", { tasks: [{ agent: "challenger", task: "review" }] }), true);
	assert.equal(isChallengerTaskCall("task", { tasks: [{ agent: "scout", task: "read" }] }), false);
	assert.equal(isChallengerTaskCall("read", { path: "a.go" }), false);
});

test("blocks mutations when enabled via /challenger on and unlocks after challenger completes", async () => {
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

	challengerGate(pi);

	const ctx = {
		agent: { kind: "main" },
		sessionManager: { getSessionId: () => "sess-1" },
		hasUI: true,
		ui: { notify: (msg: string) => notifications.push(msg) },
	};

	const toolCall = handlers.get("tool_call");
	const toolResult = handlers.get("tool_result");
	const cmd = commands.get("challenger");
	assert.ok(toolCall && toolResult && cmd);

	// Off by default
	assert.equal(await toolCall({ toolName: "edit", input: {} }, ctx), undefined);

	// Enable via /challenger on
	await cmd("on", ctx);
	const blocked = (await toolCall({ toolName: "edit", input: {} }, ctx)) as { block?: boolean; reason?: string };
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /challenger-gate/);

	// Other subagents are never blocked by the primary gate
	const subCtx = { ...ctx, agent: { kind: "sub", name: "task" } };
	assert.equal(await toolCall({ toolName: "edit", input: {} }, subCtx), undefined);

	// Challenger subagent itself is strictly read-only at runtime
	const challengerCtx = { ...ctx, agent: { kind: "sub", name: "challenger" } };
	assert.equal(await toolCall({ toolName: "read", input: {} }, challengerCtx), undefined);
	const disallowed = (await toolCall({ toolName: "bash", input: { command: "ls" } }, challengerCtx)) as {
		block?: boolean;
		reason?: string;
	};
	assert.equal(disallowed?.block, true);
	assert.match(disallowed?.reason ?? "", /strictly read-only/);
	const disallowedLsp = (await toolCall({ toolName: "lsp", input: { action: "rename" } }, challengerCtx)) as {
		block?: boolean;
		reason?: string;
	};
	assert.equal(disallowedLsp?.block, true);

	// Complete challenger task -> unlocks mutations
	await toolResult(
		{ toolName: "task", input: { tasks: [{ agent: "challenger", task: "review" }] }, isError: false },
		ctx,
	);
	assert.equal(await toolCall({ toolName: "edit", input: {} }, ctx), undefined);
});
