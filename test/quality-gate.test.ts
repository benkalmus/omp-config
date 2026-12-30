import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import qualityGate, {
	extractScopedAddPaths,
	resolveTargetDir,
	usesStagedIndex,
	isGitCommitCommand,
} from "../omp/.omp/agent/hooks/post/quality-gate.ts";
import {
	astReport,
	initRepo,
	makePi,
	stageRepoFile,
	writeRepoFile,
} from "./quality-test-support.ts";

function stagedBadReport(file: string) {
	return astReport({
		nolints: [{ file, line: 1, text: "//nolint:revive" }],
	});
}

function baseOrCurrent(args: string[], current: Record<string, unknown>) {
	const dir = args[1] ?? "";
	if (dir.includes("quality-rev-")) {
		return { code: 0, stdout: JSON.stringify(astReport()), stderr: "" };
	}
	return { code: 0, stdout: JSON.stringify(current), stderr: "" };
}

test("detects commit commands and staged-index usage", () => {
	assert.equal(isGitCommitCommand("bash", { command: "git commit -m 'msg'" }), true);
	assert.equal(isGitCommitCommand("bash", { command: "git -C repo commit --amend" }), true);
	assert.equal(isGitCommitCommand("eval", { code: "await d.commit('feat: x')" }), true);
	assert.equal(isGitCommitCommand("bash", { command: "git status --short" }), false);
	assert.equal(isGitCommitCommand("read", { path: "main.go" }), false);
	assert.equal(usesStagedIndex("bash", { command: "git commit -m 'msg'" }), true);
	assert.equal(usesStagedIndex("bash", { command: "git add foo.go && git commit -m 'msg'" }), false);
	assert.equal(usesStagedIndex("bash", { command: "git commit -am 'msg'" }), false);
});

