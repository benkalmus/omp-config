import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import goQualityGate, {
	evaluateCombinedRefactorDelta,
	evaluateDiffReport,
	extractScopedAddPaths,
	isGitCommitCommand,
	parseGateMode,
	resolveTargetDir,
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
	const growthFindings = evaluateCombinedRefactorDelta([{ pkg: "internal/types", diff: growthOnly }]);
	assert.equal(growthFindings.length, 2);
	assert.equal(shouldBlock("advisory", growthFindings), false);
	assert.equal(shouldBlock("strict", growthFindings), false);
	assert.equal(shouldBlock("refactor", growthFindings), true);
	assert.equal(shouldBlock("off", growthFindings), false);

	// Cross-package subtraction: +30 in shared pkg offset by -35 in caller pkg passes refactor mode
	const sharedPkg = emptyDiff();
	sharedPkg.delta.production_lines = 30;
	sharedPkg.delta.total_cognitive = 6;
	const callerPkg = emptyDiff();
	callerPkg.delta.production_lines = -35;
	callerPkg.delta.total_cognitive = -12;
	const combinedFindings = evaluateCombinedRefactorDelta([
		{ pkg: "pkg/shared", diff: sharedPkg },
		{ pkg: "pkg/caller", diff: callerPkg },
	]);
	assert.equal(combinedFindings.length, 0);
	assert.equal(shouldBlock("refactor", combinedFindings), false);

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
	const repoDir = mkdtempSync(join(tmpdir(), "go-gate-main-"));
	mkdirSync(join(repoDir, "internal/types"), { recursive: true });
	const notes: string[] = [];
	const ctx = {
		cwd: repoDir,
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
	rmSync(repoDir, { recursive: true, force: true });
});

test("resolves repo root for git -C, leading cd, and subdirectory cwd", async () => {
	assert.equal(resolveTargetDir("bash", { command: "git -C ../other commit -m 'x'" }, "/tmp/base/sub"), "/tmp/base/other");
	assert.equal(resolveTargetDir("bash", { command: "cd worktree && git commit -m 'x'" }, "/tmp/base"), "/tmp/base/worktree");
	assert.deepEqual(extractScopedAddPaths("bash", { command: "git add pkg/a/foo.go && git commit -m 'x'" }), ["pkg/a/foo.go"]);
	assert.equal(extractScopedAddPaths("bash", { command: "git add -A && git commit -m 'x'" }), null);

	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
	const execLog: Array<{ cmd: string; args: string[]; cwd: string }> = [];
	const badDiff = emptyDiff();
	badDiff.delta.hotspot_count = 1;

	const otherRepo = realpathSync(mkdtempSync(join(tmpdir(), "go-gate-other-")));
	const mainRepo = realpathSync(mkdtempSync(join(tmpdir(), "go-gate-repo-")));
	mkdirSync(join(otherRepo, "pkg/a"), { recursive: true });
	mkdirSync(join(mainRepo, "pkg/a"), { recursive: true });
	mkdirSync(join(mainRepo, "internal/sub"), { recursive: true });

	const fakePi = {
		registerCommand() {},
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
			handlers.set(name, fn);
		},
		async exec(cmd: string, args: string[], opts?: { cwd?: string }) {
			const cwd = opts?.cwd ?? "";
			execLog.push({ cmd, args, cwd });
			if (cmd === "git" && args[0] === "rev-parse") {
				if (cwd === otherRepo) return { code: 0, stdout: `${otherRepo}\n` };
				if (cwd === join(mainRepo, "internal/sub")) return { code: 0, stdout: `${mainRepo}\n` };
				return { code: 1, stdout: "" };
			}
			if (cmd === "git" && args[0] === "diff" && args[1] === "--cached") {
				return { code: 0, stdout: "pkg/a/a.go\n" };
			}
			if (cmd === "astcheck") {
				return { code: 0, stdout: JSON.stringify(badDiff) };
			}
			return { code: 1, stdout: "" };
		},
	};

	goQualityGate(fakePi as never);
	const toolCall = handlers.get("tool_call")!;
	const ui = { notify() {} };

	// git -C <other-repo> checks otherRepo instead of ctx.cwd
	const cBlock = (await toolCall(
		{ toolName: "bash", input: { command: `git -C ${otherRepo} commit -m 'x'` } },
		{ cwd: "/tmp/unrelated", ui },
	)) as { block?: boolean; reason?: string };
	assert.equal(cBlock?.block, true);
	const cAst = execLog.find(e => e.cmd === "astcheck");
	assert.equal(cAst?.cwd, otherRepo);
	assert.equal(cAst?.args[1], join(otherRepo, "pkg/a"));

	// Subdirectory ctx.cwd resolves repo root via git rev-parse --show-toplevel
	execLog.length = 0;
	const subBlock = (await toolCall(
		{ toolName: "bash", input: { command: "git commit -m 'x'" } },
		{ cwd: join(mainRepo, "internal/sub"), ui },
	)) as { block?: boolean; reason?: string };
	assert.equal(subBlock?.block, true);
	const subAst = execLog.find(e => e.cmd === "astcheck");
	assert.equal(subAst?.cwd, mainRepo);
	assert.equal(subAst?.args[1], join(mainRepo, "pkg/a"));

	rmSync(otherRepo, { recursive: true, force: true });
	rmSync(mainRepo, { recursive: true, force: true });
});

