import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import qualityGate, {
	collectUntouchedNamedHotspotFindings,
	dropNestedUnits,
	extractScopedAddPaths,
	isGitCommitCommand,
	maybeBlockAdvisoryReview,
	resolveTargetDir,
	usesStagedIndex,
} from "../omp/.omp/agent/hooks/post/quality-gate.ts";
import { diffReports, emptyQualityReport, makeQualityReport, type FunctionMetric, type RuleFinding } from "../omp/.omp/agent/hooks/lib/quality.ts";
import { goAdapter } from "../omp/.omp/agent/hooks/lib/adapters/go.ts";
import { tsAdapter } from "../omp/.omp/agent/hooks/lib/adapters/ts.ts";
import {
	astReport,
	gitRun,
	initRepo,
	makePi,
	runCommand,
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

test("drops nested units covered by a recursive parent", () => {
	// Define testcases
	const cases = [
		{
			name: "nested-ts-dir-folds-into-parent",
			adapter: tsAdapter,
			relDirs: ["test", "test/tool-loop-guard-real"],
			want: ["test"],
		},
		{
			name: "root-unit-covers-nested-ts-dir",
			adapter: tsAdapter,
			relDirs: [".", "test/deep"],
			want: ["."],
		},
		{
			name: "go-package-dirs-stay-separate",
			adapter: goAdapter,
			relDirs: ["pkg", "pkg/sub"],
			want: ["pkg", "pkg/sub"],
		},
	];

	for (const item of cases) {
		// Action
		const units = item.relDirs.map(relDir => ({ adapter: item.adapter, relDir }));
		const kept = dropNestedUnits(units).map(unit => unit.relDir);
		// Assert
		assert.deepEqual(kept, item.want, item.name);
	}
});

test("detects commit commands and staged-index usage", () => {
	assert.equal(isGitCommitCommand("bash", { command: "git commit -m 'msg'" }), true);
	assert.equal(isGitCommitCommand("bash", { command: "git -C repo commit --amend" }), true);
	assert.equal(isGitCommitCommand("bash", { command: "git --no-pager commit -m 'x'" }), true);
	assert.equal(isGitCommitCommand("bash", { command: `git -c user.name="A B" commit -m 'x'` }), true);
	assert.equal(isGitCommitCommand("eval", { code: "await d.commit('feat: x')" }), true);
	assert.equal(isGitCommitCommand("eval", { code: `subprocess.run(["git", "-C", d, "commit", "-m", "x"])` }), true);
	assert.equal(isGitCommitCommand("bash", { command: "git status --short" }), false);
	assert.equal(isGitCommitCommand("bash", { command: "git --no-pager log --grep commit" }), false);
	assert.equal(isGitCommitCommand("bash", { command: "git log --abbrev-commit" }), false);
	assert.equal(isGitCommitCommand("bash", { command: "git diff-tree --no-commit-id HEAD" }), false);
	assert.equal(isGitCommitCommand("bash", { command: "git add .pre-commit-config.yaml" }), false);
	assert.equal(isGitCommitCommand("read", { path: "main.go" }), false);
	assert.equal(usesStagedIndex("bash", { command: "git commit -m 'msg'" }), true);
	assert.equal(usesStagedIndex("bash", { command: "git commit -m 'add tests'" }), true);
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
		assert.ok(calls.filter(c => c.cmd === "astcheck" && !c.args.includes("-diff")).every(c => !c.args.includes("-staged")));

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
	assert.equal(resolveTargetDir("bash", { command: "git --no-pager -C /b commit -m 'x'" }, "/tmp/base"), "/b");
	assert.equal(resolveTargetDir("bash", { command: "cd ~/repos/proj && git commit -m 'x'" }, "/tmp/base"), join(homedir(), "repos/proj"));
	assert.equal(resolveTargetDir("bash", { command: "git -C ~/repos/proj commit -m 'x'" }, "/tmp/base"), join(homedir(), "repos/proj"));
	assert.equal(resolveTargetDir("bash", { command: "cd -P sub && git commit -m 'x'" }, "/tmp/base"), "/tmp/base/sub");
	assert.equal(resolveTargetDir("bash", { command: "cd -- sub && git commit -m 'x'" }, "/tmp/base"), "/tmp/base/sub");
	assert.equal(resolveTargetDir("bash", { command: "WT=/tmp/wt1 && git -C \"$WT\" commit -m 'x'" }, "/tmp/base"), "/tmp/wt1");
	assert.equal(resolveTargetDir("bash", { command: "WT=\"$HOME/sub\" && git -C \"$WT\" commit -m 'x'" }, "/tmp/base"), join(homedir(), "sub"));
	assert.equal(resolveTargetDir("bash", { command: "cd \"$(pwd)/sub\" && git commit -m 'x'" }, "/tmp/base"), "/tmp/base/sub");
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
		assert.match(
			cBlock?.reason ?? "",
			/Fix the blocking findings above and retry git commit \(headless mode: do not stop uncommitted, do not present Option A\/B\/C choices, and do not ask for a waiver; combine small helper pairs into cohesive cyc<=9\/cog<=14 helpers or unify duplicates across files until the gate passes, then commit now\)\./,
		);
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
		const unitDirs = scannedDirs.filter(dir => dir.includes("quality-"));
		assert.equal(unitDirs.length, 2);
		assert.ok(unitDirs.every(dir => dir.endsWith("/pkg/a")));
		assert.ok(scannedDirs.includes("pkg"));

		scannedDirs.length = 0;
		const delRes = await toolCall(
			{ toolName: "bash", input: { command: "git add -A && git commit -m 'rm pkg/gone'" } },
			ctx,
		);
		assert.equal(delRes, undefined);
		const units = new Set(scannedDirs.map(dir => (dir.includes("/") ? dir.split("/").slice(-2).join("/") : dir)));
		assert.deepEqual([...units].sort(), ["pkg", "pkg/a", "pkg/b"]);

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
		assert.match(first?.reason ?? "", /Test-case change check: removed \(1\): TestDrop; edited \(1\): TestKeep/);

		// Blind retry without Allow-Test-Edit trailer stays blocked.
		const blindRetry = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(blindRetry?.block, true);

		// Explicit Allow-Test-Edit trailer passes.
		const withTrailer = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor\n\nAllow-Test-Edit: replaced obsolete case'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(withTrailer, undefined);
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
		writeRepoFile(delRepo, "pkg/a/a.go", "package a\nfunc f() {}\n");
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

test("pauses once on missing tests and micro-helper slicing without re-pausing on partial consolidation", async () => {
	const repo = initRepo({
		"pkg/a/a.go": "package a\nfunc Run() {}\n",
		"pkg/a/a_test.go": `package a\nimport "testing"\nfunc TestRun(t *testing.T) { Run() }\n`,
	});
	try {
		let curFuncs = [
			{ name: "Run", file: "pkg/a/a.go", line: 2, cyclomatic: 8, cognitive: 8, exported: true, param_count: 0 },
			{ name: "Helper", file: "pkg/a/a.go", line: 10, cyclomatic: 8, cognitive: 7, exported: false, param_count: 0 },
		];
		const baseFuncs = [
			{ name: "Run", file: "pkg/a/a.go", line: 2, cyclomatic: 5, cognitive: 10, exported: true, param_count: 0 },
		];
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => {
				const isBase = args.some(a => a.includes("quality-rev-"));
				return {
					code: 0,
					stdout: JSON.stringify(astReport({ functions: isBase ? baseFuncs : curFuncs })),
					stderr: "",
				};
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;

		// 1) Large feature diff (|cyc|=15 >= 10) with 0 test files: HARD BLOCK in strict mode (retry still blocks until tests added!).
		stageRepoFile(repo, "pkg/a/a.go", "package a\nfunc Run() { _ = 1 }\n");
		const hardBlock = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(hardBlock?.block, true);
		assert.match(hardBlock?.reason ?? "", /large production change.*0 added\/updated test cases/);
		// Deleting a test file does NOT satisfy missing-tests.
		execFileSync("git", ["rm", "-q", "pkg/a/a_test.go"], { cwd: repo });
		const delStillBlocked = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(delStillBlocked?.block, true);
		assert.match(delStillBlocked?.reason ?? "", /large production change.*0 added\/updated test cases/);
		// Explicit No-Tests trailer unblocks missing-tests (note: test-case check still pauses for deleted TestRun).
		execFileSync("git", ["checkout", "HEAD", "--", "pkg/a/a_test.go"], { cwd: repo });
		const withTrailer = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat\n\nNo-Tests: dead code removal'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(withTrailer, undefined);

		// Medium diff (|cyc|=5, |cog|=4) with 0 test files: one-shot confirmation pause, retry passes.
		curFuncs = [{ name: "Run", file: "pkg/a/a.go", line: 2, cyclomatic: 10, cognitive: 14, exported: true, param_count: 0 }];
		const noTest = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(noTest?.block, true);
		assert.match(noTest?.reason ?? "", /Missing-test check:/);
		assert.doesNotMatch(noTest?.reason ?? "", /Micro-helper slicing check/);

		const retryFeat = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat\n\nNo-Tests: covered by integration suite'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(retryFeat, undefined);

		// 2) Soft refactor slicing diff (cyc +12, cog -6 -> in +10..+14 band) WITH test file: pauses for Allow-Slicing.
		curFuncs = [
			{ name: "h0", file: "pkg/a/a.go", line: 2, cyclomatic: 5, cognitive: 4, exported: false, param_count: 0 },
			{ name: "h1", file: "pkg/a/a.go", line: 7, cyclomatic: 4, cognitive: 0, exported: false, param_count: 0 },
			{ name: "h2", file: "pkg/a/a.go", line: 12, cyclomatic: 4, cognitive: 0, exported: false, param_count: 0 },
			{ name: "h3", file: "pkg/a/a.go", line: 17, cyclomatic: 4, cognitive: 0, exported: false, param_count: 0 },
		];
		stageRepoFile(repo, "pkg/a/a_test.go", `package a\nimport "testing"\nfunc TestRun(t *testing.T) { Run() }\nfunc TestRun2(t *testing.T) { Run() }\n`);
		const slicePause = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(slicePause?.block, true);
		assert.match(slicePause?.reason ?? "", /Micro-helper slicing check:.*max \+10/);
		assert.doesNotMatch(slicePause?.reason ?? "", /Missing-test check/);

		// 3) Explicit Allow-Slicing trailer passes soft slicing via both bash and eval d.commit(...).
		const withEvalTrailer = await toolCall(
			{ toolName: "eval", input: { code: `await d.commit("refactor", ["Allow-Slicing: helpers shared across handlers"])` } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(withEvalTrailer, undefined);
		const withSliceTrailer = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor\n\nAllow-Slicing: helpers shared across handlers'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(withSliceTrailer, undefined);

		// 4) Hard refactor slicing diff (cyc +20 > +14, cog -6): hard-blocked even with Allow-Slicing trailer.
		curFuncs = Array.from({ length: 5 }, (_, i) => ({
			name: `h${i}`,
			file: "pkg/a/a.go",
			line: 2 + i * 5,
			cyclomatic: 5,
			cognitive: i === 0 ? 4 : 0,
			exported: false,
			param_count: 0,
		}));
		const hardSlice = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor\n\nAllow-Slicing: cannot override hard cap'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(hardSlice?.block, true);
		assert.match(hardSlice?.reason ?? "", /Blocked git commit in "strict" mode/);
		assert.match(hardSlice?.reason ?? "", /micro-helper slicing: total_cyclomatic grew \+20/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("suppresses Allow-Slicing prompt above hard ceiling (+35 cyc / -39 cog) and pauses only in soft window (+16 cyc / -39 cog)", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/app\n\ngo 1.22\n",
		"pkg/a/a.go": "package a\nfunc Run() {}\n",
		"pkg/a/a_test.go": `package a\nimport "testing"\nfunc TestRun(t *testing.T) { Run() }\n`,
	});
	try {
		const baseFuncs = [
			{ name: "Run", file: "pkg/a/a.go", line: 2, lines: 80, cyclomatic: 5, cognitive: 40, exported: true, param_count: 0 },
		];
		let curFuncs = [
			{ name: "Run", file: "pkg/a/a.go", line: 2, lines: 15, cyclomatic: 4, cognitive: 1, exported: true, param_count: 0 },
			...Array.from({ length: 9 }, (_, i) => ({
				name: `helper${i}`,
				file: "pkg/a/a.go",
				line: 20 + i * 10,
				lines: 6 + i,
				cyclomatic: 4,
				cognitive: 0,
				exported: false,
				param_count: 0,
			})),
		];
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => {
				const isBase = args.some(a => a.includes("quality-rev-"));
				return {
					code: 0,
					stdout: JSON.stringify(astReport({ functions: isBase ? baseFuncs : curFuncs })),
					stderr: "",
				};
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;

		stageRepoFile(repo, "pkg/a/a.go", "package a\nfunc Run() { _ = 1 }\n");
		stageRepoFile(repo, "pkg/a/a_test.go", `package a\nimport "testing"\nfunc TestRun(t *testing.T) { Run() }\nfunc TestRun2(t *testing.T) { Run() }\n`);

		// Above hardMax (+35 cyc > +20 hardMax with -39 cog): universal hard block with added-function details, NO Allow-Slicing prompt.
		const hardRes = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(hardRes?.block, true);
		assert.match(hardRes?.reason ?? "", /Blocked git commit in "strict" mode/);
		assert.match(
			hardRes?.reason ?? "",
			/\[universal\] pkg\/a: micro-helper slicing: total_cyclomatic grew \+35 \(hard max \+20 when total_cognitive drops -39; every extracted function adds \+1 base cyc and Allow-Slicing trailer cannot bypass — merge parallel structs\/methods across sibling files into ONE shared struct\/helper and combine pairs of small cyc<=4 step helpers into cohesive cyc<=9\/cog<=14 helpers \[each merged pair saves -2 total_cyc and lowers entrypoint cyc\] to cut >= 15 cyclomatic points\)/,
		);
		assert.match(
			hardRes?.reason ?? "",
			/pkg\/a\/a\.go:20 helper0 \(\+4 cyc, 6 lines; combine with an adjacent step helper into one cyc<=9\/cog<=14 helper to save -1\.\.-2 total_cyc without raising entrypoint cyc \[inlining adds \+3 cyc to caller\]\)/,
		);
		assert.doesNotMatch(hardRes?.reason ?? "", /Micro-helper slicing check:/);
		assert.doesNotMatch(hardRes?.reason ?? "", /or include "Allow-Slicing:/);

		// Inside soft window (+16 cyc in (14, 20] with -39 cog): checkSlicingPause pauses once, and Allow-Slicing unblocks.
		curFuncs = [
			{ name: "Run", file: "pkg/a/a.go", line: 2, lines: 15, cyclomatic: 5, cognitive: 1, exported: true, param_count: 0 },
			...Array.from({ length: 4 }, (_, i) => ({
				name: `softHelper${i}`,
				file: "pkg/a/a.go",
				line: 20 + i * 10,
				lines: 8,
				cyclomatic: 4,
				cognitive: 0,
				exported: false,
				param_count: 0,
			})),
		];
		const softPause = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(softPause?.block, true);
		assert.match(softPause?.reason ?? "", /Micro-helper slicing check: total_cyclomatic grew \+16 \(max \+14\) while total_cognitive dropped -39/);
		assert.match(softPause?.reason ?? "", /or include "Allow-Slicing: <reason>" in the commit message/);

		const softUnblocked = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor\n\nAllow-Slicing: shared helpers across handlers'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(softUnblocked, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("flags thin new Go package, over-exported symbols (pre-commit pause), and go.mod-scoped internal import fanout", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/app\n\ngo 1.22\n",
		"pkg/a/a.go": "package a\nfunc Run() {}\n",
		"pkg/a/a_test.go": `package a\nimport "testing"\nfunc TestRun(t *testing.T) { Run() }\n`,
	});
	try {
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => {
				const isBase = args.some(a => a.includes("quality-rev-"));
				return {
					code: 0,
					stdout: JSON.stringify(
						astReport({
							production_lines: isBase ? 20 : 10,
							functions: isBase
								? [{ name: "Run", file: "pkg/a/a.go", line: 2, cyclomatic: 5, cognitive: 10, exported: true, param_count: 0 }]
								: [{ name: "Run", file: "pkg/a/a.go", line: 2, cyclomatic: 5, cognitive: 5, exported: true, param_count: 0 }],
						}),
					),
					stderr: "",
				};
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const toolResult = handlers.get("tool_result")!;

		// New thin package + over-exported func + internal import on refactor (with test file so missing-test doesn't fire).
		stageRepoFile(repo, "pkg/thin/thin.go", "package thin\nfunc OnlyLocal() {}\n");
		stageRepoFile(repo, "pkg/thin/thin_test.go", `package thin\nimport "testing"\nfunc TestThin(t *testing.T) { OnlyLocal() }\n`);
		stageRepoFile(repo, "pkg/a/a.go", `package a\nimport "example.com/app/pkg/other"\nfunc Run() { _ = other.X }\n`);

		const first = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(first?.block, true);
		assert.match(first?.reason ?? "", /Thin new package check:/);
		assert.match(first?.reason ?? "", /Over-exported symbol check:.*thin\.OnlyLocal/);

		// Explicit trailers pass and surface the go.mod-scoped internal-import-fanout advisory in tool_result.
		const retry = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor\n\nAllow-Thin-Package: shared boundary\nAllow-Export: planned external API\nNo-Tests: internal refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(retry, undefined);
		const res = (await toolResult(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { additionalContext?: string };
		assert.match(res?.additionalContext ?? "", /internal package import\(s\) added during refactor/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("blocks per-function cyc=12, 7-param unexported helper, and swapped hotspots (net 0) at commit time", async () => {
	const repo = initRepo({
		"pkg/a/a.go": "package a\nfunc OldHot() {}\n",
		"pkg/a/a_test.go": `package a\nimport "testing"\nfunc TestA(t *testing.T) { OldHot() }\n`,
	});
	try {
		const baseFuncs = [
			{ name: "OldHot", file: "pkg/a/a.go", line: 2, cyclomatic: 18, cognitive: 20, exported: true, param_count: 0 },
		];
		const curFuncs = [
			// OldHot removed (net hotspot_count = 0), but NewBad has cyc=12 and helper7 has 7 params!
			{ name: "NewBad", file: "pkg/a/a.go", line: 2, cyclomatic: 12, cognitive: 8, exported: true, param_count: 1 },
			{ name: "helper7", file: "pkg/a/a.go", line: 20, cyclomatic: 2, cognitive: 1, exported: false, param_count: 7 },
		];
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => ({
				code: 0,
				stdout: JSON.stringify(astReport({ functions: args.some(a => a.includes("quality-rev-")) ? baseFuncs : curFuncs })),
				stderr: "",
			}),
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;

		stageRepoFile(repo, "pkg/a/a.go", "package a\nfunc NewBad() {}\n");
		stageRepoFile(repo, "pkg/a/a_test.go", `package a\nimport "testing"\nfunc TestA(t *testing.T) { NewBad() }\nfunc TestB(t *testing.T) { NewBad() }\n`);
		const blocked = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(blocked?.block, true);
		assert.match(blocked?.reason ?? "", /complexity hotspot\(s\) exceeding limits \(cyc>10 or cog>15\)/);
		assert.match(blocked?.reason ?? "", /exceed param limit \(max 6\)/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("allows pure legacy function move, blocks worsened move, and reads trailers from -F commit file", async () => {
	const repo = initRepo({
		"pkg/a/a.go": "package a\nfunc Legacy() {}\n",
		"pkg/a/a_test.go": `package a\nimport "testing"\nfunc TestLegacy(t *testing.T) { Legacy() }\n`,
	});
	try {
		const baseFuncs = [
			{ name: "Legacy", file: "pkg/a/a.go", line: 2, cyclomatic: 18, cognitive: 20, exported: true, param_count: 0 },
		];
		let movedCyc = 18;
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => ({
				code: 0,
				stdout: JSON.stringify(
					astReport({
						functions: args.some(a => a.includes("quality-rev-"))
							? baseFuncs
							: [{ name: "Legacy", file: "pkg/a/b.go", line: 2, cyclomatic: movedCyc, cognitive: 20, exported: true, param_count: 0 }],
					}),
				),
				stderr: "",
			}),
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;

		// Pure move to b.go with same cyc=18 passes with -F trailer file!
		stageRepoFile(repo, "pkg/a/b.go", "package a\nfunc legacy() {}\n");
		writeRepoFile(repo, "msg.txt", "refactor: move legacy\n\nNo-Tests: pure move\n");
		const pureMove = await toolCall(
			{ toolName: "bash", input: { command: "git commit -F msg.txt" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(pureMove, undefined);

		// Worsened move (cyc 18 -> 19) blocks!
		movedCyc = 19;
		const worseMove = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -F msg.txt" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(worseMove?.block, true);
		assert.match(worseMove?.reason ?? "", /complexity hotspot/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("additive table row passes without trailer, inserted return blocks, and comment-only test edit fails missing-tests", async () => {
	const baseTest = `package a
import "testing"
func TestTable(t *testing.T) {
	tests := []struct{ name string; v int }{
		{name: "case-a", v: 1},
	}
	for _, tt := range tests { _ = tt.v }
}
`;
	const repo = initRepo({
		"pkg/a/a.go": "package a\nfunc Run() {}\n",
		"pkg/a/a_test.go": baseTest,
	});
	try {
		const baseFuncs = [{ name: "Run", file: "pkg/a/a.go", line: 2, cyclomatic: 2, cognitive: 2, exported: true, param_count: 0 }];
		const bigFuncs = [
			{ name: "Run", file: "pkg/a/a.go", line: 2, cyclomatic: 8, cognitive: 8, exported: true, param_count: 0 },
			{ name: "helper", file: "pkg/a/a.go", line: 10, cyclomatic: 8, cognitive: 8, exported: false, param_count: 0 },
		];
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => ({
				code: 0,
				stdout: JSON.stringify(astReport({ functions: args.some(a => a.includes("quality-rev-")) ? baseFuncs : bigFuncs })),
				stderr: "",
			}),
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;

		stageRepoFile(repo, "pkg/a/a.go", "package a\nfunc Run() { _ = 1 }\n");

		// 1) Comment-only edit in a_test.go does NOT satisfy missing-tests.
		stageRepoFile(repo, "pkg/a/a_test.go", `${baseTest}// just a comment\n`);
		const commentOnly = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(commentOnly?.block, true);
		assert.match(commentOnly?.reason ?? "", /0 added\/updated test cases/);

		// 2) Purely adding a table row passes BOTH missing-tests AND Test-case change check without a trailer!
		const addedRow = baseTest.replace(
			`{name: "case-a", v: 1},`,
			`{name: "case-a", v: 1},\n\t\t{name: "case-b", v: 2},`,
		);
		stageRepoFile(repo, "pkg/a/a_test.go", addedRow);
		const rowPass = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(rowPass, undefined);

		// 3) Inserting an early `return` inside TestTable (0 deletions) STILL blocks on Test-case change check!
		const earlyReturn = baseTest.replace(`for _, tt := range tests`, `return\n\tfor _, tt := range tests`);
		stageRepoFile(repo, "pkg/a/a_test.go", earlyReturn);
		const retBlocked = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(retBlocked?.block, true);
		assert.match(retBlocked?.reason ?? "", /Test-case change check: edited \(1\): TestTable/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("per-finding advisory review pauses once per unseen >=80% advisory, ignores commit-hints, and pauses on new >=80% findings", async () => {
	const repo = initRepo({
		"pkg/a/a.go": "package a\nfunc Run() {}\n",
		"pkg/a/a_test.go": `package a\nimport "testing"\nfunc TestRun(t *testing.T) { Run() }\n`,
	});
	try {
		let curRuleFindings: Array<Record<string, unknown>> = [
			{ file: "pkg/a/a.go", line: 2, rule: "eager-error-arg", message: "hint 1", severity: "commit-hint" },
			{ file: "pkg/a/a.go", line: 5, rule: "single-caller-leaf", message: "leaf 1", severity: "commit-hint", symbol: "leaf1" },
			{ file: "pkg/a/a.go", line: 8, rule: "repeated-literal", source: "astcheck:repeated-literal", message: "repeated literal", severity: "advisory", symbol: "lit" },
		];
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => ({
				code: 0,
				stdout: JSON.stringify(
					astReport(args.some(a => a.includes("quality-rev-")) ? {} : { rule_findings: curRuleFindings }),
				),
				stderr: "",
			}),
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;

		stageRepoFile(repo, "pkg/a/a.go", "package a\nfunc Run() { _ = 1 }\n");
		// commit-hints and <80% advisories do NOT trigger or consume Advisory review.
		const noPause = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(noPause, undefined);

		// First >=80% advisory pauses once with double-check guidance.
		curRuleFindings = [
			...curRuleFindings,
			{
				file: "pkg/a/a.go", line: 12, rule: "dup-code",
				source: "astcheck:dup-code:parallel-method", severity: "advisory", symbol: "pair:A.Run|B.Run",
				message: "parallel methods A.Run and B.Run (overlap=0.72); double-check whether shared logic can be extracted",
				value: 1,
			},
		];
		const firstPause = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(firstPause?.block, true);
		assert.match(firstPause?.reason ?? "", /Advisory review \(1 high-confidence advisory finding\(s\) >= 80%\)/);
		assert.match(firstPause?.reason ?? "", /re-running git commit on unchanged files/);

		// Zero-edit unchanged retry without fixing or Allow-Advisory MUST still block.
		const unchangedRetry = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(unchangedRetry?.block, true);

		// Explicit Allow-Advisory rationale waives that finding cleanly.
		const waivedOk = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor\n\nAllow-Advisory: dup-code:A.Run|B.Run separate protocol lifecycles'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(waivedOk, undefined);

		// A brand-new >=80% advisory in a later commit/amend pauses once again.
		curRuleFindings = [
			...curRuleFindings,
			{
				file: "pkg/a/a.go", line: 30, rule: "dup-code",
				source: "astcheck:dup-code:duplicate-struct", severity: "advisory", symbol: "pair:CfgA|CfgB",
				message: "duplicate structs CfgA and CfgB (jaccard=0.80); double-check whether they share one domain lifecycle",
				value: 1,
			},
		];
		const secondPause = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(secondPause?.block, true);
		assert.match(secondPause?.reason ?? "", /pair:CfgA\|CfgB|CfgA and CfgB/);
		assert.doesNotMatch(secondPause?.reason ?? "", /A\.Run and B\.Run/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("unifies confirmation pause and >=80% advisory review into one single pause so retry with trailer succeeds immediately", async () => {
	const repo = initRepo({
		"pkg/a/a.go": "package a\nfunc Run() {}\n",
		"pkg/a/a_test.go": `package a\nimport "testing"\nfunc TestRun(t *testing.T) { Run() }\n`,
	});
	try {
		const curRuleFindings: Array<Record<string, unknown>> = [
			{
				file: "pkg/a/a.go",
				line: 12,
				rule: "dup-code",
				source: "astcheck:dup-code:parallel-method",
				severity: "advisory",
				symbol: "pair:A.Run|B.Run",
				message: "parallel methods A.Run and B.Run (overlap=0.72); double-check whether shared logic can be extracted",
				value: 1,
			},
		];
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => ({
				code: 0,
				stdout: JSON.stringify(
					astReport(args.some(a => a.includes("quality-rev-")) ? {} : { rule_findings: curRuleFindings }),
				),
				stderr: "",
			}),
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;

		// Modify an existing test case (triggers Allow-Test-Edit confirmation) alongside a >=80% advisory.
		stageRepoFile(repo, "pkg/a/a.go", "package a\nfunc Run() { _ = 1 }\n");
		stageRepoFile(repo, "pkg/a/a_test.go", `package a\nimport "testing"\nfunc TestRunRenamed(t *testing.T) { Run() }\n`);

		const firstPause = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(firstPause?.block, true);
		assert.match(firstPause?.reason ?? "", /Allow-Test-Edit/);
		assert.match(firstPause?.reason ?? "", /Advisory review \(1 high-confidence advisory finding\(s\) >= 80%\)/);

		// Commit #2 with both explicit trailers succeeds immediately without a second advisory block.
		const secondCommit = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor\n\nAllow-Test-Edit: renamed test\nAllow-Advisory: dup-code:A.Run|B.Run intentional split'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(secondCommit, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("checkThinNewPackagePause gates on total_cognitive < 12 instead of production_lines < 40", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/thin\n\ngo 1.22\n",
		"pkg/a/a.go": "package a\nfunc Run() {}\n",
	});
	try {
		let curFuncs = [
			{ name: "a", file: "pkg/newpkg/p.go", line: 2, cyclomatic: 3, cognitive: 2, exported: false, param_count: 0 },
			{ name: "b", file: "pkg/newpkg/p.go", line: 10, cyclomatic: 3, cognitive: 3, exported: false, param_count: 0 },
			{ name: "c", file: "pkg/newpkg/p.go", line: 20, cyclomatic: 3, cognitive: 3, exported: false, param_count: 0 },
		];
		let curLines = 80;
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => ({
				code: 0,
				stdout: JSON.stringify(
					args.some(a => a.includes("quality-rev-"))
						? astReport()
						: astReport({ production_lines: curLines, functions: curFuncs }),
				),
				stderr: "",
			}),
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;

		stageRepoFile(repo, "pkg/newpkg/p.go", "package newpkg\nfunc a() {}\nfunc b() {}\nfunc c() {}\n");
		stageRepoFile(repo, "pkg/newpkg/p_test.go", `package newpkg\nimport "testing"\nfunc TestP(t *testing.T) { a(); b(); c() }\n`);

		// 3 funcs, 80 prod lines, total_cognitive = 8 (< 12) -> pauses!
		const lowCog = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'new pkg'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(lowCog?.block, true);
		assert.match(lowCog?.reason ?? "", /Thin new package check: pkg\/newpkg \(3 func\(s\), total_cognitive=8\)/);

		// 3 funcs, only 20 prod lines, total_cognitive = 14 (>= 12) -> passes!
		curLines = 20;
		curFuncs = [
			{ name: "a", file: "pkg/newpkg/p.go", line: 2, cyclomatic: 4, cognitive: 5, exported: false, param_count: 0 },
			{ name: "b", file: "pkg/newpkg/p.go", line: 10, cyclomatic: 4, cognitive: 5, exported: false, param_count: 0 },
			{ name: "c", file: "pkg/newpkg/p.go", line: 20, cyclomatic: 4, cognitive: 4, exported: false, param_count: 0 },
		];
		const enoughCog = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'new pkg'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(enoughCog, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("cross-package Go dup-code with real astcheck binary: blocks new dup, allows pre-existing dup on unrelated edit, fails closed on error", async () => {
	const binDir = mkdtempSync(join(tmpdir(), "astcheck-bin-"));
	const binPath = join(binDir, "astcheck");
	const buildRes = runCommand(process.cwd(), "go", ["-C", "tools/astcheck", "build", "-o", binPath, "."]);
	assert.equal(buildRes.code, 0, `go build astcheck failed: ${buildRes.stderr || buildRes.stdout}`);

	const pkgACode = [
		"package a",
		"",
		"type Store interface {",
		"\tGet(key string) (string, error)",
		"\tPut(key, val string) error",
		"\tDelete(key string) error",
		"}",
		"",
		"func Ping() string { return \"pong\" }",
		"",
	].join("\n");
	const pkgBBase = "package b\n\nfunc Hello() string { return \"hi\" }\n";
	const pkgBTest = "package b\n\nimport \"testing\"\n\nfunc TestHello(t *testing.T) { _ = Hello() }\n";
	const repo = initRepo({
		"go.mod": "module example.com/crossdup\n\ngo 1.22\n",
		"pkg/a/store.go": pkgACode,
		"pkg/b/b.go": pkgBBase,
		"pkg/b/b_test.go": pkgBTest,
	});
	try {
		let failCrossPkg = false;
		const { pi, handlers } = makePi({
			astcheck: (args, cwd) => {
				if (failCrossPkg && args.includes("-diff")) {
					return { code: 1, stdout: "", stderr: "cross-pkg boom" };
				}
				return runCommand(cwd, binPath, args);
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		// a) Editing ONLY pkg/b to add a duplicate interface from pkg/a blocks commit.
		const pkgBDup = [
			"package b",
			"",
			"type Repo interface {",
			"\tGet(key string) (string, error)",
			"\tPut(key, val string) error",
			"\tDelete(key string) error",
			"}",
			"",
			"func Hello() string { return \"hi\" }",
			"",
		].join("\n");
		stageRepoFile(repo, "pkg/b/b.go", pkgBDup);
		const dupBlocked = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'dup iface\n\nNo-Tests: interface only'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(dupBlocked?.block, true);
		assert.match(dupBlocked?.reason ?? "", /cross-package duplicate\(s\) under pkg/);

		// b) Commit that duplicate as pre-existing baseline in a new session, then make an unrelated edit in pkg/b -> passes.
		gitRun(repo, ["commit", "-q", "-m", "baseline dup"]);
		await handlers.get("session_start")!({}, ctx);
		stageRepoFile(repo, "pkg/b/b.go", pkgBDup.replace(`"hi"`, `"hello"`));
		const unrelatedPass = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'unrelated edit\n\nNo-Tests: string tweak'" } },
			ctx,
		);
		assert.equal(unrelatedPass, undefined);

		// c) Failing astcheck exit on the cross-package pass blocks commit (fails closed).
		failCrossPkg = true;
		const failClosed = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'unrelated edit\n\nNo-Tests: string tweak'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(failClosed?.block, true);
		assert.match(failClosed?.reason ?? "", /cross-package astcheck failed \(cross-pkg boom; exit=1\)/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
		rmSync(binDir, { recursive: true, force: true });
	}
});

test("cross-package Go dup-code: blocks single-pkg dup under >16-subdir parent and uses snapshot path for distant LCA", async () => {
	const binDir = mkdtempSync(join(tmpdir(), "astcheck-bin-wide-"));
	const binPath = join(binDir, "astcheck");
	const buildRes = runCommand(process.cwd(), "go", ["-C", "tools/astcheck", "build", "-o", binPath, "."]);
	assert.equal(buildRes.code, 0, `go build astcheck failed: ${buildRes.stderr || buildRes.stdout}`);

	const ifaceStore = [
		"type Store interface {",
		"\tGet(key string) (string, error)",
		"\tPut(key, val string) error",
		"\tDelete(key string) error",
		"}",
	].join("\n");
	const initFiles: Record<string, string> = {
		"go.mod": "module example.com/wide\n\ngo 1.22\n",
		"compositions/sub18/store.go": `package sub18\n\n${ifaceStore}\n`,
		"compositions/sub01/a.go": "package sub01\n\nfunc Hello() string { return \"hi\" }\n",
		"compositions/sub01/a_test.go": "package sub01\n\nimport \"testing\"\n\nfunc TestHello(t *testing.T) { _ = Hello() }\n",
		"modules/pkg/qpv2/q.go": `package qpv2\n\n${ifaceStore}\n`,
		"modules/services/reducer/ext/e.go": "package ext\n\nfunc Run() string { return \"ok\" }\n",
		"modules/services/reducer/ext/e_test.go": "package ext\n\nimport \"testing\"\n\nfunc TestRun(t *testing.T) { _ = Run() }\n",
	};
	for (let i = 2; i <= 17; i++) {
		const id = String(i).padStart(2, "0");
		initFiles[`compositions/sub${id}/p.go`] = `package sub${id}\n\nfunc V${id}() int { return ${i} }\n`;
	}
	const repo = initRepo(initFiles);
	try {
		const astCalls: string[][] = [];
		const { pi, handlers } = makePi({
			astcheck: (args, cwd) => {
				astCalls.push(args);
				return runCommand(cwd, binPath, args);
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const toolResult = handlers.get("tool_result")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		// 1) Single-package edit inside 18-subdir parent (`compositions`) still scans parent and blocks sibling dup.
		stageRepoFile(repo, "compositions/sub01/a.go", `package sub01\n\n${ifaceStore.replace("Store", "Repo")}\n\nfunc Hello() string { return "hi" }\n`);
		const wideBlocked = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'dup in wide parent\n\nNo-Tests: iface'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(wideBlocked?.block, true);
		assert.match(wideBlocked?.reason ?? "", /cross-package duplicate\(s\) under compositions/);
		gitRun(repo, ["reset", "--hard", "HEAD"]);

		// 2) Distant LCA (`modules/pkg/qpv2` + `modules/services/reducer/ext`, lca=`modules`) uses snapshot path (no `-dir modules -diff HEAD`) and blocks cross-pkg dup.
		astCalls.length = 0;
		stageRepoFile(repo, "modules/pkg/qpv2/q.go", `package qpv2\n\n${ifaceStore}\n\nfunc Q() int { return 1 }\n`);
		stageRepoFile(repo, "modules/services/reducer/ext/e.go", `package ext\n\n${ifaceStore.replace("Store", "ExtStore")}\n\nfunc Run() string { return "ok" }\n`);
		const distantBlocked = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'distant dup\n\nNo-Tests: iface'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(distantBlocked?.block, true);
		assert.match(distantBlocked?.reason ?? "", /cross-package duplicate\(s\) under modules/);
		assert.equal(astCalls.some(a => a.includes("-diff") && a.includes("modules")), false, "must not run full -dir modules -diff HEAD");

		// 3) Clean distant-LCA commit with exactly 1 real hint (`single-caller-leaf`) does NOT pause on `cross-pkg-scope`, and emits scope note via tool_result.
		gitRun(repo, ["reset", "--hard", "HEAD"]);
		stageRepoFile(repo, "modules/pkg/qpv2/q.go", `package qpv2\n// updated\n${ifaceStore}\n`);
		stageRepoFile(repo, "modules/services/reducer/ext/e.go", "package ext\n\nfunc tiny(s string) string { return s + \"!\" }\nfunc Run() string { return tiny(\"updated\") }\n");
		const commitEvt = { toolName: "bash", input: { command: "git commit -m 'distant clean with 1 hint\n\nNo-Tests: wiring'" } };
		const distantClean = await toolCall(commitEvt, ctx);
		assert.equal(distantClean, undefined, `expected 1 real hint + cross-pkg-scope not to pause commit, got=${JSON.stringify(distantClean)}`);
		const postCommit = (await toolResult(commitEvt, ctx)) as { additionalContext?: string } | undefined;
		assert.match(postCommit?.additionalContext ?? "", /cross-package dup scan under modules scoped to 2 touched package\(s\)/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
		rmSync(binDir, { recursive: true, force: true });
	}
});

test("never spawns git in missing or unresolved commit directories and fails closed in strict mode", async () => {
	const repo = initRepo({ "pkg/a/a.go": "package a\n" });
	const missingDir = join(tmpdir(), `missing-gate-cwd-${Date.now()}`);
	try {
		stageRepoFile(repo, "pkg/a/a.go", "package a\n// bad\n");
		const { pi, handlers, calls } = makePi({
			astcheck(args) {
				return baseOrCurrent(args, stagedBadReport("a.go"));
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const ui = { notify() {} };

		// 1) Dynamic shell expression ($WT from mktemp) fails closed with zero git spawns.
		calls.length = 0;
		const dynBlock = (await toolCall(
			{ toolName: "bash", input: { command: "WT=$(mktemp -d) && git -C \"$WT\" commit -m 'x'" } },
			{ cwd: repo, hasUI: false, ui },
		)) as { block?: boolean; reason?: string };
		assert.equal(dynBlock?.block, true);
		assert.match(dynBlock?.reason ?? "", /cannot resolve commit directory "\$WT"/);
		assert.equal(calls.filter(c => c.cmd === "git").length, 0);

		// 2) cd - fails closed with zero git spawns instead of resolving <cwd>/-.
		calls.length = 0;
		const dashBlock = (await toolCall(
			{ toolName: "bash", input: { command: "cd - && git commit -m 'x'" } },
			{ cwd: repo, hasUI: false, ui },
		)) as { block?: boolean; reason?: string };
		assert.equal(dashBlock?.block, true);
		assert.match(dashBlock?.reason ?? "", /cannot resolve commit directory "-"/);
		assert.equal(calls.filter(c => c.cmd === "git").length, 0);

		// 3) Deleted/missing session cwd fails closed with zero git spawns (no posix_spawn 'git' ENOENT).
		calls.length = 0;
		const missingBlock = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'x'" } },
			{ cwd: missingDir, hasUI: false, ui },
		)) as { block?: boolean; reason?: string };
		assert.equal(missingBlock?.block, true);
		assert.match(missingBlock?.reason ?? "", /missing directory/);
		assert.doesNotMatch(missingBlock?.reason ?? "", /posix_spawn/);
		assert.equal(calls.filter(c => c.cmd === "git").length, 0);

		// 4) Inline literal variable assignment (WT=<repo>) resolves cleanly and gates the target repo.
		calls.length = 0;
		const resolvedVarBlock = (await toolCall(
			{ toolName: "bash", input: { command: `WT="${repo}" && cd "$WT" && git commit -m 'x'` } },
			{ cwd: missingDir, hasUI: false, ui },
		)) as { block?: boolean; reason?: string };
		assert.equal(resolvedVarBlock?.block, true);
		assert.match(resolvedVarBlock?.reason ?? "", /\+1 new suppression directive/);

		// 5) Unquoted prefix + unset var (WT=.worktrees/$UNSET_BRANCH) with .worktrees/ present on disk must NOT truncate to .worktrees/.
		mkdirSync(join(repo, ".worktrees"), { recursive: true });
		calls.length = 0;
		const partialUnsetBlock = (await toolCall(
			{ toolName: "bash", input: { command: "WT=.worktrees/$OMP_UNSET_BRANCH_TEST && git -C \"$WT\" commit -m 'x'" } },
			{ cwd: repo, hasUI: false, ui },
		)) as { block?: boolean; reason?: string };
		assert.equal(partialUnsetBlock?.block, true);
		assert.match(partialUnsetBlock?.reason ?? "", /cannot resolve commit directory "\$WT"/);
		assert.equal(calls.filter(c => c.cmd === "git").length, 0);

		// 6) Dynamic reassignment (WT=<repo>; WT=$(mktemp -d)) overrides earlier literal and fails closed with zero git spawns.
		calls.length = 0;
		const reassignedDynBlock = (await toolCall(
			{ toolName: "bash", input: { command: `WT="${repo}"; WT=$(mktemp -d) && git -C "$WT" commit -m 'x'` } },
			{ cwd: repo, hasUI: false, ui },
		)) as { block?: boolean; reason?: string };
		assert.equal(reassignedDynBlock?.block, true);
		assert.match(reassignedDynBlock?.reason ?? "", /cannot resolve commit directory "\$WT"/);
		assert.equal(calls.filter(c => c.cmd === "git").length, 0);

		// 7) process.env.WT set to a valid repo does NOT leak through inline WT=$(mktemp -d).
		const prevEnvWt = process.env.WT;
		process.env.WT = repo;
		try {
			calls.length = 0;
			const envShadowBlock = (await toolCall(
				{ toolName: "bash", input: { command: "WT=$(mktemp -d) && git -C \"$WT\" commit -m 'x'" } },
				{ cwd: repo, hasUI: false, ui },
			)) as { block?: boolean; reason?: string };
			assert.equal(envShadowBlock?.block, true);
			assert.match(envShadowBlock?.reason ?? "", /cannot resolve commit directory "\$WT"/);
			assert.equal(calls.filter(c => c.cmd === "git").length, 0);
		} finally {
			if (prevEnvWt === undefined) delete process.env.WT;
			else process.env.WT = prevEnvWt;
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("premature-file-split gate: blocks 10-trivial-getter calm caller and exempts 500-line shrunk caller", async () => {
	const binDir = mkdtempSync(join(tmpdir(), "astcheck-bin-split-"));
	const binPath = join(binDir, "astcheck");
	const buildRes = runCommand(process.cwd(), "go", ["-C", "tools/astcheck", "build", "-o", binPath, "."]);
	assert.equal(buildRes.code, 0, `go build astcheck failed: ${buildRes.stderr || buildRes.stdout}`);

	const helperBody = [
		"package pkg",
		"func h1(a, b, c int) int {",
		"\tif a > 0 { if b > 0 { if c > 0 { return a + b + c } } }",
		"\tif a < 0 { return -a }",
		"\treturn 0",
		"}",
		"func h2(a, b, c int) int {",
		"\tif a > 1 { if b > 1 { if c > 1 { return a * b * c } } }",
		"\tif b < 0 { return -b }",
		"\treturn 1",
		"}",
	].join("\n");
	const tenGetters = [
		"package pkg",
		...Array.from({ length: 10 }, (_, i) => `func Get${i}() int { return ${i} }`),
		"func Entry(a, b, c int) int { return a + b + c }",
	].join("\n");
	const repo = initRepo({
		"go.mod": "module example.com/split\n\ngo 1.22\n",
		"pkg/main.go": tenGetters,
		"pkg/main_test.go": "package pkg\nimport \"testing\"\nfunc TestEntry(t *testing.T) { _ = Entry(1, 2, 3) }\n",
	});
	try {
		const { pi, handlers } = makePi({
			astcheck: (args, cwd) => runCommand(cwd, binPath, args),
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const sessionStart = handlers.get("session_start")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		stageRepoFile(repo, "pkg/main.go", `${tenGetters}\nfunc Use(a, b, c int) int { return h1(a, b, c) + h2(a, b, c) }\n`);
		stageRepoFile(repo, "pkg/helper.go", helperBody);
		stageRepoFile(repo, "pkg/main_test.go", "package pkg\nimport \"testing\"\nfunc TestEntry(t *testing.T) { _ = Use(1, 2, 3) }\n");
		const blockedGetters = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'split off 10-getter caller'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(blockedGetters?.block, true);
		assert.match(blockedGetters?.reason ?? "", /premature-file-split/);

		gitRun(repo, ["reset", "--hard", "HEAD"]);
		const paddedComments = Array.from({ length: 495 }, (_, i) => `// line ${i}`).join("\n");
		stageRepoFile(repo, "pkg/main.go", `package pkg\n${paddedComments}\nfunc Entry(a, b, c int) int { return a + b + c }\n`);
		gitRun(repo, ["commit", "-m", "seed 500-line caller"]);
		await sessionStart({}, ctx);

		stageRepoFile(repo, "pkg/main.go", "package pkg\nfunc Entry(a, b, c int) int { return h1(a, b, c) + h2(a, b, c) }\n");
		stageRepoFile(repo, "pkg/helper.go", helperBody);
		stageRepoFile(repo, "pkg/main_test.go", "package pkg\nimport \"testing\"\nfunc TestEntry(t *testing.T) { _ = Entry(1, 2, 3) }\nfunc TestSplit(t *testing.T) { if Entry(2, 2, 2) == 0 { t.Fail() } }\n");
		const allowed500 = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'extract helper from 500-line caller'" } },
			ctx,
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(allowed500?.block ?? false, false, `expected 500-line base caller split to pass, got=${JSON.stringify(allowed500)}`);
	} finally {
		rmSync(repo, { recursive: true, force: true });
		rmSync(binDir, { recursive: true, force: true });
	}
});

test("untested-caller-package pauses once at [86%] when pkgA adds tests and pkgB modifies cog>=2 without updating pkgB tests", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/two\n\ngo 1.22\n",
		"pkgA/a.go": "package pkga\nfunc A(x int) int { return x }\n",
		"pkgA/a_test.go": `package pkga\nimport "testing"\nfunc TestA(t *testing.T) { _ = A(1) }\n`,
		"pkgB/b.go": "package pkgb\nfunc B(x int) int { return x }\n",
		"pkgB/b_test.go": `package pkgb\nimport "testing"\nfunc TestB(t *testing.T) { _ = B(1) }\n`,
	});
	try {
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				const isBase = dir.includes("quality-rev-");
				if (dir.endsWith("/pkgA") || dir.endsWith("pkgA")) {
					return {
						code: 0,
						stdout: JSON.stringify(
							astReport({
								production_lines: 10,
								functions: [{ name: "A", file: "a.go", line: 2, cyclomatic: 2, cognitive: isBase ? 1 : 2, exported: true, param_count: 1 }],
							}),
						),
						stderr: "",
					};
				}
				if (dir.endsWith("/pkgB") || dir.endsWith("pkgB")) {
					return {
						code: 0,
						stdout: JSON.stringify(
							astReport({
								production_lines: 10,
								functions: [{ name: "B", file: "b.go", line: 2, cyclomatic: 3, cognitive: isBase ? 1 : 3, exported: true, param_count: 1 }],
							}),
						),
						stderr: "",
					};
				}
				return { code: 0, stdout: JSON.stringify(astReport()), stderr: "" };
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const toolResult = handlers.get("tool_result")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		stageRepoFile(repo, "pkgA/a.go", "package pkga\nfunc A(x int) int { if x > 0 { return x }; return 0 }\n");
		stageRepoFile(repo, "pkgA/a_test.go", `package pkga\nimport "testing"\nfunc TestA(t *testing.T) { _ = A(1) }\nfunc TestA2(t *testing.T) { _ = A(-1) }\n`);
		stageRepoFile(repo, "pkgB/b.go", "package pkgb\nfunc B(x int) int { if x > 0 { return x + 1 }; return 0 }\n");

		const first = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat: update A and B'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(first?.block, true);
		assert.match(first?.reason ?? "", /Advisory review/);
		assert.match(first?.reason ?? "", /\[86%\] untested-caller-package/);
		assert.match(first?.reason ?? "", /pkgB\/b\.go:1/);

		const unchangedRetry = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat: update A and B'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(unchangedRetry?.block, true, "zero-edit retry must never bypass untested-caller-package");

		const waivedCmd = "git commit -m 'feat: update A and B\n\nAllow-Advisory: untested-caller-package:pkgB covered by integration harness'";
		const headlessWaiveAttempt = (await toolCall({ toolName: "bash", input: { command: waivedCmd } }, ctx)) as { block?: boolean; reason?: string };
		assert.equal(headlessWaiveAttempt?.block, true, "objective defect untested-caller-package must never be waivable in headless mode");

		const interactiveCtx = { cwd: repo, hasUI: true, ui: { notify() {} } };
		const interactiveRetry = (await toolCall({ toolName: "bash", input: { command: waivedCmd } }, interactiveCtx)) as {
			block?: boolean;
			reason?: string;
		};
		assert.equal(interactiveRetry?.block, true, "objective defect untested-caller-package must also stay unwaivable in UI mode");
		assert.match(interactiveRetry?.reason ?? "", /untested-caller-package/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("untested-caller-package clears when sibling tests in the same package are updated", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/sib\n\ngo 1.22\n",
		"pkgA/source.go": "package pkga\nfunc Source(x int) int { return x }\n",
		"pkgA/source_test.go": `package pkga\nimport "testing"\nfunc TestSource(t *testing.T) { _ = Source(1) }\n`,
		"pkgA/injection.go": "package pkga\nfunc Inject(x int) int { return x }\n",
		"pkgA/injection_test.go": `package pkga\nimport "testing"\nfunc TestInject(t *testing.T) { _ = Inject(1) }\n`,
	});
	try {
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				const isBase = dir.includes("quality-rev-");
				return {
					code: 0,
					stdout: JSON.stringify(
						astReport({
							production_lines: 20,
							functions: [
								{ name: "Source", file: "source.go", line: 2, cyclomatic: 2, cognitive: isBase ? 1 : 2, exported: true, param_count: 1 },
								{ name: "Inject", file: "injection.go", line: 2, cyclomatic: 3, cognitive: isBase ? 1 : 4, exported: true, param_count: 1 },
							],
						}),
					),
					stderr: "",
				};
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		stageRepoFile(repo, "pkgA/source.go", "package pkga\nfunc Source(x int) int { if x > 0 { return x }; return 0 }\n");
		stageRepoFile(repo, "pkgA/source_test.go", `package pkga\nimport "testing"\nfunc TestSource(t *testing.T) { _ = Source(1) }\nfunc TestSourceNeg(t *testing.T) { _ = Source(-1) }\n`);
		stageRepoFile(repo, "pkgA/injection.go", "package pkga\nfunc Inject(x int) int { if x > 0 { return x + 1 }; return 0 }\n");

		const first = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor: unify source and injection'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(first?.block ?? false, false);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("maybeBlockAdvisoryReview diagnoses Allow-Advisory used on fallback rules", () => {
	const diff = diffReports(
		emptyQualityReport(),
		{
			...emptyQualityReport(),
			ruleFindings: [
				{
					rule: "fallback-error-catch",
					file: "rules.go",
					line: 18,
					message: "swallowed error invokes UserParams [provenance: primary=NEW secondary=UNKNOWN]",
					severity: "advisory",
					symbol: "rulesParamsEcho->UserParams",
					value: 1,
				},
			],
		},
	);
	const blocked = maybeBlockAdvisoryReview(
		"strict",
		"git commit -m 'refactor: extract helper\n\nAllow-Advisory: fallback-error-catch:rulesParamsEcho legacy behavior'",
		new Set(),
		[{ pkg: "stepimpl", diff }],
		[],
	);
	assert.ok(blocked, "Allow-Advisory must not waive fallback-error-catch");
	assert.match(blocked, /Wrong waiver trailer: fallback rule\(s\) \(fallback-error-catch\) do NOT accept "Allow-Advisory:"/);
	assert.match(blocked, /Allow-Fallback:/);
});

test("coverageGate advisory and strict detect uncovered-diff-blocks and subsumed-subtest-row on a real Go repo", async () => {
	const baseCalc = [
		"package calc",
		"func Classify(x int) string {",
		"\tif x > 0 {",
		'\t\treturn "pos"',
		"\t}",
		'\treturn "other"',
		"}",
	].join("\n");
	const baseTest = [
		"package calc",
		'import "testing"',
		"func TestClassify(t *testing.T) {",
		'\tt.Run("case-pos", func(t *testing.T) {',
		'\t\tif Classify(5) != "pos" { t.Fatal("want pos") }',
		"\t})",
		"}",
	].join("\n");
	const updatedCalc = [
		"package calc",
		"func Classify(x int) string {",
		"\tif x > 0 {",
		'\t\treturn "pos"',
		"\t}",
		"\tif x < -10 {",
		'\t\treturn "deep-neg"',
		"\t}",
		"\tif x < 0 {",
		'\t\treturn "neg"',
		"\t}",
		'\treturn "zero"',
		"}",
	].join("\n");
	const updatedTestSubsumed = [
		"package calc",
		'import "testing"',
		"func TestClassify(t *testing.T) {",
		'\tt.Run("case-pos", func(t *testing.T) {',
		'\t\tif Classify(5) != "pos" { t.Fatal("want pos") }',
		"\t})",
		'\tt.Run("case-dup", func(t *testing.T) {',
		'\t\tif Classify(10) != "pos" { t.Fatal("want pos") }',
		"\t})",
		"}",
	].join("\n");
	const repo = initRepo({
		"go.mod": "module example.com/covdemo\n\ngo 1.22\n",
		".omp-quality.json": JSON.stringify({ coverageGate: "advisory" }),
		"pkg/calc.go": baseCalc,
		"pkg/calc_test.go": baseTest,
	});
	try {
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				const isBase = dir.includes("quality-rev-");
				return {
					code: 0,
					stdout: JSON.stringify(
						astReport({
							production_lines: isBase ? 7 : 13,
							functions: [{ name: "Classify", file: "calc.go", line: 2, cyclomatic: isBase ? 2 : 4, cognitive: isBase ? 1 : 3, exported: true, param_count: 1 }],
						}),
					),
					stderr: "",
				};
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const sessionStart = handlers.get("session_start")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		stageRepoFile(repo, "pkg/calc.go", updatedCalc);
		stageRepoFile(repo, "pkg/calc_test.go", updatedTestSubsumed);

		// Advisory mode pauses once on [83%] uncovered-diff-blocks; subsumed-subtest-row (68%) is informational (<80%).
		const advPause = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat: classify negatives'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(advPause?.block, true);
		assert.match(advPause?.reason ?? "", /Advisory review/);
		assert.match(advPause?.reason ?? "", /\[83%\] uncovered-diff-blocks/);
		assert.doesNotMatch(advPause?.reason ?? "", /\[82%\] subsumed-subtest-row/);

		const advUnchanged = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat: classify negatives'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(advUnchanged?.block, true);
		const advRetry = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat: classify negatives\n\nAllow-Advisory: uncovered-diff-blocks:pkg defensive fallback'" } },
			ctx,
		);
		assert.equal(advRetry, undefined);

		// Switch HEAD:.omp-quality.json to coverageGate: "strict" and verify hard block on uncovered-diff-blocks.
		gitRun(repo, ["reset", "--hard", "HEAD"]);
		stageRepoFile(repo, ".omp-quality.json", JSON.stringify({ coverageGate: "strict" }));
		gitRun(repo, ["commit", "-q", "-m", "enable strict coverageGate"]);
		await sessionStart({}, ctx);

		stageRepoFile(repo, "pkg/calc.go", updatedCalc);
		stageRepoFile(repo, "pkg/calc_test.go", updatedTestSubsumed);
		const strictBlock = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat: classify negatives'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(strictBlock?.block, true);
		assert.match(strictBlock?.reason ?? "", /Blocked git commit in "strict" mode/);
		assert.match(strictBlock?.reason ?? "", /uncovered diff block/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("git commit --amend --no-edit preserves session Commit #1 trailers without inheriting pre-session baseRev trailers", async () => {
	const repo = initRepo({
		"pkg/a/a.go": "package a\nfunc Run() {}\n",
		"pkg/a/a_test.go": `package a\nimport "testing"\nfunc TestRun(t *testing.T) { Run() }\n`,
	});
	try {
		// Pre-session commit already has a No-Tests trailer.
		gitRun(repo, ["commit", "--amend", "-q", "-m", "init\n\nNo-Tests: pre-session baseline"]);

		const baseFuncs = [{ name: "Run", file: "pkg/a/a.go", line: 2, cyclomatic: 5, cognitive: 10, exported: true, param_count: 0 }];
		const curFuncs = [{ name: "Run", file: "pkg/a/a.go", line: 2, cyclomatic: 10, cognitive: 14, exported: true, param_count: 0 }];
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => {
				const isBase = args.some(a => a.includes("quality-rev-"));
				return {
					code: 0,
					stdout: JSON.stringify(astReport({ functions: isBase ? baseFuncs : curFuncs })),
					stderr: "",
				};
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		// 1) Amending pre-session baseRev (HEAD === baseRev) is blocked outright before rewriting pre-session history.
		stageRepoFile(repo, "pkg/a/a.go", "package a\nfunc Run() { _ = 1 }\n");
		const amendBase = (await toolCall(
			{ toolName: "bash", input: { command: "git commit --amend --no-edit" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(amendBase?.block, true);
		assert.match(amendBase?.reason ?? "", /Refusing git commit --amend on pre-session HEAD/);

		// 2) Create Commit #1 in this session with No-Tests trailer, then amend with --no-edit.
		gitRun(repo, ["commit", "-q", "-m", "feat: slice 1\n\nNo-Tests: covered by integration suite"]);
		stageRepoFile(repo, "pkg/a/a.go", "package a\nfunc Run() { _ = 2 }\n");
		const amendSession = await toolCall(
			{ toolName: "bash", input: { command: "git commit --amend --no-edit" } },
			ctx,
		);
		assert.equal(amendSession, undefined);

		// 3) Amending with -m replaces the message, so old trailer is NOT inherited.
		const amendWithMsg = (await toolCall(
			{ toolName: "bash", input: { command: "git commit --amend -m 'feat: replaced msg'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(amendWithMsg?.block, true);
		assert.match(amendWithMsg?.reason ?? "", /Missing-test check:/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("dropped-rationale-comment pauses once at [83%], allows retry or Allow-Comment-Drop, and passes when moved to another helper file", async () => {
	const baseFile = [
		"package a",
		"func Run(x int) int {",
		"\t// NOTE: preserve monotonic sequence numbers so downstream replicas avoid replay collisions",
		"\tif x > 0 {",
		"\t\treturn x",
		"\t}",
		"\treturn 0",
		"}",
	].join("\n") + "\n";
	const strippedFile = [
		"package a",
		"func Run(x int) int {",
		"\tif x > 0 {",
		"\t\treturn x",
		"\t}",
		"\treturn 0",
		"}",
	].join("\n") + "\n";
	const movedHelper = [
		"package a",
		"func normalize(x int) int {",
		"\t// Preserve monotonic sequence numbers so downstream replicas avoid replay collisions.",
		"\treturn x",
		"}",
	].join("\n") + "\n";
	const repo = initRepo({
		"pkg/a/a.go": baseFile,
		"pkg/a/a_test.go": `package a\nimport "testing"\nfunc TestRun(t *testing.T) { _ = Run(1) }\n`,
	});
	try {
		const cleanReport = astReport({
			functions: [{ name: "Run", file: "pkg/a/a.go", line: 2, cyclomatic: 2, cognitive: 1, exported: true, param_count: 1 }],
		});
		const { pi, handlers } = makePi({
			astcheck() {
				return { code: 0, stdout: JSON.stringify(cleanReport), stderr: "" };
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const sessionStart = handlers.get("session_start")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		// 1) Dropping the HEAD rationale comment triggers the [83%] once-paused advisory.
		stageRepoFile(repo, "pkg/a/a.go", strippedFile);
		const paused = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor: simplify Run'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(paused?.block, true);
		assert.match(paused?.reason ?? "", /\[83%\] dropped-rationale-comment/);

		// 2) Zero-edit retry without restoring the comment or adding Allow-Comment-Drop stays blocked.
		const retry = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor: simplify Run'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(retry?.block, true);

		// 3) Reset session state: Allow-Comment-Drop trailer bypasses immediately.
		await sessionStart({}, ctx);
		const withTrailer = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor: simplify Run\n\nAllow-Comment-Drop: invariant moved to docs'" } },
			ctx,
		);
		assert.equal(withTrailer, undefined);

		// 4) Reset session state: moving the comment to another helper file in the commit passes cleanly.
		await sessionStart({}, ctx);
		stageRepoFile(repo, "pkg/a/helper.go", movedHelper);
		const moved = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor: extract helper'" } },
			ctx,
		);
		assert.equal(moved, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter8: Commit #1 combines blocking findings, Allow-Test-Edit confirmation, separate non-blocking advisories, and headless remaining time", async () => {
	const baseTest = [
		"package a",
		'import "testing"',
		"func TestRun(t *testing.T) {",
		"\ttests := []struct{ name string; want int }{",
		'\t\t{ name: "keep-row", want: 1 },',
		"\t}",
		"\t_ = tests",
		"}",
	].join("\n") + "\n";
	const editedTest = [
		"package a",
		'import "testing"',
		"func TestRun(t *testing.T) {",
		"\ttests := []struct{ name string; want int }{",
		'\t\t{ name: "keep-row", want: 2 },',
		"\t}",
		"\t_ = tests",
		"}",
	].join("\n") + "\n";
	const repo = initRepo({
		"pkg/a/a.go": "package a\nfunc Run() int { return 1 }\n",
		"pkg/a/a_test.go": baseTest,
	});
	const prevMaxTime = process.env.OMP_WRAPUP_MAX_TIME_SEC;
	process.env.OMP_WRAPUP_MAX_TIME_SEC = "900";
	try {
		const baseReport = astReport({
			functions: [{ name: "Run", file: "a.go", line: 2, cyclomatic: 1, cognitive: 0, exported: true, param_count: 0 }],
		});
		const afterReport = astReport({
			functions: [{ name: "Run", file: "a.go", line: 2, cyclomatic: 1, cognitive: 0, exported: true, param_count: 0 }],
			nolints: [{ file: "a.go", line: 2, text: "//nolint:gocyclo" }],
			rule_findings: [
				{
					rule: "dup-code",
					file: "a.go",
					line: 2,
					message: "similar helper bodies",
					source: "astcheck:dup-code",
					severity: "advisory",
					symbol: "Run",
					value: 75,
				},
			],
		});
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				const payload = dir.includes("quality-rev-") ? baseReport : afterReport;
				return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		stageRepoFile(repo, "pkg/a/a.go", "package a\n//nolint:gocyclo\nfunc Run() int { return 2 }\n");
		stageRepoFile(repo, "pkg/a/a_test.go", editedTest);

		const block = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor: update Run'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		const reason = block?.reason ?? "";
		assert.equal(block?.block, true);
		assert.match(reason, /^\[quality-gate\] Blocked git commit in "strict" mode:/);
		assert.match(reason, /\[universal\] pkg\/a: \+1 new suppression directive/);
		assert.match(reason, /Allow-Test-Edit:/);
		assert.match(reason, /Non-blocking advisories \(informational only — do NOT block git commit\):/);
		assert.match(reason, /\[advisory\] pkg\/a:/);
		assert.match(reason, /\(headless mode: do not stop uncommitted, do not present Option A\/B\/C choices, and do not ask for a waiver; combine small helper pairs into cohesive cyc<=9\/cog<=14 helpers or unify duplicates across files until the gate passes, then commit now\)\./);
		// Blocking section must appear BEFORE Non-blocking advisories section.
		assert.ok(
			reason.indexOf("[universal]") < reason.indexOf("Non-blocking advisories"),
			`expected [universal] before Non-blocking advisories:\n${reason}`,
		);
	} finally {
		if (prevMaxTime === undefined) delete process.env.OMP_WRAPUP_MAX_TIME_SEC;
		else process.env.OMP_WRAPUP_MAX_TIME_SEC = prevMaxTime;
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter12-cross-dup-timeout-falls-back-to-snapshot-while-fast-dup-and-crash-block", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/crossdup\n\ngo 1.22\n",
		".omp-quality.json": JSON.stringify({ analysisTimeoutMs: 50 }),
		"parent/a/a.go": "package a\nfunc Run(x int) int { return x }\n",
		"parent/a/a_test.go": 'package a\nimport "testing"\nfunc TestRun(t *testing.T) { _ = Run(1) }\n',
		"parent/b/b.go": "package b\nfunc Other(x int) int { return x }\n",
	});
	try {
		let mode: "timeout" | "dup" | "crash" = "timeout";
		const base = makePi();
		const origExec = (base.pi as { exec: (cmd: string, args: string[], opts?: { cwd?: string }) => Promise<{ code: number; stdout: string; stderr: string }> }).exec;
		(base.pi as { exec: typeof origExec }).exec = async (cmd, args, opts) => {
			if (cmd === "astcheck" && args.includes("-diff")) {
				if (mode === "timeout") {
					await new Promise(resolve => setTimeout(resolve, 55));
					return { code: -1, stdout: "", stderr: "" };
				}
				if (mode === "dup") {
					return {
						code: 0,
						stdout: JSON.stringify({
							before_rule_findings: [],
							after_rule_findings: [
								{
									rule: "dup-code",
									file: "a/a.go",
									line: 2,
									message: "duplicated sibling helper",
									source: "astcheck:dup-code",
									severity: "error",
									symbol: "Run",
									value: 95,
								},
							],
						}),
						stderr: "",
					};
				}
				return { code: 2, stdout: "", stderr: "parse boom" };
			}
			return origExec(cmd, args, opts);
		};

		qualityGate(base.pi as never);
		const toolCall = base.handlers.get("tool_call")!;
		const toolResult = base.handlers.get("tool_result")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		stageRepoFile(repo, "parent/a/a.go", "package a\nfunc Run(x int) int { return x + 1 }\n");
		stageRepoFile(
			repo,
			"parent/a/a_test.go",
			'package a\nimport "testing"\nfunc TestRun(t *testing.T) { _ = Run(1) }\nfunc TestRunInc(t *testing.T) { _ = Run(2) }\n',
		);

		const timedOutRes = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'update Run'" } },
			ctx,
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(timedOutRes?.block ?? false, false, `expected timeout fallback, got=${JSON.stringify(timedOutRes)}`);
		const advisoryRes = (await toolResult(
			{ toolName: "bash", input: { command: "git commit -m 'update Run'" } },
			ctx,
		)) as { additionalContext?: string } | undefined;
		assert.match(advisoryRes?.additionalContext ?? "", /cross-package dup scan under parent scoped to 1 touched package/);

		mode = "dup";
		const dupRes = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'update Run'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(dupRes?.block, true);
		assert.match(dupRes?.reason ?? "", /\[universal\] parent: \+1 cross-package duplicate\(s\) under parent/);

		mode = "crash";
		const crashRes = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'update Run'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(crashRes?.block, true);
		assert.match(crashRes?.reason ?? "", /\[universal\] parent: cross-package astcheck failed \(parse boom; exit=2\)/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter12-index-commit-blocks-when-unstaged-test-file-breaks-go-compile", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/idxcompile\n\ngo 1.22\n",
		"pkg/calc.go": "package pkg\nfunc Add(a, b int) int { return a + b }\n",
		"pkg/calc_test.go": 'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal("bad") } }\n',
	});
	try {
		const { pi, handlers } = makePi();
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		stageRepoFile(repo, "pkg/calc.go", "package pkg\nfunc Add(a, b, c int) int { return a + b + c }\n");
		// Working tree test file is updated so local `go test` passes, but omitted from the staged index.
		writeRepoFile(
			repo,
			"pkg/calc_test.go",
			'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2, 3) != 6 { t.Fatal("bad") } }\n',
		);

		const blocked = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'update Add signature'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(blocked?.block, true);
		assert.match(blocked?.reason ?? "", /\[universal\] pkg: staged index snapshot fails to compile/);
		assert.match(blocked?.reason ?? "", /not enough arguments in call to Add/);

		stageRepoFile(
			repo,
			"pkg/calc_test.go",
			'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2, 3) != 6 { t.Fatal("bad") } }\n',
		);
		const allowed = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'update Add signature\n\nAllow-Test-Edit: updated args'" } },
			ctx,
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(allowed?.block ?? false, false, `expected clean staged index to pass, got=${JSON.stringify(allowed)}`);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter13-index-compile-emits-skip-advisory-on-timeout-or-worktree-failure", async () => {
	// Setup
	const repo = initRepo({
		"go.mod": "module example.com/idxskip\n\ngo 1.22\n",
		"pkg/calc.go": "package pkg\nfunc Add(a, b int) int { return a + b }\n",
		"pkg/calc_test.go": 'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal("bad") } }\n',
	});
	try {
		stageRepoFile(repo, "pkg/calc.go", "package pkg\nfunc Add(a, b int) int { return b + a }\n");
		writeRepoFile(
			repo,
			"pkg/calc_test.go",
			'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(2, 1) != 3 { t.Fatal("bad") } }\n',
		);

		const cases = [
			{
				name: "go-test-compile-timeout",
				mode: "timeout" as const,
				wantAdvisory: /\[advisory\] pkg: index Go compile check skipped \(go test -c timed out\)/,
			},
			{
				name: "git-worktree-add-failure",
				mode: "worktree-fail" as const,
				wantAdvisory: /\[advisory\] pkg: index Go compile check skipped \(worktree setup failed: fatal: worktree locked\)/,
			},
		];

		for (const tc of cases) {
			const { pi, handlers } = makePi({
				exec(cmd, args) {
					if (tc.mode === "timeout" && cmd === "go" && args[0] === "test" && args[1] === "-c") {
						return { code: -1, stdout: "", stderr: "ETIMEDOUT" };
					}
					if (tc.mode === "worktree-fail" && cmd === "git" && args[0] === "worktree" && args[1] === "add") {
						return { code: 128, stdout: "", stderr: "fatal: worktree locked\nmore details" };
					}
					return undefined;
				},
			});
			qualityGate(pi as never);
			const toolCall = handlers.get("tool_call")!;
			const toolResult = handlers.get("tool_result")!;
			const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };
			const event = { toolName: "bash", input: { command: "git commit -m 'update Add'" } };

			// Action
			const pre = (await toolCall(event, ctx)) as { block?: boolean; reason?: string } | undefined;
			const post = (await toolResult(event, ctx)) as { additionalContext?: string } | undefined;

			// Assert
			assert.notEqual(pre?.block, true, `${tc.name}: expected commit to be allowed, got=${JSON.stringify(pre)}`);
			assert.match(post?.additionalContext ?? "", tc.wantAdvisory, tc.name);
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter12-exempts-returned-exported-type-and-shared-leaf-new-package", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/leaf\n\ngo 1.22\n",
		"pkga/a.go": "package pkga\nfunc CallA(x int) int { return x }\n",
		"pkga/a_test.go": 'package pkga\nimport "testing"\nfunc TestCallA(t *testing.T) { _ = CallA(1) }\n',
		"pkgb/b.go": "package pkgb\nfunc CallB(x int) int { return x }\n",
		"pkgb/b_test.go": 'package pkgb\nimport "testing"\nfunc TestCallB(t *testing.T) { _ = CallB(1) }\n',
	});
	try {
		const leafReport = astReport({
			functions: [{ name: "Resolve", file: "leaf.go", line: 4, cyclomatic: 4, cognitive: 4, exported: true, param_count: 1 }],
		});
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				if (dir.endsWith("/leaf") && !dir.includes("quality-rev-")) {
					return { code: 0, stdout: JSON.stringify(leafReport), stderr: "" };
				}
				return { code: 0, stdout: JSON.stringify(astReport()), stderr: "" };
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		const leafSrc = [
			"package leaf",
			"type Resolved struct { Val int }",
			"func Resolve(x int) Resolved {",
			"\tif x < 0 { return Resolved{Val: -x} }",
			"\tif x == 0 { return Resolved{Val: 1} }",
			"\treturn Resolved{Val: x}",
			"}",
		].join("\n") + "\n";
		stageRepoFile(repo, "leaf/leaf.go", leafSrc);
		stageRepoFile(repo, "leaf/leaf_test.go", 'package leaf\nimport "testing"\nfunc TestResolve(t *testing.T) { _ = Resolve(1) }\n');
		stageRepoFile(repo, "pkga/a.go", 'package pkga\nimport "example.com/leaf/leaf"\nfunc CallA(x int) int { res := leaf.Resolve(x); return res.Val }\n');
		stageRepoFile(repo, "pkga/a_test.go", 'package pkga\nimport "testing"\nfunc TestCallA(t *testing.T) { _ = CallA(1) }\nfunc TestCallA2(t *testing.T) { _ = CallA(2) }\n');
		stageRepoFile(repo, "pkgb/b.go", 'package pkgb\nimport "example.com/leaf/leaf"\nfunc CallB(x int) int { res := leaf.Resolve(x); return res.Val }\n');
		stageRepoFile(repo, "pkgb/b_test.go", 'package pkgb\nimport "testing"\nfunc TestCallB(t *testing.T) { _ = CallB(1) }\nfunc TestCallB2(t *testing.T) { _ = CallB(2) }\n');

		const allowed = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'extract shared leaf package'" } },
			ctx,
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(allowed?.block ?? false, false, `expected shared leaf + returned type to pass, got=${JSON.stringify(allowed)}`);

		stageRepoFile(repo, "leaf/leaf.go", `${leafSrc}type Orphan struct{}\n`);
		const flagged = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'extract shared leaf package'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(flagged?.block, true);
		assert.match(flagged?.reason ?? "", /Over-exported symbol check:.*leaf\.Orphan/);
		assert.doesNotMatch(flagged?.reason ?? "", /leaf\.Resolved/);
		assert.doesNotMatch(flagged?.reason ?? "", /Thin new package check/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter14-coverage-gate-skipped-on-static-block-or-exhausted-deadline", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/covskip\n\ngo 1.22\n",
		".omp-quality.json": JSON.stringify({ coverageGate: "strict" }),
		"pkg/calc.go": "package pkg\nfunc Add(a, b int) int { return a + b }\n",
		"pkg/calc_test.go": 'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal("bad") } }\n',
	});
	const prevTimeout = process.env.OMP_COMMIT_GATE_TIMEOUT_MS;
	try {
		stageRepoFile(repo, "pkg/calc.go", "package pkg\nfunc Add(a, b int) int { return b + a }\n");
		stageRepoFile(
			repo,
			"pkg/calc_test.go",
			'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal("bad") } }\nfunc TestAddZero(t *testing.T) { if Add(0, 0) != 0 { t.Fatal("bad") } }\n',
		);
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };
		const event = { toolName: "bash", input: { command: "git commit -m 'update Add'" } };

		// Static blocking finding in strict mode skips coverage-gate (no `go test -coverprofile`).
		const blockingPi = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				if (!dir.includes("quality-rev-")) {
					return {
						code: 0,
						stdout: JSON.stringify(astReport({
							functions: [{ name: "Add", file: "calc.go", line: 2, cyclomatic: 14, cognitive: 18, exported: true, param_count: 2 }],
						})),
						stderr: "",
					};
				}
				return { code: 0, stdout: JSON.stringify(astReport()), stderr: "" };
			},
		});
		qualityGate(blockingPi.pi as never);
		const blocked = (await blockingPi.handlers.get("tool_call")!(event, ctx)) as { block?: boolean; reason?: string };
		assert.equal(blocked?.block, true);
		assert.equal(
			blockingPi.calls.some(c => c.cmd === "go" && c.args.some(a => a.startsWith("-coverprofile"))),
			false,
			"expected static blocking finding to skip go test -coverprofile",
		);

		// Exhausted OMP_COMMIT_GATE_TIMEOUT_MS (< 4000ms remaining) skips coverage-gate with advisory.
		process.env.OMP_COMMIT_GATE_TIMEOUT_MS = "3000";
		const deadlinePi = makePi({
			astcheck() {
				return { code: 0, stdout: JSON.stringify(astReport()), stderr: "" };
			},
		});
		qualityGate(deadlinePi.pi as never);
		const pre = (await deadlinePi.handlers.get("tool_call")!(event, ctx)) as { block?: boolean; reason?: string } | undefined;
		const post = (await deadlinePi.handlers.get("tool_result")!(event, ctx)) as { additionalContext?: string } | undefined;
		assert.notEqual(pre?.block, true, `expected deadline skip not to block, got=${JSON.stringify(pre)}`);
		assert.equal(
			deadlinePi.calls.some(c => c.cmd === "go" && c.args.some(a => a.startsWith("-coverprofile"))),
			false,
			"expected exhausted deadline to skip go test -coverprofile",
		);
		assert.match(post?.additionalContext ?? "", /skipped coverage-gate \(commit gate deadline reached\)/);
	} finally {
		if (prevTimeout === undefined) delete process.env.OMP_COMMIT_GATE_TIMEOUT_MS;
		else process.env.OMP_COMMIT_GATE_TIMEOUT_MS = prevTimeout;
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter14-real-go-test-and-compile-failures-with-timeout-identifiers-hard-block", async () => {
	const cases = [
		{
			name: "go-test-failure-named-TestRequestTimeout",
			dirtyWorktree: false,
			mockExec(cmd: string, args: string[]) {
				if (cmd === "go" && args[0] === "test" && args.some(a => a.startsWith("-coverprofile="))) {
					return { code: 1, stdout: "--- FAIL: TestRequestTimeout (0.01s)\nFAIL\texample.com/t/pkg\t0.012s\n", stderr: "" };
				}
				return undefined;
			},
			wantReason: /go test failed in touched package\(s\):[\s\S]*--- FAIL: TestRequestTimeout/,
			forbidReason: /coverage-skipped|timed out/i,
		},
		{
			name: "index-compile-undefined-timeoutMs",
			dirtyWorktree: true,
			mockExec(cmd: string, args: string[]) {
				if (cmd === "go" && args[0] === "test" && args[1] === "-c") {
					return { code: 2, stdout: "", stderr: "pkg/calc.go:2:12: undefined: timeoutMs\n" };
				}
				return undefined;
			},
			wantReason: /staged index snapshot fails to compile[\s\S]*undefined: timeoutMs/,
			forbidReason: /index-compile-skipped|timed out/i,
		},
	];

	for (const tc of cases) {
		const repo = initRepo({
			"go.mod": "module example.com/t\n\ngo 1.22\n",
			".omp-quality.json": JSON.stringify({ coverageGate: "strict" }),
			"pkg/calc.go": "package pkg\nfunc Add(a, b int) int {\n\tif a > 0 { return a + b }\n\treturn b\n}\n",
			"pkg/calc_test.go": 'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal("bad") } }\n',
		});
		try {
			stageRepoFile(repo, "pkg/calc.go", "package pkg\nfunc Add(a, b int) int {\n\tif a >= 0 { return a + b }\n\treturn b\n}\n");
			stageRepoFile(
				repo,
				"pkg/calc_test.go",
				'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal("bad") } }\nfunc TestAddZero(t *testing.T) { if Add(0, 0) != 0 { t.Fatal("bad") } }\n',
			);
			if (tc.dirtyWorktree) {
				writeRepoFile(repo, "pkg/calc.go", "package pkg\nfunc Add(a, b int) int { return a + b + 1 }\n");
			}
			const { pi, handlers } = makePi({
				exec: tc.mockExec,
				astcheck(args) {
					const dir = args[1] ?? "";
					const cog = dir.includes("quality-rev-") ? 2 : 3;
					return {
						code: 0,
						stdout: JSON.stringify(astReport({
							functions: [{ name: "Add", file: "calc.go", line: 2, cyclomatic: cog, cognitive: cog, exported: true, param_count: 2 }],
						})),
						stderr: "",
					};
				},
			});
			qualityGate(pi as never);
			const res = (await handlers.get("tool_call")!(
				{ toolName: "bash", input: { command: "git commit -m 'update Add' -m 'Allow-Test-Edit: test'" } },
				{ cwd: repo, hasUI: false, ui: { notify() {} } },
			)) as { block?: boolean; reason?: string };

			assert.equal(res?.block, true, `${tc.name}: expected hard block, got=${JSON.stringify(res)}`);
			assert.match(res?.reason ?? "", tc.wantReason, tc.name);
			assert.doesNotMatch(res?.reason ?? "", tc.forbidReason, tc.name);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	}
});

test("iter14-snapshot-git-timeout-allows-commit-with-skipped-advisory", async () => {
	const cases = [
		{ name: "git-show-timeout", subcmd: "show" },
		{ name: "git-ls-tree-timeout", subcmd: "ls-tree" },
	];

	for (const tc of cases) {
		const repo = initRepo({
			"go.mod": "module example.com/snaptout\n\ngo 1.22\n",
			"pkg/a.go": "package pkg\n//nolint:gocyclo\nfunc Run(x int) int { return x }\n",
			"pkg/a_test.go": 'package pkg\nimport "testing"\nfunc TestRun(t *testing.T) { _ = Run(1) }\n',
		});
		try {
			stageRepoFile(repo, "pkg/a.go", "package pkg\n//nolint:gocyclo\nfunc Run(x int) int { return x + 1 }\n");
			stageRepoFile(
				repo,
				"pkg/a_test.go",
				'package pkg\nimport "testing"\nfunc TestRun(t *testing.T) { _ = Run(1) }\nfunc TestRun2(t *testing.T) { _ = Run(2) }\n',
			);
			const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };
			const event = { toolName: "bash", input: { command: "git commit -m 'update Run' -m 'Allow-Test-Edit: test'" } };
			const { pi, handlers } = makePi({
				exec(cmd, args) {
					if (cmd === "git" && args[0] === tc.subcmd) {
						return { code: -1, stdout: "", stderr: "ETIMEDOUT" };
					}
					return undefined;
				},
			});
			qualityGate(pi as never);
			const pre = (await handlers.get("tool_call")!(event, ctx)) as { block?: boolean; reason?: string } | undefined;
			const post = (await handlers.get("tool_result")!(event, ctx)) as { additionalContext?: string } | undefined;

			assert.notEqual(pre?.block, true, `${tc.name}: expected snapshot timeout not to block, got=${JSON.stringify(pre)}`);
			assert.match(post?.additionalContext ?? "", /skipped commit-snapshot \(commit gate deadline reached\)/, tc.name);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	}
});

test("iter15-staged-config-and-script-hardcoded-paths-hard-block", async () => {
	const repo = initRepo({
		"scripts/deploy.sh": "#!/usr/bin/env bash\necho ok\n",
		"config.yaml": "mode: prod\n",
	});
	try {
		stageRepoFile(
			repo,
			"scripts/deploy.sh",
			"#!/usr/bin/env bash\n# /Users/bob/ignored\nexport BIN=~/go/bin\nexport BREW=/home/linuxbrew/.linuxbrew/bin\n",
		);
		stageRepoFile(repo, "config.yaml", 'mode: prod\nroot: "/Users/alice/work"\n');
		const { pi, handlers } = makePi({});
		qualityGate(pi as never);
		const blocked = (await handlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "git commit -m 'add script and config'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };

		assert.equal(blocked?.block, true, `expected hard block, got=${JSON.stringify(blocked)}`);
		assert.match(blocked?.reason ?? "", /deploy\.sh:3 \[90%\] no-hardcoded-path:.*~\/go\/bin/);
		assert.match(blocked?.reason ?? "", /\[90%\] no-hardcoded-path:.*config\.yaml:2.*\/Users\/alice\/work/);
		assert.doesNotMatch(blocked?.reason ?? "", /bob\/ignored|linuxbrew/);

		stageRepoFile(repo, "scripts/deploy.sh", "#!/usr/bin/env bash\nexport BIN=$HOME/go/bin\n");
		stageRepoFile(repo, "config.yaml", 'mode: prod\nroot: "$APP_ROOT"\n');
		const clean = await handlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "git commit -m 'fix paths'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(clean, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter15-under-tested-refactor-hard-blocks-strict-even-with-no-tests-trailer", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/utr\n\ngo 1.22\n",
		".omp-quality.json": JSON.stringify({ coverageGate: "strict" }),
		"pkg/a.go": "package pkg\nfunc Work(x int) int {\n\tif x > 0 { return 1 }\n\treturn 0\n}\n",
		"pkg/a_test.go": 'package pkg\nimport "testing"\nfunc TestWork(t *testing.T) { if Work(1) != 1 || Work(0) != 0 { t.Fatal("bad") } }\n',
	});
	try {
		stageRepoFile(repo, "pkg/a.go", "package pkg\nfunc Work(x int) int {\n\tif x >= 1 { return 1 }\n\treturn 0\n}\n");
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				const isBase = dir.includes("quality-rev-");
				return {
					code: 0,
					stdout: JSON.stringify(astReport({
						functions: [{ name: "Work", file: "a.go", line: 2, cyclomatic: isBase ? 10 : 3, cognitive: isBase ? 35 : 5, exported: true, param_count: 1 }],
					})),
					stderr: "",
				};
			},
		});
		qualityGate(pi as never);
		const res = (await handlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "git commit -m 'refactor Work' -m 'No-Tests: pure refactor'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };

		assert.equal(res?.block, true, `expected hard block despite No-Tests trailer, got=${JSON.stringify(res)}`);
		assert.match(res?.reason ?? "", /refactored -30 cognitive complexity with 0 added test lines/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter18-amend-preserves-committed-tests-against-session-base", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/amendbase\n\ngo 1.22\n",
		"pkg/a.go": "package pkg\nfunc Work(x int) int {\n\tif x > 0 {\n\t\tif x > 10 {\n\t\t\treturn 2\n\t\t}\n\t\treturn 1\n\t}\n\treturn 0\n}\n",
		"pkg/a_test.go": 'package pkg\nimport "testing"\nfunc TestWork(t *testing.T) {\n\tif Work(1) != 1 {\n\t\tt.Fatal("bad")\n\t}\n}\n',
	});
	try {
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				const isBase = dir.includes("quality-rev-");
				return {
					code: 0,
					stdout: JSON.stringify(astReport({
						functions: [{ name: "Work", file: "a.go", line: 2, cyclomatic: isBase ? 10 : 3, cognitive: isBase ? 20 : 4, exported: true, param_count: 1 }],
					})),
					stderr: "",
				};
			},
		});
		qualityGate(pi as never);

		stageRepoFile(repo, "pkg/a.go", "package pkg\nfunc Work(x int) int {\n\tif x > 10 {\n\t\treturn 2\n\t}\n\tif x > 0 {\n\t\treturn 1\n\t}\n\treturn 0\n}\n");
		stageRepoFile(
			repo,
			"pkg/a_test.go",
			'package pkg\nimport "testing"\nfunc TestWork(t *testing.T) {\n\tif Work(1) != 1 {\n\t\tt.Fatal("bad")\n\t}\n}\nfunc TestWorkHigh(t *testing.T) {\n\tif Work(11) != 2 {\n\t\tt.Fatal("bad")\n\t}\n}\n',
		);
		const first = await handlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "git commit -m 'refactor Work with table tests'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(first, undefined, `expected initial commit with tests to pass, got=${JSON.stringify(first)}`);
		gitRun(repo, ["commit", "-m", "refactor Work with table tests"]);

		writeRepoFile(repo, "pkg/a.go", "package pkg\nfunc Work(x int) int {\n\tif x >= 11 {\n\t\treturn 2\n\t}\n\tif x > 0 {\n\t\treturn 1\n\t}\n\treturn 0\n}\n");
		const amend = await handlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "git add pkg/a.go && git commit --amend --no-edit" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(amend, undefined, `expected --amend to retain committed tests from sessionBase..HEAD, got=${JSON.stringify(amend)}`);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter18-working-git-files-propagates-session-base-diff-failure", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/differr\n\ngo 1.22\n",
		"pkg/a.go": "package pkg\nfunc Work() int { return 1 }\n",
		"pkg/a_test.go": 'package pkg\nimport "testing"\nfunc TestWork(t *testing.T) { _ = Work() }\n',
	});
	try {
		let failBaseDiff = false;
		const { pi, handlers } = makePi({
			exec(cmd, args) {
				if (failBaseDiff && cmd === "git" && args[0] === "diff" && args[1] === "--name-only") {
					return { code: 128, stdout: "", stderr: "fatal: bad object deadbeef\n" };
				}
				return undefined;
			},
		});
		qualityGate(pi as never);

		stageRepoFile(repo, "pkg/a.go", "package pkg\nfunc Work() int { return 2 }\n");
		await handlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "git commit -m 'step 1'" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		gitRun(repo, ["commit", "-m", "step 1"]);

		failBaseDiff = true;
		writeRepoFile(repo, "pkg/a.go", "package pkg\nfunc Work() int { return 3 }\n");
		const blocked = (await handlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "git add pkg/a.go && git commit --amend --no-edit" } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };

		assert.equal(blocked?.block, true, `expected failed base-rev diff to block commit, got=${JSON.stringify(blocked)}`);
		assert.match(blocked?.reason ?? "", /git diff failed \(fatal: bad object deadbeef\)/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter22-headless-pause-block-emits-non-blocking-confirmation-footer-and-passes-on-retry", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/pausefooter\n\ngo 1.22\n",
		"pkg/a.go": "package pkg\nfunc Work() int { return 1 }\n",
		"pkg/a_test.go": 'package pkg\nimport "testing"\nfunc TestWork(t *testing.T) { _ = Work() }\n',
	});
	try {
		const baseFuncs = [
			{ name: "Work", file: "pkg/a.go", line: 2, cyclomatic: 14, cognitive: 22, exported: true, param_count: 0 },
		];
		const curFuncs = [
			{ name: "Work", file: "pkg/a.go", line: 2, cyclomatic: 12, cognitive: 18, exported: true, param_count: 0 },
		];
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => {
				const isBase = args.some(a => a.includes("quality-rev-"));
				return {
					code: 0,
					stdout: JSON.stringify(astReport({ functions: isBase ? baseFuncs : curFuncs })),
					stderr: "",
				};
			},
		});
		qualityGate(pi as never);
		const toolCall = handlers.get("tool_call")!;

		stageRepoFile(repo, "pkg/a.go", "package pkg\nfunc Work() int { return 2 }\n");
		stageRepoFile(
			repo,
			"pkg/a_test.go",
			'package pkg\nimport "testing"\nfunc TestWork(t *testing.T) { _ = Work() }\nfunc TestWorkReturnsTwo(t *testing.T) { if Work() != 2 { t.Fatal() } }\n',
		);

		const first = (await toolCall(
			{ toolName: "eval", input: { code: 'await d.commit("refactor: shrink Work")' } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(first?.block, true);
		assert.match(first?.reason ?? "", /Advisory review \(1 high-confidence advisory finding/);
		assert.match(first?.reason ?? "", /re-running git commit on unchanged files/);
		assert.doesNotMatch(first?.reason ?? "", /Fix the blocking findings above/);

		const unchanged = (await toolCall(
			{ toolName: "eval", input: { code: 'await d.commit("refactor: shrink Work")' } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(unchanged?.block, true);

		const wrongWaiver = (await toolCall(
			{ toolName: "eval", input: { code: 'await d.commit("refactor: shrink Work\\n\\nAllow-Advisory: low-yield-test-bloat:pkg boundary fixture")' } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(wrongWaiver?.block, true, "mismatched Allow-Advisory rule must not clear residual-touched-hotspot");

		const retry = await toolCall(
			{ toolName: "eval", input: { code: 'await d.commit("refactor: shrink Work\\n\\nAllow-Advisory: residual-touched-hotspot:Work core state machine")' } },
			{ cwd: repo, hasUI: false, ui: { notify() {} } },
		);
		assert.equal(retry, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter26-followup-commit-inherits-only-allow-slicing-and-still-pauses-new-test-deletion", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/iter26\n\ngo 1.22\n",
		"pkg/preexisting.go": "package pkg\nfunc Pre() int { return 1 }\n",
		"pkg/a.go": "package pkg\nfunc Run() int { return 1 }\n",
		"pkg/a_test.go": [
			"package pkg",
			'import "testing"',
			"func TestRunA(t *testing.T) { if Run() != 1 { t.Fatal() } }",
			"func TestRunB(t *testing.T) { _ = Run() }",
			"",
		].join("\n"),
	});
	try {
		writeRepoFile(repo, "pkg/preexisting.go", "package pkg\nfunc Pre() int { return 2 }\n");
		const baseFuncs = [
			{ name: "Run", file: "pkg/a.go", line: 2, cyclomatic: 5, cognitive: 20, exported: true, param_count: 0 },
		];
		const curFuncs = [
			{ name: "Run", file: "pkg/a.go", line: 2, cyclomatic: 5, cognitive: 4, exported: true, param_count: 0 },
			{ name: "h1", file: "pkg/a.go", line: 8, cyclomatic: 4, cognitive: 2, exported: false, param_count: 0 },
			{ name: "h2", file: "pkg/a.go", line: 14, cyclomatic: 4, cognitive: 2, exported: false, param_count: 0 },
			{ name: "h3", file: "pkg/a.go", line: 20, cyclomatic: 4, cognitive: 2, exported: false, param_count: 0 },
		];
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => {
				const isBase = args.some(a => a.includes("quality-rev-"));
				return {
					code: 0,
					stdout: JSON.stringify(astReport({ functions: isBase ? baseFuncs : curFuncs })),
					stderr: "",
				};
			},
		});
		qualityGate(pi as never);
		const onStart = handlers.get("session_start")!;
		const onCall = handlers.get("tool_call")!;
		const onStop = handlers.get("session_stop")!;
		const headlessCtx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		await onStart({}, headlessCtx);

		// 1) Headless edit WITHOUT any commit attempt never triggers dirty-stop continuation.
		stageRepoFile(repo, "pkg/a.go", "package pkg\nfunc Run() int { return 2 }\n");
		stageRepoFile(
			repo,
			"pkg/a_test.go",
			[
				"package pkg",
				'import "testing"',
				"func TestRunA(t *testing.T) { if Run() != 2 { t.Fatal() } }",
				"func TestRunB(t *testing.T) { _ = Run() }",
				"",
			].join("\n"),
		);
		assert.equal(await onStop({}, headlessCtx), undefined);

		// 2) First commit pauses for Allow-Slicing + Allow-Test-Edit, arming dirty-stop on uncommitted files.
		const paused = (await onCall(
			{ toolName: "bash", input: { command: "git commit -m 'refactor: split Run'" } },
			headlessCtx,
		)) as { block?: boolean; reason?: string };
		assert.equal(paused?.block, true);
		assert.match(paused?.reason ?? "", /Micro-helper slicing check/);

		const stopCont = (await onStop({}, headlessCtx)) as { continue?: boolean; additionalContext?: string };
		assert.equal(stopCont?.continue, true);
		assert.match(stopCont?.additionalContext ?? "", /pkg\/a\.go/);
		assert.doesNotMatch(stopCont?.additionalContext ?? "", /preexisting\.go/);

		// 3) Commit #1 lands with Allow-Slicing + Allow-Test-Edit (editing TestRunA).
		const msg1 = "refactor: split Run\n\nAllow-Slicing: cohesive steps\nAllow-Test-Edit: updated TestRunA expectation";
		const commit1 = await onCall(
			{ toolName: "bash", input: { command: `git commit -m "${msg1}"` } },
			headlessCtx,
		);
		assert.equal(commit1, undefined);
		gitRun(repo, ["commit", "-m", msg1]);

		// 4) Benign production-only Commit #2 inherits Allow-Slicing and does NOT re-prompt Commit #1's already-committed TestRunA edit.
		stageRepoFile(repo, "pkg/a.go", "package pkg\nfunc Run() int { return 3 }\n");
		const benignCommit2 = await onCall(
			{ toolName: "eval", input: { code: 'await d.commit("fix: adjust return value")' } },
			headlessCtx,
		);
		assert.equal(benignCommit2, undefined);

		// 5) Commit #2 that newly deletes TestRunB MUST still pause for Allow-Test-Edit (Commit #1's Allow-Test-Edit does not waive new deletions).
		stageRepoFile(
			repo,
			"pkg/a_test.go",
			[
				"package pkg",
				'import "testing"',
				"func TestRunA(t *testing.T) { if Run() != 3 { t.Fatal() } }",
				"",
			].join("\n"),
		);
		const deleteTestCommit2 = (await onCall(
			{ toolName: "eval", input: { code: 'await d.commit("fix: drop TestRunB")' } },
			headlessCtx,
		)) as { block?: boolean; reason?: string };
		assert.equal(deleteTestCommit2?.block, true);
		assert.match(deleteTestCommit2?.reason ?? "", /Test-case change check:.*TestRunB/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter26-partial-eval-commit-detects-omitted-hunks-compiles-head-and-suppresses-verified-notice", async () => {
	const repo = initRepo({
		"submod/go.mod": "module example.com/submod\n\ngo 1.22\n",
		"submod/pkg/calc.go": "package pkg\nfunc Add(a, b int) int { return a + b }\n",
		"submod/pkg/calc_test.go": 'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal() } }\n',
	});
	try {
		const funcs = [
			{ name: "Add", file: "submod/pkg/calc.go", line: 2, cyclomatic: 2, cognitive: 2, exported: true, param_count: 2 },
		];
		const { pi, handlers } = makePi({
			astcheck: () => ({
				code: 0,
				stdout: JSON.stringify(astReport({ functions: funcs })),
				stderr: "",
			}),
		});
		qualityGate(pi as never);
		const onStart = handlers.get("session_start")!;
		const onCall = handlers.get("tool_call")!;
		const onResult = handlers.get("tool_result")!;
		const onStop = handlers.get("session_stop")!;
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		await onStart({}, ctx);

		// Simulate commit.draft() where worktree compiles cleanly (Add calls helperSum),
		// but draft omits the helperSum hunk in calc.go while committing the call site on HEAD!
		writeRepoFile(
			repo,
			"submod/pkg/calc.go",
			"package pkg\nfunc Add(a, b int) int { return helperSum(a, b) }\nfunc helperSum(a, b int) int { return a + b }\n",
		);
		writeRepoFile(
			repo,
			"submod/pkg/calc_test.go",
			'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal() } }\nfunc TestAddZero(t *testing.T) { if Add(0, 0) != 0 { t.Fatal() } }\n',
		);

		const commitEvent = { toolName: "eval", input: { code: 'await d.commit("refactor: extract helperSum")' } };
		const pre = await onCall(commitEvent, ctx);
		assert.equal(pre, undefined);

		// Simulate partial commit on HEAD missing `helperSum` definition, while full calc.go stays in worktree.
		stageRepoFile(repo, "submod/pkg/calc.go", "package pkg\nfunc Add(a, b int) int { return helperSum(a, b) }\n");
		stageRepoFile(
			repo,
			"submod/pkg/calc_test.go",
			'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal() } }\nfunc TestAddZero(t *testing.T) { if Add(0, 0) != 0 { t.Fatal() } }\n',
		);
		gitRun(repo, ["commit", "-m", "refactor: extract helperSum"]);
		writeRepoFile(
			repo,
			"submod/pkg/calc.go",
			"package pkg\nfunc Add(a, b int) int { return helperSum(a, b) }\nfunc helperSum(a, b int) int { return a + b }\n",
		);

		const post = (await onResult({ ...commitEvent, isError: false }, ctx)) as { additionalContext?: string };
		assert.match(post?.additionalContext ?? "", /Partial commit detected on HEAD/);
		assert.match(post?.additionalContext ?? "", /submod\/pkg\/calc\.go/);
		assert.match(post?.additionalContext ?? "", /committed HEAD snapshot fails to compile after partial commit/);
		assert.match(post?.additionalContext ?? "", /helperSum/);
		assert.doesNotMatch(post?.additionalContext ?? "", /Commit verified on HEAD/);

		// Headless session_stop must also refuse to exit cleanly after the partial commit.
		const stopCont = (await onStop({}, ctx)) as { continue?: boolean; additionalContext?: string };
		assert.equal(stopCont?.continue, true);
		assert.match(stopCont?.additionalContext ?? "", /submod\/pkg\/calc\.go/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter27-eval-commit-ignores-preexisting-dirty-files-and-fails-closed-when-git-diff-errors", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/preclean\n\ngo 1.22\n",
		"pkg/user_wip.go": "package pkg\nfunc UserWIP() int { return 1 }\n",
		"pkg/feature.go": "package pkg\nfunc Feature() int { return 1 }\n",
		"pkg/feature_test.go": 'package pkg\nimport "testing"\nfunc TestFeature(t *testing.T) { if Feature() != 1 { t.Fatal() } }\n',
	});
	try {
		// Pre-existing user edit present before session_start (even in interactive UI mode).
		writeRepoFile(repo, "pkg/user_wip.go", "package pkg\nfunc UserWIP() int { return 99 }\n");
		let failPostDiff = false;
		const baseFuncs = [
			{ name: "Feature", file: "pkg/feature.go", line: 2, cyclomatic: 2, cognitive: 2, exported: true, param_count: 0 },
		];
		const curFuncs = [
			{ name: "Feature", file: "pkg/feature.go", line: 2, cyclomatic: 4, cognitive: 8, exported: true, param_count: 0 },
		];
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => ({
				code: 0,
				stdout: JSON.stringify(
					astReport({
						functions: args.some(a => a.includes("quality-rev-")) ? baseFuncs : curFuncs,
					}),
				),
				stderr: "",
			}),
			exec(cmd, args) {
				if (failPostDiff && cmd === "git" && args[0] === "status" && args[1] === "--porcelain") {
					return { code: 128, stdout: "", stderr: "fatal: git status failed" };
				}
				return undefined;
			},
		});
		qualityGate(pi as never);
		const onStart = handlers.get("session_start")!;
		const onCall = handlers.get("tool_call")!;
		const onResult = handlers.get("tool_result")!;
		const uiCtx = { cwd: repo, hasUI: true, ui: { notify() {} } };

		await onStart({}, uiCtx);

		// Agent updates Feature() + adds TestFeatureNonZero (leaving TestFeature untouched and pkg/user_wip.go dirty).
		writeRepoFile(
			repo,
			"pkg/feature.go",
			"package pkg\nfunc Feature() int { return 1 }\nfunc helper() int { return 2 }\n",
		);
		writeRepoFile(
			repo,
			"pkg/feature_test.go",
			'package pkg\nimport "testing"\nfunc TestFeature(t *testing.T) { if Feature() != 1 { t.Fatal() } }\nfunc TestFeatureHelper(t *testing.T) { if helper() != 2 { t.Fatal() } }\n',
		);

		const commitEvent = { toolName: "eval", input: { code: 'await d.commit("feat: add helper")' } };
		assert.equal(await onCall(commitEvent, uiCtx), undefined);
		gitRun(repo, ["add", "pkg/feature.go", "pkg/feature_test.go"]);
		gitRun(repo, ["commit", "-m", "feat: add helper"]);

		const cleanPost = (await onResult({ ...commitEvent, isError: false }, uiCtx)) as { additionalContext?: string } | undefined;
		assert.doesNotMatch(cleanPost?.additionalContext ?? "", /Partial commit|amend HEAD|user_wip\.go/);
		assert.match(cleanPost?.additionalContext ?? "", /Commit verified on HEAD/);

		// Now verify fail-closed behavior if post-commit `git status --porcelain` errors on a newly edited file.
		writeRepoFile(
			repo,
			"pkg/feature.go",
			"package pkg\nfunc Feature() int { return 1 }\nfunc helper() int { return 3 }\n",
		);
		writeRepoFile(
			repo,
			"pkg/feature_test.go",
			'package pkg\nimport "testing"\nfunc TestFeature(t *testing.T) { if Feature() != 1 { t.Fatal() } }\nfunc TestFeatureHelper(t *testing.T) { if helper() != 3 { t.Fatal() } }\n',
		);
		const commitEvent2 = { toolName: "eval", input: { code: 'await d.commit("feat: bump helper", ["Allow-Test-Edit: updated TestFeatureHelper"])' } };
		assert.equal(await onCall(commitEvent2, uiCtx), undefined);
		gitRun(repo, ["add", "pkg/feature.go", "pkg/feature_test.go"]);
		gitRun(repo, ["commit", "-m", "feat: bump Feature"]);
		failPostDiff = true;

		const failedDiffPost = (await onResult({ ...commitEvent2, isError: false }, uiCtx)) as { additionalContext?: string };
		assert.match(failedDiffPost?.additionalContext ?? "", /Post-commit worktree diff check skipped/);
		assert.doesNotMatch(failedDiffPost?.additionalContext ?? "", /Commit verified on HEAD/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter28-catches-broken-head-partial-commit-in-other-worktree-and-on-predirty-agent-edited-file", async () => {
	const cwdRepo = initRepo({
		"go.mod": "module example.com/cwd\n\ngo 1.22\n",
		"pkg/noop.go": "package pkg\nfunc Noop() int { return 1 }\n",
	});
	const otherRepo = initRepo({
		"go.mod": "module example.com/other\n\ngo 1.22\n",
		"pkg/calc.go": "package pkg\nfunc Add(a, b int) int { return a + b }\n",
		"pkg/calc_test.go": 'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal() } }\n',
	});
	const preDirtyRepo = initRepo({
		"go.mod": "module example.com/predirty\n\ngo 1.22\n",
		"pkg/calc.go": "package pkg\nfunc Add(a, b int) int { return a + b }\n",
		"pkg/calc_test.go": 'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal() } }\n',
	});
	try {
		const baseFuncs = [
			{ name: "Add", file: "pkg/calc.go", line: 2, cyclomatic: 2, cognitive: 2, exported: true, param_count: 2 },
		];
		const curFuncs = [
			{ name: "Add", file: "pkg/calc.go", line: 2, cyclomatic: 4, cognitive: 8, exported: true, param_count: 2 },
		];
		const { pi, handlers } = makePi({
			astcheck: (args: string[]) => ({
				code: 0,
				stdout: JSON.stringify(
					astReport({
						functions: args.some(a => a.includes("quality-rev-")) ? baseFuncs : curFuncs,
					}),
				),
				stderr: "",
			}),
		});
		qualityGate(pi as never);
		const onStart = handlers.get("session_start")!;
		const onCall = handlers.get("tool_call")!;
		const onResult = handlers.get("tool_result")!;

		// Case 1: Commit in `otherRepo` (!== ctx.cwd) with no prior baseline in `otherRepo`, omitting `helperSum` so HEAD fails to compile.
		const otherCtx = { cwd: cwdRepo, hasUI: true, ui: { notify() {} } };
		await onStart({}, otherCtx);
		writeRepoFile(
			otherRepo,
			"pkg/calc.go",
			"package pkg\nfunc Add(a, b int) int { return helperSum(a, b) }\nfunc helperSum(a, b int) int { return a + b }\n",
		);
		writeRepoFile(
			otherRepo,
			"pkg/calc_test.go",
			'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal() } }\nfunc TestAddZero(t *testing.T) { if Add(0, 0) != 0 { t.Fatal() } }\n',
		);
		const otherCommitEvent = {
			toolName: "bash",
			input: { command: `cd "${otherRepo}" && git commit -a -m "refactor: extract helperSum"` },
		};
		assert.equal(await onCall(otherCommitEvent, otherCtx), undefined);
		stageRepoFile(otherRepo, "pkg/calc.go", "package pkg\nfunc Add(a, b int) int { return helperSum(a, b) }\n");
		stageRepoFile(
			otherRepo,
			"pkg/calc_test.go",
			'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal() } }\nfunc TestAddZero(t *testing.T) { if Add(0, 0) != 0 { t.Fatal() } }\n',
		);
		gitRun(otherRepo, ["commit", "-m", "refactor: extract helperSum"]);
		writeRepoFile(
			otherRepo,
			"pkg/calc.go",
			"package pkg\nfunc Add(a, b int) int { return helperSum(a, b) }\nfunc helperSum(a, b int) int { return a + b }\n",
		);

		const otherPost = (await onResult({ ...otherCommitEvent, isError: false }, otherCtx)) as { additionalContext?: string };
		assert.match(otherPost?.additionalContext ?? "", /Partial commit detected on HEAD/);
		assert.match(otherPost?.additionalContext ?? "", /helperSum/);
		assert.doesNotMatch(otherPost?.additionalContext ?? "", /Commit verified on HEAD/);

		// Case 2: `pkg/calc.go` was ALREADY dirty before `session_start`, then the agent also edits `pkg/calc.go` and omits `helperSum` on commit.
		writeRepoFile(preDirtyRepo, "pkg/calc.go", "package pkg\n// user note\nfunc Add(a, b int) int { return a + b }\n");
		const preDirtyCtx = { cwd: preDirtyRepo, hasUI: false, ui: { notify() {} } };
		await onStart({}, preDirtyCtx);

		writeRepoFile(
			preDirtyRepo,
			"pkg/calc.go",
			"package pkg\n// user note\nfunc Add(a, b int) int { return helperSum(a, b) }\nfunc helperSum(a, b int) int { return a + b }\n",
		);
		writeRepoFile(
			preDirtyRepo,
			"pkg/calc_test.go",
			'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal() } }\nfunc TestAddZero(t *testing.T) { if Add(0, 0) != 0 { t.Fatal() } }\n',
		);
		const preDirtyCommitEvent = { toolName: "eval", input: { code: 'await d.commit("refactor: extract helperSum")' } };
		assert.equal(await onCall(preDirtyCommitEvent, preDirtyCtx), undefined);
		stageRepoFile(
			preDirtyRepo,
			"pkg/calc.go",
			"package pkg\n// user note\nfunc Add(a, b int) int { return helperSum(a, b) }\n",
		);
		stageRepoFile(
			preDirtyRepo,
			"pkg/calc_test.go",
			'package pkg\nimport "testing"\nfunc TestAdd(t *testing.T) { if Add(1, 2) != 3 { t.Fatal() } }\nfunc TestAddZero(t *testing.T) { if Add(0, 0) != 0 { t.Fatal() } }\n',
		);
		gitRun(preDirtyRepo, ["commit", "-m", "refactor: extract helperSum"]);
		writeRepoFile(
			preDirtyRepo,
			"pkg/calc.go",
			"package pkg\n// user note\nfunc Add(a, b int) int { return helperSum(a, b) }\nfunc helperSum(a, b int) int { return a + b }\n",
		);

		const preDirtyPost = (await onResult({ ...preDirtyCommitEvent, isError: false }, preDirtyCtx)) as { additionalContext?: string };
		assert.match(preDirtyPost?.additionalContext ?? "", /Partial commit detected on HEAD/);
		assert.match(preDirtyPost?.additionalContext ?? "", /helperSum/);
		assert.doesNotMatch(preDirtyPost?.additionalContext ?? "", /Commit verified on HEAD/);
	} finally {
		rmSync(cwdRepo, { recursive: true, force: true });
		rmSync(otherRepo, { recursive: true, force: true });
		rmSync(preDirtyRepo, { recursive: true, force: true });
	}
});

test("hard-blocked-commit-omits-retry-to-proceed-advisory-pause-and-forbids-unchanged-retry-on-stop", async () => {
	// Setup
	const repo = initRepo({
		"pkg/a.go": "package pkg\nfunc Run() int { return 1 }\n",
		"pkg/a_test.go": 'package pkg\nimport "testing"\nfunc TestRun(t *testing.T) { if Run() != 1 { t.Fatal() } }\n',
	});
	try {
		const baseReport = astReport({
			functions: [{ file: "a.go", name: "Run", line: 2, cyclomatic: 1, cognitive: 0, exported: true }],
		});
		const hardBlockedWithHighAdvisory = astReport({
			functions: [{ file: "a.go", name: "Run", line: 2, cyclomatic: 1, cognitive: 0, exported: true }],
			nolints: [{ file: "a.go", line: 2, directive: "//nolint:gocyclo" }],
			rule_findings: [
				{
					rule: "dup-code",
					file: "a.go",
					line: 2,
					severity: "advisory",
					source: "astcheck:dup-code:parallel-method",
					symbol: "Run|Other",
					value: 88,
					message: "parallel receiver methods Run (a.go) and Other (b.go) duplicate logic (overlap=0.82)",
				},
			],
		});
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				const rep = dir.includes("quality-rev-") ? baseReport : hardBlockedWithHighAdvisory;
				return { code: 0, stdout: JSON.stringify(rep), stderr: "" };
			},
		});
		qualityGate(pi as never);
		const onStart = handlers.get("session_start")!;
		const onCall = handlers.get("tool_call")!;
		const onStop = handlers.get("session_stop")!;
		const headlessCtx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		// Action
		await onStart({}, headlessCtx);
		stageRepoFile(repo, "pkg/a.go", "package pkg\n//nolint:gocyclo\nfunc Run() int { return 2 }\n");
		const blocked = (await onCall(
			{ toolName: "eval", input: { code: 'await d.commit("refactor: update Run")' } },
			headlessCtx,
		)) as { block?: boolean; reason?: string };
		const stopCont = (await onStop({}, headlessCtx)) as { continue?: boolean; additionalContext?: string };

		// Assert
		assert.equal(blocked?.block, true);
		assert.doesNotMatch(blocked?.reason ?? "", /Advisory review/);
		assert.doesNotMatch(blocked?.reason ?? "", /retry git commit to proceed/);
		assert.match(blocked?.reason ?? "", /Do NOT re-run git commit or commit\.draft\(\) on unchanged files/);
		assert.equal(stopCont?.continue, true);
		assert.match(stopCont?.additionalContext ?? "", /HARD BLOCKERS — do NOT re-run git commit or commit\.draft\(\) on unchanged files/);
		assert.doesNotMatch(stopCont?.additionalContext ?? "", /re-run your commit command now/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("unchanged-retry-after-advisory-pause-never-double-pauses-when-late-advisory-arrives", async () => {
	// Setup
	const repo = initRepo({
		"pkg/a.go": "package pkg\nfunc Run() int { return 1 }\n",
		"pkg/a_test.go": 'package pkg\nimport "testing"\nfunc TestRun(t *testing.T) { if Run() != 1 { t.Fatal() } }\n',
	});
	try {
		const baseReport = astReport({
			functions: [{ file: "a.go", name: "Run", line: 2, cyclomatic: 1, cognitive: 0, exported: true }],
		});
		let callCount = 0;
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				if (dir.includes("quality-rev-")) return { code: 0, stdout: JSON.stringify(baseReport), stderr: "" };
				callCount += 1;
				const findings: Array<Record<string, unknown>> = [
					{
						rule: "dup-code",
						file: "a.go",
						line: 2,
						severity: "advisory",
						source: "astcheck:dup-code:parallel-method",
						symbol: "Run|Other",
						value: 88,
						message: "parallel methods Run and Other (overlap=0.82)",
					},
				];
				if (callCount >= 2) {
					findings.push({
						rule: "uncovered-diff-blocks",
						file: "a.go",
						line: 2,
						severity: "advisory",
						source: "quality-gate:uncovered-diff-blocks",
						symbol: "pkg",
						value: 83,
						message: "uncovered diff blocks on warm retry",
					});
				}
				return {
					code: 0,
					stdout: JSON.stringify(
						astReport({
							functions: [{ file: "a.go", name: "Run", line: 2, cyclomatic: 1, cognitive: 0, exported: true }],
							rule_findings: findings,
						}),
					),
					stderr: "",
				};
			},
		});
		qualityGate(pi as never);
		const onStart = handlers.get("session_start")!;
		const onCall = handlers.get("tool_call")!;
		const headlessCtx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		// Action
		await onStart({}, headlessCtx);
		stageRepoFile(repo, "pkg/a.go", "package pkg\nfunc Run() int { return 2 }\n");
		const firstPause = (await onCall(
			{ toolName: "eval", input: { code: 'await d.commit("refactor: update Run")' } },
			headlessCtx,
		)) as { block?: boolean; reason?: string };
		const unchangedRetry = await onCall(
			{ toolName: "eval", input: { code: 'await d.commit("refactor: update Run")' } },
			headlessCtx,
		);

		const wrongWaiver = await onCall(
			{ toolName: "eval", input: { code: 'await d.commit("refactor: update Run\\n\\nAllow-Advisory: uncovered-diff-blocks:pkg warm fallback")' } },
			headlessCtx,
		);
		const waivedRetry = await onCall(
			{
				toolName: "eval",
				input: {
					code: 'await d.commit("refactor: update Run\\n\\nAllow-Advisory: dup-code:Run|Other distinct domain methods\\nAllow-Advisory: uncovered-diff-blocks:pkg warm fallback")',
				},
			},
			headlessCtx,
		);

		// Assert
		assert.equal(firstPause?.block, true);
		assert.match(firstPause?.reason ?? "", /Advisory review/);
		assert.equal((unchangedRetry as { block?: boolean } | undefined)?.block, true, "zero-edit retry must stay blocked");
		assert.equal((wrongWaiver as { block?: boolean } | undefined)?.block, true, "mismatched Allow-Advisory never blanket-clears dup-code");
		assert.equal(waivedRetry, undefined, "matching per-item Allow-Advisory waiver passes cleanly");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("partial-commit-omitting-untracked-test-file-emits-standard-note-and-dirty-stop-runs-in-ui", async () => {
	// Setup
	const repo = initRepo({
		"go.mod": "module example.com/untrackedtest\n\ngo 1.22\n",
		"pkg/a.go": "package pkg\nfunc Run() int { return 1 }\n",
	});
	try {
		const baseReport = astReport({
			functions: [{ file: "a.go", name: "Run", line: 2, cyclomatic: 1, cognitive: 0, exported: true }],
		});
		const curReport = astReport({
			functions: [{ file: "a.go", name: "Run", line: 2, cyclomatic: 1, cognitive: 0, exported: true }],
		});
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				const rep = dir.includes("quality-rev-") ? baseReport : curReport;
				return { code: 0, stdout: JSON.stringify(rep), stderr: "" };
			},
		});
		qualityGate(pi as never);
		const onStart = handlers.get("session_start")!;
		const onCall = handlers.get("tool_call")!;
		const onResult = handlers.get("tool_result")!;
		const onStop = handlers.get("session_stop")!;
		const uiCtx = { cwd: repo, hasUI: true, ui: { notify() {} } };

		// Action: create untracked pkg/a_test.go + edit pkg/a.go, then commit ONLY pkg/a.go via d.only.
		await onStart({}, uiCtx);
		writeRepoFile(repo, "pkg/a.go", "package pkg\nfunc Run() int { return 2 }\n");
		writeRepoFile(
			repo,
			"pkg/a_test.go",
			'package pkg\nimport "testing"\nfunc TestRun(t *testing.T) { if Run() != 2 { t.Fatal() } }\n',
		);
		// Dirty-stop auto-continue runs in interactive UI mode before any commit is recorded.
		await onCall({ toolName: "edit", input: { input: "@@:open pkg/a.go\n" } }, uiCtx);
		await onCall({ toolName: "write", input: { path: "pkg/a_test.go", content: "" } }, uiCtx);
		const stopBeforeCommit = (await onStop({}, uiCtx)) as { continue?: boolean; additionalContext?: string };
		assert.equal(stopBeforeCommit?.continue, true);
		assert.match(stopBeforeCommit?.additionalContext ?? "", /pkg\/a_test\.go/);

		const commitEvent = { toolName: "eval", input: { code: 'await d.only("pkg/a.go"); await d.commit("feat: update Run")' } };
		assert.equal(await onCall(commitEvent, uiCtx), undefined);
		gitRun(repo, ["add", "pkg/a.go"]);
		gitRun(repo, ["commit", "-m", "feat: update Run"]);

		const post = (await onResult({ ...commitEvent, isError: false }, uiCtx)) as { additionalContext?: string };

		// Assert: calm standard note (no panic) on omitted files after a compiling partial commit.
		assert.match(post?.additionalContext ?? "", /Note: uncommitted changes remain/);
		assert.match(post?.additionalContext ?? "", /pkg\/a_test\.go/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("headless-unattempted-dirty-stop-continues-once-unless-prompt-forbids-commit", async () => {
	// Setup
	const repo = initRepo({
		"pkg/a.go": "package pkg\nfunc Run() int { return 1 }\n",
		"pkg/a_test.go": 'package pkg\nimport "testing"\nfunc TestRun(t *testing.T) { if Run() != 1 { t.Fatal() } }\n',
	});
	try {
		const rep = astReport({
			functions: [{ file: "a.go", name: "Run", line: 2, cyclomatic: 1, cognitive: 0, exported: true }],
		});
		const { pi, handlers } = makePi({
			astcheck: () => ({ code: 0, stdout: JSON.stringify(rep), stderr: "" }),
		});
		qualityGate(pi as never);
		const onStart = handlers.get("session_start")!;
		const onCall = handlers.get("tool_call")!;
		const onResult = handlers.get("tool_result")!;
		const onStop = handlers.get("session_stop")!;

		// Action 1: prompt explicitly says "do not commit" -> never continues on stop.
		const forbidCtx = {
			cwd: repo,
			hasUI: false,
			ui: { notify() {} },
			sessionManager: { getBranch: () => [{ message: { role: "user", content: "Edit pkg/a.go; do not commit." } }] },
		};
		await onStart({}, forbidCtx);
		await onCall({ toolName: "write", input: { path: "pkg/a.go" } }, forbidCtx);
		writeRepoFile(repo, "pkg/a.go", "package pkg\nfunc Run() int { return 2 }\n");
		assert.equal(await onStop({}, forbidCtx), undefined);

		// Action 2: normal headless session edits pkg/a.go and stops with 0 commits -> continues once, then clean commit emits headless confirmation.
		gitRun(repo, ["checkout", "--", "pkg/a.go"]);
		const headlessCtx = {
			cwd: repo,
			hasUI: false,
			ui: { notify() {} },
			sessionManager: { getBranch: () => [{ message: { role: "user", content: "Update Run to return 2 and commit locally." } }] },
		};
		await onStart({}, headlessCtx);
		await onCall({ toolName: "write", input: { path: "pkg/a.go" } }, headlessCtx);
		writeRepoFile(repo, "pkg/a.go", "package pkg\nfunc Run() int { return 2 }\n");
		writeRepoFile(
			repo,
			"pkg/a_test.go",
			'package pkg\nimport "testing"\nfunc TestRun(t *testing.T) { if Run() != 1 { t.Fatal() } }\nfunc TestRunTwo(t *testing.T) { if Run() != 2 { t.Fatal() } }\n',
		);

		const stop1 = (await onStop({}, headlessCtx)) as { continue?: boolean; additionalContext?: string };
		const stop2 = await onStop({}, headlessCtx);
		const commitEvt = { toolName: "eval", input: { code: 'await d.commit("feat: return 2")' } };
		assert.equal(await onCall(commitEvt, headlessCtx), undefined);
		gitRun(repo, ["add", "pkg/a.go", "pkg/a_test.go"]);
		gitRun(repo, ["commit", "-m", "feat: return 2"]);
		const cleanPost = (await onResult({ ...commitEvt, isError: false }, headlessCtx)) as { additionalContext?: string };

		// Assert
		assert.equal(stop1?.continue, true);
		assert.match(stop1?.additionalContext ?? "", /with 0 commits recorded yet/);
		assert.equal(stop2, undefined, "unattempted dirty stop must only fire once");
		assert.match(cleanPost?.additionalContext ?? "", /Clean commit verified on HEAD/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("post-commit-evaluate-reports-skipped-checks-without-claiming-all-gates-passed", async () => {
	// Setup
	const prevTimeout = process.env.OMP_COMMIT_GATE_TIMEOUT_MS;
	process.env.OMP_COMMIT_GATE_TIMEOUT_MS = "1";
	const repo = initRepo({
		"pkg/a.go": "package pkg\nfunc Run() int { return 1 }\n",
		"pkg/a_test.go": 'package pkg\nimport "testing"\nfunc TestRun(t *testing.T) { if Run() != 1 { t.Fatal() } }\n',
	});
	try {
		const { pi, handlers } = makePi();
		qualityGate(pi as never);
		const onStart = handlers.get("session_start")!;
		const onCall = handlers.get("tool_call")!;
		const onResult = handlers.get("tool_result")!;
		const headlessCtx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		await onStart({}, headlessCtx);
		stageRepoFile(repo, "pkg/a.go", "package pkg\nfunc Run() int { return 2 }\n");
		stageRepoFile(
			repo,
			"pkg/a_test.go",
			'package pkg\nimport "testing"\nfunc TestRun(t *testing.T) { if Run() != 1 { t.Fatal() } }\nfunc TestRunTwo(t *testing.T) { if Run() != 2 { t.Fatal() } }\n',
		);

		// Action: 1ms deadline skips commit-snapshot; first call pauses for advisory review, retry proceeds and evaluates post-commit.
		const commitEvt = { toolName: "bash", input: { command: "git commit -m 'feat: return 2'" } };
		const firstCall = (await onCall(commitEvt, headlessCtx)) as { block?: boolean; reason?: string } | undefined;
		if (firstCall?.block) {
			assert.equal(await onCall(commitEvt, headlessCtx), undefined);
		}
		gitRun(repo, ["commit", "-m", "feat: return 2"]);
		const post = (await onResult({ ...commitEvt, isError: false }, headlessCtx)) as { additionalContext?: string };

		// Assert
		assert.match(post?.additionalContext ?? "", /skipped commit-snapshot/);
		assert.match(post?.additionalContext ?? "", /with skipped check\(s\) listed above/);
		assert.doesNotMatch(post?.additionalContext ?? "", /all quality gates passed/);
	} finally {
		if (prevTimeout === undefined) delete process.env.OMP_COMMIT_GATE_TIMEOUT_MS;
		else process.env.OMP_COMMIT_GATE_TIMEOUT_MS = prevTimeout;
		rmSync(repo, { recursive: true, force: true });
	}
});

test("subagent-commits-enforce-quality-gate-and-respect-slice-commit-instructions", async () => {
	// Setup
	const repo = initRepo({
		"pkg/a.go": "package pkg\nfunc Run() int { return 1 }\n",
		"pkg/a_test.go": 'package pkg\nimport "testing"\nfunc TestRun(t *testing.T) { if Run() != 1 { t.Fatal() } }\n',
	});
	try {
		const baseRep = astReport({
			functions: [{ file: "a.go", name: "Run", line: 2, cyclomatic: 2, cognitive: 2, exported: true }],
		});
		const brokenRep = astReport({
			functions: [{ file: "a.go", name: "Run", line: 2, cyclomatic: 14, cognitive: 20, exported: true }],
		});
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				return { code: 0, stdout: JSON.stringify(dir.includes("quality-rev-") ? baseRep : brokenRep), stderr: "" };
			},
		});
		qualityGate(pi as never);
		const onStart = handlers.get("session_start")!;
		const onCall = handlers.get("tool_call")!;
		const onStop = handlers.get("session_stop")!;

		const nonCommitPrompts = [
			"Edit pkg/a.go only; parent owns git.",
			"Edit pkg/a.go; parent will commit at the join.",
			"Edit pkg/a.go; leave the commit to the parent.",
			"Edit pkg/a.go; do not stage or commit.",
		];
		for (const prompt of nonCommitPrompts) {
			gitRun(repo, ["checkout", "--", "pkg/a.go"]);
			const subCtx = {
				cwd: repo,
				hasUI: false,
				agent: { kind: "sub" },
				ui: { notify() {} },
				sessionManager: { getBranch: () => [{ message: { role: "user", attribution: "agent", content: prompt } }] },
			};
			await onStart({}, subCtx);
			await onCall({ toolName: "write", input: { path: "pkg/a.go" } }, subCtx);
			writeRepoFile(repo, "pkg/a.go", "package pkg\nfunc Run() int { return 2 }\n");
			assert.equal(await onStop({}, subCtx), undefined, `expected no dirty-stop for prompt: ${prompt}`);
		}

		// Agent-attributed subagent given an imperative commit instruction continues once when stopping dirty with 0 commits.
		gitRun(repo, ["checkout", "--", "pkg/a.go"]);
		const commitSubCtx = {
			cwd: repo,
			hasUI: false,
			agent: { kind: "sub" },
			ui: { notify() {} },
			sessionManager: {
				getBranch: () => [{ message: { role: "user", attribution: "agent", content: "Implement Run and commit locally." } }],
			},
		};
		await onStart({}, commitSubCtx);
		await onCall({ toolName: "write", input: { path: "pkg/a.go" } }, commitSubCtx);
		stageRepoFile(repo, "pkg/a.go", "package pkg\nfunc Run() int { return 2 }\n");
		const commitSubStop1 = (await onStop({}, commitSubCtx)) as { continue?: boolean; additionalContext?: string };
		const commitSubStop2 = await onStop({}, commitSubCtx);

		// If a subagent attempts git commit with a complexity hotspot, quality-gate blocks it and arms dirty-stop!
		const blockedSubCommit = (await onCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat: subagent commit'" } },
			commitSubCtx,
		)) as { block?: boolean; reason?: string };
		const stopAfterBlockedCommit = (await onStop({}, commitSubCtx)) as { continue?: boolean; additionalContext?: string };

		// Assert
		assert.equal(commitSubStop1?.continue, true, "agent-attributed subagent told to commit must continue once on 0-commit dirty stop");
		assert.match(commitSubStop1?.additionalContext ?? "", /with 0 commits recorded yet/);
		assert.equal(commitSubStop2, undefined);
		assert.equal(blockedSubCommit?.block, true, "subagent git commit must enforce quality-gate blockers");
		assert.match(blockedSubCommit?.reason ?? "", /cyclomatic|cognitive/);
		assert.equal(stopAfterBlockedCommit?.continue, true, "blocked subagent commit arms dirty-stop continuation");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("multiple-commits-allowed-freely-in-both-headless-and-interactive-modes", async () => {
	// Setup
	const repo = initRepo({
		"go.mod": "module example.com/multicommit\n\ngo 1.22\n",
		"pkg/a.go": "package pkg\nfunc Run() int { return 1 }\n",
		"pkg/a_test.go": 'package pkg\nimport "testing"\nfunc TestRun(t *testing.T) { _ = Run() }\n',
	});
	try {
		const rep = astReport({
			functions: [{ file: "a.go", name: "Run", line: 2, cyclomatic: 1, cognitive: 0, exported: true }],
		});
		const { pi, handlers } = makePi({
			astcheck: () => ({ code: 0, stdout: JSON.stringify(rep), stderr: "" }),
		});
		qualityGate(pi as never);
		const onStart = handlers.get("session_start")!;
		const onCall = handlers.get("tool_call")!;
		const onResult = handlers.get("tool_result")!;
		const headlessCtx = { cwd: repo, hasUI: false, ui: { notify() {} } };

		// Action: Commit #1 lands cleanly, then a 2nd commit and --amend --no-edit are both allowed.
		await onStart({}, headlessCtx);
		stageRepoFile(repo, "pkg/a.go", "package pkg\nfunc Run() int { return 2 }\n");
		stageRepoFile(repo, "pkg/a_test.go", 'package pkg\nimport "testing"\nfunc TestRun(t *testing.T) { _ = Run() }\nfunc TestRun2(t *testing.T) { if Run() != 2 { t.Fatal() } }\n');
		assert.equal(await onCall({ toolName: "bash", input: { command: "git commit -m 'feat: update Run'" } }, headlessCtx), undefined);
		gitRun(repo, ["commit", "-q", "-m", "feat: update Run"]);
		await onResult({ isError: false, toolName: "bash", input: { command: "git commit -m 'feat: update Run'" } }, headlessCtx);

		stageRepoFile(repo, "pkg/a.go", "package pkg\nfunc Run() int { return 3 }\n");
		const secondCommitOk = await onCall(
			{ toolName: "eval", input: { code: 'await d.commit("fix: slice 2")' } },
			headlessCtx,
		);
		const amendOk = await onCall(
			{ toolName: "bash", input: { command: "git commit --amend --no-edit" } },
			headlessCtx,
		);
		const uiOk = await onCall(
			{ toolName: "bash", input: { command: "git commit -m 'feat: interactive slice 2'" } },
			{ cwd: repo, hasUI: true, ui: { notify() {} } },
		);

		// Assert
		assert.equal(secondCommitOk, undefined);
		assert.equal(amendOk, undefined);
		assert.equal(uiOk, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("advisory-review-enforces-per-item-waivers-and-closes-headless-and-fallback-loopholes", () => {
	// Setup
	const crossAdvisories: RuleFinding[] = [
		{
			file: "a.go",
			line: 10,
			rule: "dup-code",
			source: "astcheck:dup-code:parallel-method",
			severity: "advisory",
			symbol: "pair:A.Run|B.Run",
			message: "parallel methods A.Run and B.Run (overlap=0.72)",
		},
		{
			file: "b.go",
			line: 1,
			rule: "untested-caller-package",
			source: "quality-gate:untested-caller-package",
			severity: "advisory",
			symbol: "pkgB",
			message: "package pkgB modified without tests",
		},
		{
			file: "c.go",
			line: 25,
			rule: "fallback-error-catch",
			source: "astcheck:fallback:error-catch",
			severity: "advisory",
			symbol: "Run->legacyRun",
			message: "catches error and falls back to legacyRun",
		},
	];

	// Action: unrelated Allow-Advisory never blanket-clears dup-code.
	const unrelatedWaiver = maybeBlockAdvisoryReview(
		"strict",
		"fix: refactor\n\nAllow-Advisory: uncovered-diff-blocks:pkg other",
		new Set(),
		[],
		[crossAdvisories[0]!],
		{ hasUI: false },
	);
	const matchingHeuristicWaiver = maybeBlockAdvisoryReview(
		"strict",
		"fix: refactor\n\nAllow-Advisory: dup-code:A.Run|B.Run distinct domains",
		new Set(),
		[],
		[crossAdvisories[0]!],
		{ hasUI: false },
	);
	const headlessObjectiveBlocked = maybeBlockAdvisoryReview(
		"strict",
		"fix: refactor\n\nAllow-Advisory: untested-caller-package:pkgB excuse",
		new Set(),
		[],
		[crossAdvisories[1]!],
		{ hasUI: false },
	);
	const headlessFallbackWrongTrailerBlocked = maybeBlockAdvisoryReview(
		"strict",
		"fix: refactor\n\nAllow-Advisory: fallback-error-catch:Run->legacyRun wrong trailer",
		new Set(),
		[],
		[crossAdvisories[2]!],
		{ hasUI: false },
	);
	const headlessFallbackUnchangedBlocked = maybeBlockAdvisoryReview(
		"strict",
		"fix: refactor",
		new Set(),
		[],
		[crossAdvisories[2]!],
		{ hasUI: false },
	);
	const headlessRequestedFallbackWaived = maybeBlockAdvisoryReview(
		"strict",
		"fix: refactor\n\nAllow-Fallback: fallback-error-catch:Run->legacyRun spec explicitly requires fallback",
		new Set(),
		[],
		[crossAdvisories[2]!],
		{ hasUI: false },
	);
	const interactiveFallbackWaived = maybeBlockAdvisoryReview(
		"strict",
		"fix: refactor\n\nAllow-Fallback: fallback-error-catch:Run->legacyRun user approved",
		new Set(),
		[],
		[crossAdvisories[2]!],
		{ hasUI: true },
	);

	// Assert
	assert.match(unrelatedWaiver ?? "", /dup-code/);
	assert.equal(matchingHeuristicWaiver, null);
	assert.match(headlessObjectiveBlocked ?? "", /untested-caller-package/);
	assert.match(headlessFallbackWrongTrailerBlocked ?? "", /fallback-error-catch/);
	assert.match(headlessFallbackUnchangedBlocked ?? "", /fallback-error-catch/);
	assert.equal(headlessRequestedFallbackWaived, null);
	assert.equal(interactiveFallbackWaived, null);
});

test("untouched-named-hotspot-blocks-unmodified-prompt-named-functions", () => {
	// Setup
	const baseFn = (overrides: Partial<FunctionMetric> & { file: string; name: string; line: number }): FunctionMetric => ({
		cyclomatic: 1,
		cognitive: 0,
		paramCount: 0,
		exported: false,
		passThrough: false,
		...overrides,
	});
	const before = makeQualityReport({
		productionLines: 80,
		functions: [
			baseFn({ file: "main.go", name: "RunMain", line: 10, cyclomatic: 15, cognitive: 26 }),
			baseFn({ file: "main.go", name: "validateSources", line: 50, cyclomatic: 13, cognitive: 14 }),
			baseFn({ file: "source.go", name: "buildSource", line: 10, cyclomatic: 9, cognitive: 19 }),
		],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [],
	});
	const after = makeQualityReport({
		productionLines: 75,
		functions: [
			baseFn({ file: "main.go", name: "RunMain", line: 10, cyclomatic: 6, cognitive: 8 }),
			baseFn({ file: "main.go", name: "validateSources", line: 50, cyclomatic: 13, cognitive: 14 }),
			baseFn({ file: "source.go", name: "buildSource", line: 10, cyclomatic: 9, cognitive: 19 }),
		],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [],
	});
	const diff = diffReports(before, after);
	const unitFuncs = new Map<string, FunctionMetric[]>([["pkg", after.functions]]);

	// Action
	const hits = collectUntouchedNamedHotspotFindings(
		[{ pkg: "pkg", diff }],
		unitFuncs,
		new Set(["validateSources", "source.go"]),
	);

	// Assert
	assert.equal(hits.length, 1);
	assert.equal(hits[0]!.severity, "universal");
	assert.match(hits[0]!.message, /untouched-named-hotspot/);
	assert.equal(hits[0]!.details?.length, 2);
	assert.match(hits[0]!.details![0]!, /validateSources/);
	assert.match(hits[0]!.details![1]!, /buildSource/);

	// Dotted t.Run must NOT match unrelated Service.Run, while Service.Run and bare validateSources still match.
	const serviceBefore = makeQualityReport({
		productionLines: 50,
		functions: [
			baseFn({ file: "svc.go", name: "Helper", line: 5, cyclomatic: 14, cognitive: 22 }),
			baseFn({ file: "svc.go", name: "Service.Run", line: 30, cyclomatic: 16, cognitive: 24 }),
		],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [],
	});
	const serviceAfter = makeQualityReport({
		productionLines: 45,
		functions: [
			baseFn({ file: "svc.go", name: "Helper", line: 5, cyclomatic: 6, cognitive: 8 }),
			baseFn({ file: "svc.go", name: "Service.Run", line: 30, cyclomatic: 16, cognitive: 24 }),
		],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [],
	});
	const svcDiff = diffReports(serviceBefore, serviceAfter);
	const svcFuncs = new Map<string, FunctionMetric[]>([["svc", serviceAfter.functions]]);
	assert.equal(collectUntouchedNamedHotspotFindings([{ pkg: "svc", diff: svcDiff }], svcFuncs, new Set(["t.Run"])).length, 0);
	assert.equal(collectUntouchedNamedHotspotFindings([{ pkg: "svc", diff: svcDiff }], svcFuncs, new Set(["Service.Run"])).length, 1);
});

test("blocks-pre-session-amend-when-head-equals-session-base", async () => {
	// Setup
	const dir = initRepo({
		"go.mod": "module example.com/amendguard\n\ngo 1.24\n",
		"work.go": "package main\n\nfunc Work() int { return 1 }\n",
		"work_test.go": 'package main\n\nimport "testing"\n\nfunc TestWork(t *testing.T) { if Work() != 1 { t.Fatal() } }\n',
	});
	try {
		const { pi, handlers } = makePi({
			astcheck: () => ({ code: 0, stdout: JSON.stringify(astReport({ functions: [] })), stderr: "" }),
		});
		qualityGate(pi as never);
		await handlers.get("session_start")!({}, { cwd: dir, hasUI: false, ui: { notify() {} } });
		writeRepoFile(dir, "work.go", "package main\n\nfunc Work() int { return 2 }\n");

		// Action
		const amendRes = (await handlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "git add work.go && git commit --amend --no-edit" } },
			{ cwd: dir, hasUI: false, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string } | undefined;

		// Assert
		assert.equal(amendRes?.block, true);
		assert.match(amendRes?.reason ?? "", /Refusing git commit --amend on pre-session HEAD/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("content-bound-advisory-waiver-reblocks-edited-file-and-passes-unchanged-file", () => {
	// Setup
	const dir = initRepo({
		"svc.go": "package svc\n\nfunc Fetch() error { return nil }\n",
	});
	const emptyReport = (ruleFindings: RuleFinding[]) =>
		makeQualityReport({
			productionLines: 10,
			functions: [],
			singleUse: [],
			spacedSubtests: [],
			suppressions: [],
			testSkips: [],
			deadPrivate: [],
			ruleFindings,
		});
	try {
		const reviewed = new Set<string>();
		const delta = diffReports(
			emptyReport([]),
			emptyReport([
				{
					rule: "fallback-error-catch",
					file: "svc.go",
					line: 3,
					severity: "advisory",
					source: "astcheck:fallback-error-catch",
					symbol: "Fetch",
					value: 1,
					message: "swallowed err invokes fallback",
				},
			]),
		);
		const reports = [{ pkg: ".", diff: delta }];

		// Action 1: waive once on initial content
		const waived = maybeBlockAdvisoryReview(
			"strict",
			"feat: add fallback\n\nAllow-Fallback: fallback-error-catch:Fetch spec requires cache fallback",
			reviewed,
			reports,
			[],
			{ hasUI: false, repoRoot: dir },
		);
		// Action 2: amend --no-edit with unchanged file (inherited waiver text stripped, relies on content hash)
		const unchangedAmend = maybeBlockAdvisoryReview(
			"strict",
			"feat: add fallback",
			reviewed,
			reports,
			[],
			{ hasUI: false, repoRoot: dir },
		);
		// Action 3: edit the waived file, then amend --no-edit without fresh waiver
		writeRepoFile(dir, "svc.go", "package svc\n\nfunc Fetch() error { return fallback() }\n");
		const editedAmend = maybeBlockAdvisoryReview(
			"strict",
			"feat: add fallback",
			reviewed,
			reports,
			[],
			{ hasUI: false, repoRoot: dir },
		);
		// Action 4: objective defect waiver rejected in UI mode as well as headless
		const uiObjectiveDelta = diffReports(
			emptyReport([]),
			emptyReport([
				{
					rule: "untested-caller-package",
					file: "svc.go",
					line: 1,
					severity: "advisory",
					source: "quality-gate:untested-caller-package",
					symbol: "svc.go",
					value: 1,
					message: "svc.go modified without paired test update",
				},
			]),
		);
		const uiObjectiveBlocked = maybeBlockAdvisoryReview(
			"strict",
			"fix: svc\n\nAllow-Advisory: untested-caller-package:svc.go skip tests",
			new Set<string>(),
			[{ pkg: ".", diff: uiObjectiveDelta }],
			[],
			{ hasUI: true, repoRoot: dir },
		);

		// Assert
		assert.equal(waived, null, "explicit Allow-Fallback must waive initial content");
		assert.equal(unchangedAmend, null, "unchanged waived file must stay waived on --amend --no-edit");
		assert.match(editedAmend ?? "", /fallback-error-catch/, "edited waived file must re-block on --amend --no-edit");
		assert.match(uiObjectiveBlocked ?? "", /untested-caller-package/, "objective defects must stay unwaivable in UI mode too");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("catches-omitted-dirty-file-after-separate-git-add-and-commit-in-ui-and-headless", async () => {
	for (const hasUI of [false, true]) {
		// Setup
		const dir = initRepo({
			"go.mod": "module example.com/omitted\n\ngo 1.24\n",
			"a.go": "package main\n\nfunc A() int { return 1 }\n",
			"a_test.go": 'package main\n\nimport "testing"\n\nfunc TestA(t *testing.T) { if A() != 1 { t.Fatal() } }\n',
			"b.go": "package main\n\nfunc B() int { return 1 }\n",
		});
		try {
			const { pi, handlers } = makePi({
				astcheck: () => ({ code: 0, stdout: JSON.stringify(astReport({ functions: [] })), stderr: "" }),
			});
			qualityGate(pi as never);
			const ctx = { cwd: dir, hasUI, ui: { notify() {} } };
			await handlers.get("session_start")!({}, ctx);
			writeRepoFile(dir, "a.go", "package main\n\nfunc A() int { return 2 }\n");
			writeRepoFile(dir, "a_test.go", 'package main\n\nimport "testing"\n\nfunc TestA(t *testing.T) { if A() != 2 { t.Fatal() } }\n');
			writeRepoFile(dir, "b.go", "package main\n\nfunc B() int { return 2 }\n");
			gitRun(dir, ["add", "a.go", "a_test.go"]);

			// Action: separate git commit (source === "index") while b.go remains dirty
			const commitCmd = 'git commit -m "feat: update A\n\nAllow-Test-Edit: updated TestA for A()=2"';
			const pre = (await handlers.get("tool_call")!({ toolName: "bash", input: { command: commitCmd } }, ctx)) as
				| { block?: boolean }
				| undefined;
			assert.equal(pre?.block, undefined);
			gitRun(dir, ["commit", "-m", "feat: update A\n\nAllow-Test-Edit: updated TestA for A()=2"]);
			const post = (await handlers.get("tool_result")!(
				{ toolName: "bash", input: { command: commitCmd }, isError: false },
				ctx,
			)) as { additionalContext?: string } | undefined;

			// Assert
			const text = post?.additionalContext ?? "";
			assert.match(text, /b\.go/, `hasUI=${hasUI}: must report omitted dirty file b.go after index-only commit`);
			assert.doesNotMatch(text, /working tree is clean/, `hasUI=${hasUI}: must not claim working tree is clean`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("dirty-stop-ignores-parallel-user-wip-and-stops-cleanly-after-agent-commit", async () => {
	for (const hasUI of [false, true]) {
		// Setup
		const dir = initRepo({
			"go.mod": "module example.com/parallelwip\n\ngo 1.24\n",
			"a.go": "package main\n\nfunc A() int { return 1 }\n",
			"a_test.go": 'package main\n\nimport "testing"\n\nfunc TestA(t *testing.T) { if A() != 1 { t.Fatal() } }\n',
			"b.go": "package main\n\nfunc B() int { return 1 }\n",
		});
		try {
			const { pi, handlers } = makePi({
				astcheck: () => ({ code: 0, stdout: JSON.stringify(astReport({ functions: [] })), stderr: "" }),
			});
			qualityGate(pi as never);
			const ctx = { cwd: dir, hasUI, ui: { notify() {} } };
			await handlers.get("session_start")!({}, ctx);

			// Agent edits a.go via tool call; user edits b.go in parallel outside any tool call.
			await handlers.get("tool_call")!({ toolName: "edit", input: { input: "@@:open a.go\n" } }, ctx);
			writeRepoFile(dir, "a.go", "package main\n\nfunc A() int { return 2 }\n");
			writeRepoFile(dir, "b.go", "package main\n\nfunc B() int { return 99 }\n");

			// Action 1: pre-commit stop names ONLY agent's a.go, never user's b.go.
			const preStop = (await handlers.get("session_stop")!({}, ctx)) as { continue?: boolean; additionalContext?: string };
			assert.equal(preStop?.continue, true, `hasUI=${hasUI}: pre-commit dirty stop must fire`);
			assert.match(preStop?.additionalContext ?? "", /a\.go/);
			assert.doesNotMatch(preStop?.additionalContext ?? "", /b\.go/);

			// Action 2: agent commits a.go while user's b.go stays dirty, then stops cleanly.
			await handlers.get("tool_call")!({ toolName: "edit", input: { input: "@@:open a_test.go\n" } }, ctx);
			writeRepoFile(dir, "a_test.go", 'package main\n\nimport "testing"\n\nfunc TestA(t *testing.T) { if A() != 2 { t.Fatal() } }\n');
			gitRun(dir, ["add", "a.go", "a_test.go"]);
			const commitCmd = 'git commit -m "feat: update A\n\nAllow-Test-Edit: updated TestA"';
			assert.equal(await handlers.get("tool_call")!({ toolName: "bash", input: { command: commitCmd } }, ctx), undefined);
			gitRun(dir, ["commit", "-m", "feat: update A\n\nAllow-Test-Edit: updated TestA"]);
			await handlers.get("tool_result")!({ toolName: "bash", input: { command: commitCmd }, isError: false }, ctx);
			const postStop = await handlers.get("session_stop")!({}, ctx);

			// Assert: cleanCommits incremented, so session_stop does NOT nag agent to commit user's b.go.
			assert.equal(postStop, undefined, `hasUI=${hasUI}: post-commit stop must return undefined when only user WIP remains`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("cross-package-dup-waiver-under-non-root-lca-invalidates-when-either-side-edits", () => {
	// Setup
	const dir = initRepo({
		"svc/pkgA/a.go": "package pkga\n\nfunc RunA() int { return 1 }\n",
		"svc/pkgB/b.go": "package pkgb\n\nfunc RunB() int { return 1 }\n",
	});
	try {
		const reviewed = new Set<string>();
		const crossFinding: RuleFinding = {
			rule: "dup-code",
			file: "svc/pkgA/a.go",
			line: 3,
			severity: "advisory",
			source: "astcheck:dup-code:parallel-method",
			symbol: "pair:RunA|RunB",
			value: 1,
			message: "parallel methods RunA and RunB (overlap=0.72)",
			spanA: { file: "svc/pkgA/a.go", startLine: 3, endLine: 3 },
			spanB: { file: "svc/pkgB/b.go", startLine: 3, endLine: 3 },
		};

		// Action 1: waive initial pair
		const waived = maybeBlockAdvisoryReview(
			"strict",
			"refactor: keep pair\n\nAllow-Advisory: dup-code:pair:RunA|RunB distinct domains",
			reviewed,
			[],
			[crossFinding],
			{ hasUI: true, repoRoot: dir },
		);
		// Action 2: unchanged pair stays waived
		const unchanged = maybeBlockAdvisoryReview("strict", "refactor: keep pair", reviewed, [], [crossFinding], {
			hasUI: true,
			repoRoot: dir,
		});
		// Action 3: editing side B invalidates waiver
		writeRepoFile(dir, "svc/pkgB/b.go", "package pkgb\n\nfunc RunB() int { return 2 }\n");
		const afterEditB = maybeBlockAdvisoryReview("strict", "refactor: keep pair", reviewed, [], [crossFinding], {
			hasUI: true,
			repoRoot: dir,
		});
		// Re-waive after side B edit, then edit side A
		assert.equal(
			maybeBlockAdvisoryReview(
				"strict",
				"refactor: keep pair\n\nAllow-Advisory: dup-code:pair:RunA|RunB distinct domains v2",
				reviewed,
				[],
				[crossFinding],
				{ hasUI: true, repoRoot: dir },
			),
			null,
		);
		writeRepoFile(dir, "svc/pkgA/a.go", "package pkga\n\nfunc RunA() int { return 2 }\n");
		const afterEditA = maybeBlockAdvisoryReview("strict", "refactor: keep pair", reviewed, [], [crossFinding], {
			hasUI: true,
			repoRoot: dir,
		});

		// Assert
		assert.equal(waived, null);
		assert.equal(unchanged, null);
		assert.match(afterEditB ?? "", /dup-code/, "editing spanB under non-root LCA must invalidate waiver");
		assert.match(afterEditA ?? "", /dup-code/, "editing spanA under non-root LCA must invalidate waiver");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
