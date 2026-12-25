import assert from "node:assert/strict";
import test from "node:test";
import goQualityGate, {
	evaluateDiffReport,
	isGitCommitCommand,
	parseGateMode,
	shouldBlock,
	usesStagedIndex,
	type AstDiffReport,
} from "../omp/.omp/agent/hooks/post/go-quality-gate.ts";

function emptyDiff(): AstDiffReport {
	return {
		base_rev: "HEAD",
		root_dir: "pkg/foo",
		delta: {
			production_lines: 0,
			total_cognitive: 0,
			total_cyclomatic: 0,
			pass_through_count: 0,
			single_use_struct_count: 0,
			spaced_subtest_count: 0,
			nolint_count: 0,
			test_skip_count: 0,
			dead_unexported_count: 0,
			hotspot_count: 0,
		},
	};
}

test("detects git commit commands across bash and eval", () => {
	assert.equal(isGitCommitCommand("bash", { command: "git commit -m 'msg'" }), true);
	assert.equal(isGitCommitCommand("bash", { command: "git -C repo commit --amend" }), true);
	assert.equal(isGitCommitCommand("eval", { code: "await d.commit('feat: x')" }), true);
	assert.equal(isGitCommitCommand("bash", { command: "git status --short" }), false);
	assert.equal(isGitCommitCommand("read", { path: "main.go" }), false);
	assert.equal(usesStagedIndex("bash", { command: "git commit -m 'msg'" }), true);
	assert.equal(usesStagedIndex("bash", { command: "git add foo.go && git commit -m 'msg'" }), false);
	assert.equal(usesStagedIndex("bash", { command: "git commit -am 'msg'" }), false);
});

test("evaluates universal and refactor findings accurately by mode", () => {
	assert.equal(parseGateMode("REFACTOR"), "refactor");
	assert.equal(parseGateMode("invalid"), null);

	const growthOnly = emptyDiff();
	growthOnly.delta.production_lines = 25;
	growthOnly.delta.total_cognitive = 4;
	const growthFindings = evaluateDiffReport("internal/types", growthOnly);
	assert.equal(growthFindings.length, 2);
	assert.equal(shouldBlock("advisory", growthFindings), false);
	assert.equal(shouldBlock("strict", growthFindings), false);
	assert.equal(shouldBlock("refactor", growthFindings), true);
	assert.equal(shouldBlock("off", growthFindings), false);

	const shortcut = emptyDiff();
	shortcut.delta.hotspot_count = 1;
	shortcut.added_nolints = [{ file: "a.go", line: 10, text: "//nolint:gocyclo" }];
	shortcut.added_dead_unexported = [{ file: "a.go", line: 20, name: "unusedFn" }];
	const shortcutFindings = evaluateDiffReport("internal/types", shortcut);
	assert.equal(shortcutFindings.length, 3);
	assert.equal(shouldBlock("advisory", shortcutFindings), false);
	assert.equal(shouldBlock("strict", shortcutFindings), true);
	assert.equal(shouldBlock("refactor", shortcutFindings), true);
});

test("wires /gate command, advisory warnings, and strict/refactor commit blocks", async () => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
	let gateCmd: ((args: string, ctx: { ui: { notify: (m: string, l: string) => void } }) => Promise<void>) | undefined;
	const diffPayload = emptyDiff();
	diffPayload.delta.production_lines = 12;
	diffPayload.added_nolints = [{ file: "a.go", line: 3, text: "//nolint:revive" }];

	const astcheckCalls: string[][] = [];
	const fakePi = {
		registerCommand(name: string, def: { handler: typeof gateCmd }) {
			if (name === "gate") gateCmd = def.handler;
		},
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
			handlers.set(name, fn);
		},
		async exec(cmd: string, args: string[]) {
			if (cmd === "git" && args[0] === "diff" && args[1] === "--cached") {
				return { code: 0, stdout: "internal/types/facet.go\n" };
			}
			if (cmd === "astcheck") {
				astcheckCalls.push(args);
				return { code: 0, stdout: JSON.stringify(diffPayload) };
			}
			return { code: 1, stdout: "" };
		},
	};

	goQualityGate(fakePi as never);
	const toolCall = handlers.get("tool_call")!;
	const toolResult = handlers.get("tool_result")!;
	const notes: string[] = [];
	const ctx = {
		cwd: "/tmp/repo",
		ui: { notify: (m: string) => notes.push(m) },
	};

	// Default mode is strict: blocks commit on universal finding and passes -staged to astcheck
	const strictBlock = (await toolCall({ toolName: "bash", input: { command: "git commit -m 'x'" } }, ctx)) as {
		block?: boolean;
		reason?: string;
	};
	assert.equal(strictBlock?.block, true);
	assert.match(strictBlock?.reason ?? "", /Blocked git commit in "strict" mode/);
	assert.ok(astcheckCalls.length >= 1 && astcheckCalls.every(args => args.includes("-staged")));

	// Switch to advisory -> does not block, injects warning on tool_result
	await gateCmd!("advisory", ctx);
	const advBlock = await toolCall({ toolName: "bash", input: { command: "git commit -m 'x'" } }, ctx);
	assert.equal(advBlock, undefined);
	const advRes = (await toolResult({ toolName: "bash", input: { command: "git commit -m 'x'" } }, ctx)) as {
		additionalContext?: string;
	};
	assert.match(advRes?.additionalContext ?? "", /Advisory findings \(mode=advisory\)/);
	assert.match(advRes?.additionalContext ?? "", /new \/\/nolint/);

	// Switch to off -> allows commit without warnings
	await gateCmd!("off", ctx);
	assert.equal(await toolCall({ toolName: "bash", input: { command: "git commit -m 'x'" } }, ctx), undefined);
});