test("wires /gate command, advisory warnings, strict/refactor blocks, and mode off", async () => {
	const repo = initRepo({ "internal/types/facet.go": "package types\n" });
	try {
		stageRepoFile(repo, "internal/types/facet.go", "package types\n// changed\n");
		const current = stagedBadReport("internal/types/facet.go");
		const astDirs: string[] = [];
		const { pi, handlers, commands, calls } = makePi({
			astcheck(args) {
				astDirs.push(args[1] ?? "");
				return baseOrCurrent(args, current);
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const toolResult = handlers.get("tool_result")!;
		const gateCmd = commands.get("gate")!;
		const repoDir = repo;
		const notes: string[] = [];
		const ctx = { cwd: repoDir, ui: { notify: (m: string) => notes.push(m) } };

		const strictBlock = (await toolCall({ toolName: "bash", input: { command: "git commit -m 'x'" } }, ctx)) as {
			block?: boolean;
			reason?: string;
		};
		assert.equal(strictBlock?.block, true);
		assert.match(strictBlock?.reason ?? "", /Blocked git commit in "strict" mode/);
		assert.match(strictBlock?.reason ?? "", /\+1 new suppression directive/);
		assert.ok(astDirs.some(dir => dir.includes("quality-rev-")));
		assert.ok(astDirs.some(dir => dir.includes("quality-index-")));
		assert.ok(calls.filter(c => c.cmd === "astcheck").every(c => !c.args.includes("-staged")));

		await gateCmd("advisory", ctx);
		const advBlock = await toolCall({ toolName: "bash", input: { command: "git commit -m 'x'" } }, ctx);
		assert.equal(advBlock, undefined);
		const advRes = (await toolResult({ toolName: "bash", input: { command: "git commit -m 'x'" } }, ctx)) as {
			additionalContext?: string;
		};
		assert.match(advRes?.additionalContext ?? "", /Advisory findings \(mode=advisory\)/);
		assert.match(advRes?.additionalContext ?? "", /\+1 new suppression directive/);

		await gateCmd("off", ctx);
		assert.equal(await toolCall({ toolName: "bash", input: { command: "git commit -m 'x'" } }, ctx), undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("resolves repo root for git -C, leading cd, and subdirectory cwd", async () => {
	assert.equal(resolveTargetDir("bash", { command: "git -C ../other commit -m 'x'" }, "/tmp/base/sub"), "/tmp/base/other");
	assert.equal(resolveTargetDir("bash", { command: "cd worktree && git commit -m 'x'" }, "/tmp/base"), "/tmp/base/worktree");
	assert.equal(resolveTargetDir("bash", { command: "git commit -m 'x' && git -C /other push" }, "/tmp/base"), "/tmp/base");
	assert.equal(resolveTargetDir("bash", { command: "git -C /a status && git -C /b commit -m 'x'" }, "/tmp/base"), "/b");
	assert.deepEqual(extractScopedAddPaths("bash", { command: "git add pkg/a/foo.go && git commit -m 'x'" }), ["pkg/a/foo.go"]);
	assert.equal(extractScopedAddPaths("bash", { command: "git add -A && git commit -m 'x'" }), null);
	assert.equal(extractScopedAddPaths("bash", { command: "P=pkg/a && git add $P/foo.go && git commit -m 'x'" }), null);
	assert.equal(extractScopedAddPaths("bash", { command: "git add pkg/{a,b}.go && git commit -m 'x'" }), null);

	const otherRepo = initRepo({ "pkg/a/a.go": "package a\n" });
	const mainRepo = initRepo({ "pkg/a/a.go": "package a\n", "internal/sub/keep.txt": "x\n" });
	try {
		stageRepoFile(otherRepo, "pkg/a/a.go", "package a\n// staged\n");
		stageRepoFile(mainRepo, "pkg/a/a.go", "package a\n// staged\n");
		const { pi, handlers, calls } = makePi({
			astcheck(args) {
				return baseOrCurrent(args, stagedBadReport("a.go"));
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const ui = { notify() {} };

		calls.length = 0;
		const cBlock = (await toolCall(
			{ toolName: "bash", input: { command: `git -C ${otherRepo} commit -m 'x'` } },
			{ cwd: "/tmp", hasUI: false, ui },
		)) as { block?: boolean; reason?: string };
		assert.equal(cBlock?.block, true);
		assert.match(cBlock?.reason ?? "", /pkg\/a: \+1 new suppression directive/);
		assert.match(cBlock?.reason ?? "", /Fix the findings above and retry git commit\./);
		assert.doesNotMatch(cBlock?.reason ?? "", /\/gate advisory/);

		const uiBlock = (await toolCall(
			{ toolName: "bash", input: { command: `git -C ${otherRepo} commit -m 'x'` } },
			{ cwd: "/tmp", hasUI: true, ui },
		)) as { block?: boolean; reason?: string };
		assert.equal(uiBlock?.block, true);
		assert.match(uiBlock?.reason ?? "", /\/gate advisory/);
		assert.ok(calls.some(call => call.cmd === "git" && call.cwd === otherRepo));
		assert.ok(calls.every(call => call.cmd !== "git" || !call.cwd.includes("quality-harness-") || call.cwd === otherRepo));

		calls.length = 0;
		const subBlock = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'x'" } },
			{ cwd: join(mainRepo, "internal/sub"), ui },
		)) as { block?: boolean; reason?: string };
		assert.equal(subBlock?.block, true);
		assert.match(subBlock?.reason ?? "", /pkg\/a: \+1 new suppression directive/);
		assert.ok(calls.some(call => call.cmd === "git" && call.cwd === mainRepo));
	} finally {
		rmSync(otherRepo, { recursive: true, force: true });
		rmSync(mainRepo, { recursive: true, force: true });
	}
});

test("scopes chained git add, skips deleted packages, and blocks astcheck failures", async () => {
	const repo = initRepo({
		"pkg/a/clean.go": "package a\n",
		"pkg/b/unrelated.go": "package b\n",
		"pkg/gone/a.go": "package gone\n",
	});
	try {
		writeRepoFile(repo, "pkg/a/clean.go", "package a\n// dirty\n");
		writeRepoFile(repo, "pkg/b/unrelated.go", "package b\n// dirty\n");
		rmSync(join(repo, "pkg/gone"), { recursive: true, force: true });

		let failAstcheck = false;
		const scannedDirs: string[] = [];
		const { pi, handlers } = makePi({
			astcheck(args) {
				scannedDirs.push(args[1] ?? "");
				if (failAstcheck) {
					return { code: 1, stdout: "", stderr: "astcheck binary error" };
				}
				return baseOrCurrent(args, astReport());
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const ctx = { cwd: repo, ui: { notify() {} } };

		const okRes = await toolCall(
			{ toolName: "bash", input: { command: "git add pkg/a/clean.go && git commit -m 'x'" } },
			ctx,
		);
		assert.equal(okRes, undefined);
		assert.equal(scannedDirs.length, 2);
		assert.ok(scannedDirs.every(dir => dir.endsWith("/pkg/a")));

		scannedDirs.length = 0;
		const delRes = await toolCall(
			{ toolName: "bash", input: { command: "git add -A && git commit -m 'rm pkg/gone'" } },
			ctx,
		);
		assert.equal(delRes, undefined);
		const units = new Set(scannedDirs.map(dir => dir.split("/").slice(-2).join("/")));
		assert.deepEqual([...units].sort(), ["pkg/a", "pkg/b"]);

		failAstcheck = true;
		scannedDirs.length = 0;
		const failRes = (await toolCall(
			{ toolName: "bash", input: { command: "git add pkg/a/clean.go && git commit -m 'x'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(failRes?.block, true);
		assert.match(failRes?.reason ?? "", /astcheck failed \(astcheck binary error; command=astcheck analyze exit=1\)/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("scoped git add does not fail open when ctx.cwd goes through a symlink", async () => {
	const realRepo = initRepo({ "pkg/a/foo.go": "package a\n" });
	const linkBase = mkdtempSync(join(tmpdir(), "quality-symlink-"));
	const linkRepo = join(linkBase, "link-repo");
	symlinkSync(realRepo, linkRepo);
	try {
		writeRepoFile(realRepo, "pkg/a/foo.go", "package a\n//nolint:gocyclo\nfunc F() {}\n");
		const { pi, handlers } = makePi({
			astcheck(args) {
				return baseOrCurrent(args, stagedBadReport("a.go"));
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const res = (await toolCall(
			{ toolName: "bash", input: { command: "git add pkg/a/foo.go && git commit -m 'x'" } },
			{ cwd: linkRepo, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(res?.block, true);
		assert.match(res?.reason ?? "", /pkg\/a: \+1 new suppression directive/);
	} finally {
		rmSync(linkBase, { recursive: true, force: true });
		rmSync(realRepo, { recursive: true, force: true });
	}
});

test("blocks when the base snapshot cannot be created", async () => {
	const repo = initRepo({});
	try {
		stageRepoFile(repo, "pkg/a/foo.go", "package a\n");
		let astcheckCalls = 0;
		const { pi, handlers } = makePi({
			astcheck() {
				astcheckCalls++;
				return { code: 0, stdout: JSON.stringify(astReport()), stderr: "" };
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const res = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'x'" } },
			{ cwd: repo, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(res?.block, true);
		assert.match(res?.reason ?? "", /snapshot failed \(invalid base revision "HEAD"\)/);
		assert.equal(astcheckCalls, 0);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("honors OMP_GO_GATE_MODE fallback and prefers OMP_GATE_MODE", async () => {
	const prevGate = process.env.OMP_GATE_MODE;
	const prevGoGate = process.env.OMP_GO_GATE_MODE;
	try {
		delete process.env.OMP_GATE_MODE;
		process.env.OMP_GO_GATE_MODE = "advisory";
		const notices: string[] = [];
		const { pi, commands } = makePi({});
		qualityGate(pi as never);
		await commands.get("gate")!("status", {
			cwd: process.cwd(),
			ui: { notify: (msg: string) => notices.push(msg) },
		});
		assert.match(notices[0] ?? "", /mode=advisory/);

		process.env.OMP_GATE_MODE = "refactor";
		const notices2: string[] = [];
		const second = makePi({});
		qualityGate(second.pi as never);
		await second.commands.get("gate")!("status", {
			cwd: process.cwd(),
			ui: { notify: (msg: string) => notices2.push(msg) },
		});
		assert.match(notices2[0] ?? "", /mode=refactor/);
	} finally {
		if (prevGate === undefined) delete process.env.OMP_GATE_MODE;
		else process.env.OMP_GATE_MODE = prevGate;
		if (prevGoGate === undefined) delete process.env.OMP_GO_GATE_MODE;
		else process.env.OMP_GO_GATE_MODE = prevGoGate;
	}
});

test("blocks when git diff or git status fails instead of failing open", async () => {
	const cases = [
		{
			name: "plain-commit-diff-fails",
			command: "git commit -m 'x'",
			failSubcmd: "diff",
			wantMsg: /git diff failed \(fatal: bad index\)/,
		},
		{
			name: "commit-all-status-fails",
			command: "git commit -a -m 'x'",
			failSubcmd: "status",
			wantMsg: /git status failed \(fatal: bad index\)/,
		},
		{
			name: "scoped-add-diff-fails",
			command: "git add pkg/a/foo.go && git commit -m 'x'",
			failSubcmd: "diff",
			wantMsg: /git diff failed \(fatal: bad index\)/,
		},
		{
			name: "scoped-add-status-fails",
			command: "git add pkg/a/foo.go && git commit -m 'x'",
			failSubcmd: "status",
			wantMsg: /git status failed \(fatal: bad index\)/,
		},
	];

	for (const tc of cases) {
		const repo = initRepo({ "pkg/a/foo.go": "package a\n" });
		try {
			const { pi, handlers } = makePi({
				exec(cmd, args) {
					if (cmd === "git" && args[0] === "rev-parse") {
						return { code: 0, stdout: `${repo}\n`, stderr: "" };
					}
					if (cmd === "git" && args[0] === tc.failSubcmd) {
						return { code: 128, stdout: "", stderr: "fatal: bad index" };
					}
					if (cmd === "git" && (args[0] === "diff" || args[0] === "status")) {
						return { code: 0, stdout: "", stderr: "" };
					}
					throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
				},
			});
			qualityGate(pi as never);
			const toolCall = handlers.get("tool_call")!;
			const res = (await toolCall(
				{ toolName: "bash", input: { command: tc.command } },
				{ cwd: repo, ui: { notify() {} } },
			)) as { block?: boolean; reason?: string };
			assert.equal(res?.block, true, tc.name);
			assert.match(res?.reason ?? "", tc.wantMsg, tc.name);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	}
});

test("blocks chained git add with non-leading cd or shell variable expansion", async () => {
	const cases = [
		{ name: "non-leading-cd", command: "set -e; cd pkg/a && git add a.go && git commit -m 'x'" },
		{ name: "shell-var-expansion", command: "P=pkg/a && git add $P/a.go && git commit -m 'x'" },
	];
	for (const tc of cases) {
		const repo = initRepo({ "a.go": "package root\n", "pkg/a/a.go": "package a\n" });
		try {
			writeRepoFile(repo, "pkg/a/a.go", "package a\n//nolint:gocyclo\nfunc F() {}\n");
			const { pi, handlers } = makePi({
				astcheck(args) {
					const dir = args[1] ?? "";
					if (dir.includes("quality-rev-")) {
						return { code: 0, stdout: JSON.stringify(astReport()), stderr: "" };
					}
					return {
						code: 0,
						stdout: JSON.stringify(astReport({ nolints: [{ file: "a.go", line: 2, text: "//nolint:gocyclo" }] })),
						stderr: "",
					};
				},
			});
			qualityGate(pi as never);
			const toolCall = handlers.get("tool_call")!;
			const res = (await toolCall(
				{ toolName: "bash", input: { command: tc.command } },
				{ cwd: repo, hasUI: false, ui: { notify() {} } },
			)) as { block?: boolean; reason?: string };
			assert.equal(res?.block, true, tc.name);
			assert.match(res?.reason ?? "", /pkg\/a: \+1 new suppression directive/, tc.name);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	}
});

test("pauses once on removed or edited test cases (including deleted test files) and allows retry", async () => {
	const before = `package a\nimport "testing"\nfunc TestKeep(t *testing.T) {}\nfunc TestDrop(t *testing.T) {}\n`;
	const after = `package a\nimport "testing"\nfunc TestKeep(t *testing.T) { _ = 1 }\n`;
	const repo = initRepo({ "pkg/a/a_test.go": before });
	try {
		stageRepoFile(repo, "pkg/a/a_test.go", after);
		const { pi, handlers } = makePi({
			astcheck: () => ({ code: 0, stdout: JSON.stringify(astReport()), stderr: "" }),
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;

		const first = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(first?.block, true);
		assert.match(first?.reason ?? "", /Test-case change check \(one-shot confirmation\): removed \(1\): TestDrop; edited \(1\): TestKeep/);

		// A further edit to the same test changes the signature and pauses again.
		stageRepoFile(repo, "pkg/a/a_test.go", `package a\nimport "testing"\nfunc TestKeep(t *testing.T) { _ = 2 }\n`);
		const secondEdit = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(secondEdit?.block, true);

		// Identical retry passes through (no deadlock).
		const retry = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(retry, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}

	// Deleting an entire tracked test file is caught on git commit, while unrelated dirty test files are ignored by scoped git add.
	const delRepo = initRepo({
		"pkg/a/a.go": "package a\n",
		"pkg/a/a_test.go": before,
		"pkg/b/b_test.go": before,
	});
	try {
		writeRepoFile(delRepo, "pkg/a/a.go", "package a\nfunc F() {}\n");
		writeRepoFile(delRepo, "pkg/b/b_test.go", "package b\n"); // unrelated dirty test file
		const { pi, handlers } = makePi({
			astcheck: () => ({ code: 0, stdout: JSON.stringify(astReport()), stderr: "" }),
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;

		// Scoped git add pkg/a/a.go must NOT pause on unrelated dirty pkg/b/b_test.go.
		const scopedRes = await toolCall(
			{ toolName: "bash", input: { command: "git add pkg/a/a.go && git commit -m 'only a'" } },
			{ cwd: delRepo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(scopedRes, undefined);

		// Deleting pkg/a/a_test.go via git rm must pause with both removed test names.
		execFileSync("git", ["rm", "-q", "pkg/a/a_test.go"], { cwd: delRepo });
		const delRes = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'drop test file'" } },
			{ cwd: delRepo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(delRes?.block, true);
		assert.match(delRes?.reason ?? "", /removed \(2\): TestDrop, TestKeep/);
	} finally {
		rmSync(delRepo, { recursive: true, force: true });
	}
});
