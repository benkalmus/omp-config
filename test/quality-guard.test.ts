import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import test from "node:test";
import astcheckGuard from "../omp/.omp/agent/hooks/post/astcheck-guard.ts";
import { astReport, initRepo, makePi, writeRepoFile } from "./quality-test-support.ts";

function rawFn(overrides: Record<string, unknown> = {}) {
	return {
		file: "foo.go",
		name: "big",
		line: 10,
		cyclomatic: 1,
		cognitive: 1,
		param_count: 0,
		exported: false,
		pass_through: false,
		...overrides,
	};
}

test("reports guard violations for an edited Go file against HEAD", async () => {
	const repo = initRepo({ "pkg/a/foo.go": "package a\n" });
	try {
		const current = astReport({
			functions: [rawFn({ cyclomatic: 12, cognitive: 3 })],
		});
		const base = astReport();
		const { pi, handlers, calls } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				return {
					code: 0,
					stdout: JSON.stringify(dir.includes("quality-rev-") ? base : current),
					stderr: "",
				};
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const result = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		const context = result?.additionalContext ?? "";
		assert.match(context, /^\[astcheck-guard\]/);
		assert.match(
			context,
			/FIX pkg\/a\/foo\.go \(file_lines=1 \(HEAD=1\) max_cyc=12 max_cog=3 pass_through=0 single_use=0\): foo.go:10 big \(cyc=12, cog=3\)/,
		);
		const astcheckCalls = calls.filter(c => c.cmd === "astcheck");
		assert.equal(astcheckCalls.length, 2);
		assert.ok(astcheckCalls.some(c => (c.args[1] ?? "").includes("quality-rev-") && c.args.includes("foo.go")));
		assert.ok(astcheckCalls.some(c => (c.args[1] ?? "").endsWith("/pkg/a") && c.args.includes("foo.go")));
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("stays silent when metrics do not deteriorate from HEAD", async () => {
	const repo = initRepo({ "pkg/a/foo.go": "package a\n" });
	try {
		const steady = astReport({
			functions: [rawFn({ cyclomatic: 12, cognitive: 3 })],
		});
		const { pi, handlers } = makePi({
			astcheck() {
				return { code: 0, stdout: JSON.stringify(steady), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const result = await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		);
		assert.equal(result, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("ignores non-adapter paths and vendored files", async () => {
	const repo = initRepo({ "pkg/a/foo.go": "package a\n" });
	try {
		const { pi, handlers, calls } = makePi();
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		for (const path of ["notes.txt", "vendor/x.go"]) {
			const result = await toolResult({ isError: false, toolName: "write", input: { path } }, { cwd: repo });
			assert.equal(result, undefined);
		}
		assert.equal(calls.filter(c => c.cmd === "astcheck").length, 0);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("treats an untracked new Go file as having no HEAD baseline", async () => {
	const repo = initRepo({ "pkg/a/keep.go": "package a\n" });
	try {
		writeRepoFile(repo, "pkg/a/new.go", "package a\n");
		const current = astReport({
			functions: [rawFn({ file: "new.go", cyclomatic: 12, cognitive: 3 })],
		});
		const astDirs: string[] = [];
		const { pi, handlers } = makePi({
			astcheck(args) {
				astDirs.push(args[1] ?? "");
				return { code: 0, stdout: JSON.stringify(current), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const result = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/new.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(result?.additionalContext ?? "", /FIX pkg\/a\/new\.go \(file_lines=1 max_cyc=12/);
		assert.equal(astDirs.length, 1);
		assert.equal(astDirs[0].includes("quality-rev-"), false);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("reports current and baseline adapter failures as error notes", async () => {
	const repo = initRepo({ "pkg/a/foo.go": "package a\n" });
	try {
		const { pi, handlers } = makePi({
			astcheck() {
				return { code: 1, stdout: "", stderr: "boom" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const currentFailure = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(currentFailure?.additionalContext ?? "", /- ERROR pkg\/a\/foo\.go: astcheck failed \(boom; command=astcheck analyze exit=1\)/);

		const baseFailurePi = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				if (dir.includes("quality-rev-")) {
					return { code: 1, stdout: "", stderr: "base boom" };
				}
				return { code: 0, stdout: JSON.stringify(astReport()), stderr: "" };
			},
		});
		astcheckGuard(baseFailurePi.pi as never);
		const baselineResult = (await baseFailurePi.handlers.get("tool_result")!(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(
			baselineResult?.additionalContext ?? "",
			/- ERROR pkg\/a\/foo\.go: HEAD baseline failed \(astcheck failed \(base boom; command=astcheck analyze exit=1\)\); skipping diff check/,
		);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("extracts edited paths from edit input", async () => {
	const repo = initRepo({ "pkg/a/foo.go": "package a\n" });
	try {
		const { pi, handlers, calls } = makePi();
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const result = await toolResult(
			{
				isError: false,
				toolName: "edit",
				input: { input: "@" + "@:open pkg/a/foo.go\n@" + "@:find\nold\n@" + "@:rep\nnew\n" },
			},
			{ cwd: repo },
		);
		assert.equal(result, undefined);
		assert.ok(calls.some(c => c.cmd === "astcheck" && c.args.includes("foo.go")));
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("caches HEAD baseline at same HEAD and invalidates on new commit", async () => {
	const repo = initRepo({ "pkg/a/foo.go": "package a\nfunc A() {}\n" });
	try {
		let revSnapshots = 0;
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				if (dir.includes("quality-rev-")) revSnapshots++;
				return { code: 0, stdout: JSON.stringify(astReport()), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;

		await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } }, { cwd: repo });
		assert.equal(revSnapshots, 1);

		await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } }, { cwd: repo });
		assert.equal(revSnapshots, 1);

		writeRepoFile(repo, "pkg/a/foo.go", "package a\nfunc A() {}\nfunc B() {}\n");
		execFileSync("git", ["add", "pkg/a/foo.go"], { cwd: repo });
		execFileSync("git", ["commit", "-m", "advance"], { cwd: repo });

		await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } }, { cwd: repo });
		assert.equal(revSnapshots, 2);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("emits advisory NOTE when a table-driven Go test case is dropped or edited", async () => {
	const before = `package a\nimport "testing"\nfunc TestF(t *testing.T) {\n\ttests := []struct{ name string; want int }{\n\t\t{ name: "keep-row", want: 1 },\n\t\t{ name: "drop-row", want: 2 },\n\t}\n\t_ = tests\n}\n`;
	const after = `package a\nimport "testing"\nfunc TestF(t *testing.T) {\n\ttests := []struct{ name string; want int }{\n\t\t{ name: "keep-row", want: 9 },\n\t}\n\t_ = tests\n}\n`;
	const repo = initRepo({ "pkg/a/foo_test.go": before });
	try {
		const { pi, handlers } = makePi();
		astcheckGuard(pi as never);
		writeRepoFile(repo, "pkg/a/foo_test.go", after);
		const res = (await handlers.get("tool_result")!(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo_test.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(res?.additionalContext ?? "", /NOTE pkg\/a\/foo_test\.go: test cases changed vs HEAD \(removed \(1\): drop-row; edited \(2\): TestF, keep-row\)/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