test("scopes chained git add <file> && git commit, skips deleted packages, and blocks on astcheck failure in strict mode", async () => {
	const repoDir = realpathSync(mkdtempSync(join(tmpdir(), "go-gate-scoped-")));
	mkdirSync(join(repoDir, "pkg/a"), { recursive: true });
	mkdirSync(join(repoDir, "pkg/b"), { recursive: true });
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
	const scannedDirs: string[] = [];
	let failAstcheck = false;

	const fakePi = {
		registerCommand() {},
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
			handlers.set(name, fn);
		},
		async exec(cmd: string, args: string[]) {
			if (cmd === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${repoDir}\n` };
			if (cmd === "git" && args[0] === "diff") return { code: 0, stdout: "" };
			if (cmd === "git" && args[0] === "status") {
				return { code: 0, stdout: " M pkg/a/clean.go\n M pkg/b/unrelated_dirty.go\n D pkg/gone/a.go\n" };
			}
			if (cmd === "astcheck") {
				scannedDirs.push(args[1]);
				if (args[1].endsWith("/pkg/gone")) return { code: 1, stdout: "", stderr: "no such file or directory" };
				if (failAstcheck) return { code: 1, stdout: "", stderr: "astcheck binary error" };
				return { code: 0, stdout: JSON.stringify(emptyDiff()) };
			}
			return { code: 1, stdout: "" };
		},
	};

	goQualityGate(fakePi as never);
	const toolCall = handlers.get("tool_call")!;
	const ctx = { cwd: repoDir, ui: { notify() {} } };

	// Scoped git add only scans pkg/a and ignores unrelated dirty pkg/b
	const okRes = await toolCall({ toolName: "bash", input: { command: "git add pkg/a/clean.go && git commit -m 'x'" } }, ctx);
	assert.equal(okRes, undefined);
	assert.deepEqual(scannedDirs, [join(repoDir, "pkg/a")]);

	// Deleting a whole package (D pkg/gone/a.go) skips missing dir instead of failing astcheck
	scannedDirs.length = 0;
	const delRes = await toolCall({ toolName: "bash", input: { command: "git add -A && git commit -m 'rm pkg/gone'" } }, ctx);
	assert.equal(delRes, undefined);
	assert.deepEqual(scannedDirs, [join(repoDir, "pkg/a"), join(repoDir, "pkg/b")]);

	// Failed astcheck on an existing package in strict mode produces a blocking universal finding
	failAstcheck = true;
	const failRes = (await toolCall({ toolName: "bash", input: { command: "git add pkg/a/clean.go && git commit -m 'x'" } }, ctx)) as {
		block?: boolean;
		reason?: string;
	};
	assert.equal(failRes?.block, true);
	assert.match(failRes?.reason ?? "", /astcheck failed \(astcheck binary error\)/);

	rmSync(repoDir, { recursive: true, force: true });
});

test("scoped git add does not fail open when ctx.cwd goes through a symlink", async () => {
	const base = mkdtempSync(join(tmpdir(), "go-gate-sym-"));
	const realRepo = realpathSync(base) + "/real-repo";
	const linkRepo = join(base, "link-repo");
	mkdirSync(join(realRepo, "pkg/a"), { recursive: true });
	symlinkSync(realRepo, linkRepo);

	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
	const scannedDirs: string[] = [];
	const badDiff = emptyDiff();
	badDiff.delta.hotspot_count = 1;

	const fakePi = {
		registerCommand() {},
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
			handlers.set(name, fn);
		},
		async exec(cmd: string, args: string[]) {
			// Mimics macOS /tmp -> /private/tmp: git rev-parse returns realRepo while ctx.cwd is linkRepo
			if (cmd === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${realRepo}\n` };
			if (cmd === "git" && args[0] === "diff") return { code: 0, stdout: "" };
			if (cmd === "git" && args[0] === "status") return { code: 0, stdout: " M pkg/a/foo.go\n" };
			if (cmd === "astcheck") {
				scannedDirs.push(args[1]);
				return { code: 0, stdout: JSON.stringify(badDiff) };
			}
			return { code: 1, stdout: "" };
		},
	};

	goQualityGate(fakePi as never);
	const toolCall = handlers.get("tool_call")!;
	const res = (await toolCall(
		{ toolName: "bash", input: { command: "git add pkg/a/foo.go && git commit -m 'x'" } },
		{ cwd: linkRepo, ui: { notify() {} } },
	)) as { block?: boolean; reason?: string };

	assert.equal(res?.block, true);
	assert.deepEqual(scannedDirs, [join(realRepo, "pkg/a")]);
	rmSync(base, { recursive: true, force: true });
});
