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
		assert.ok(astcheckCalls.some(c => (c.args[1] ?? "").includes("quality-rev-") && !c.args.includes("-file")));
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

test("loads unit-wide HEAD baseline for a new untracked file in an existing package", async () => {
	const repo = initRepo({
		"pkg/a/keep.go": "package a\n",
		"pkg/a/mainsearch_test.go": "package a\n",
	});
	try {
		writeRepoFile(repo, "pkg/a/new.go", "package a\n");
		writeRepoFile(repo, "pkg/a/source_config_test.go", "package a\n");
		const unitBase = {
			...astReport({
				functions: [rawFn({ file: "keep.go", name: "keep", cyclomatic: 2, cognitive: 1 })],
			}),
			test_functions: [{ file: "mainsearch_test.go", line: 10, name: "TestMainSearch" }],
		};
		const newProdCurrent = astReport({
			functions: [rawFn({ file: "new.go", cyclomatic: 12, cognitive: 3 })],
		});
		const newTestCurrent = {
			...astReport({
				rule_findings: [
					{
						file: "source_config_test.go",
						line: 5,
						rule: "redundant-layer-test",
						severity: "advisory",
						symbol: "layer-test:source_config_test.go:TestHelper|mainsearch_test.go:TestMainSearch",
						message: "TestHelper tests private helper; double-check whether already exercised",
						value: 1,
					},
				],
			}),
			test_functions: [
				{ file: "mainsearch_test.go", line: 10, name: "TestMainSearch" },
				{ file: "source_config_test.go", line: 5, name: "TestHelper" },
			],
		};
		let revCalls = 0;
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				if (dir.includes("quality-rev-")) {
					revCalls++;
					return { code: 0, stdout: JSON.stringify(unitBase), stderr: "" };
				}
				const target = args.includes("source_config_test.go") ? newTestCurrent : newProdCurrent;
				return { code: 0, stdout: JSON.stringify(target), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const prodRes = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/new.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(prodRes?.additionalContext ?? "", /FIX pkg\/a\/new\.go \(file_lines=1 max_cyc=12/);
		assert.equal(revCalls, 1);

		// Brand-new test file reuses the cached unit baseline and suppresses redundant-layer-test against pre-existing TestMainSearch.
		const testRes = await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/source_config_test.go" } },
			{ cwd: repo },
		);
		assert.equal(testRes, undefined);
		assert.equal(revCalls, 1);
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

test("caches session baseline across commits and refreshes on session_start", async () => {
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
		const sessionStart = handlers.get("session_start")!;

		await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } }, { cwd: repo });
		assert.equal(revSnapshots, 1);

		writeRepoFile(repo, "pkg/a/foo.go", "package a\nfunc A() {}\nfunc B() {}\n");
		execFileSync("git", ["add", "pkg/a/foo.go"], { cwd: repo });
		execFileSync("git", ["commit", "-m", "advance"], { cwd: repo });

		// Same session retains initial baseline SHA.
		await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } }, { cwd: repo });
		assert.equal(revSnapshots, 1);

		// New session picks up the advanced HEAD.
		await sessionStart({}, { cwd: repo });
		await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } }, { cwd: repo });
		assert.equal(revSnapshots, 2);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("deduplicates unchanged advisory NOTEs per session while continuing to emit FIX violations", async () => {
	const repo = initRepo({ "pkg/a/foo.go": "package a\n" });
	try {
		const current = astReport({
			functions: [rawFn({ cyclomatic: 12, cognitive: 3 })],
			rule_findings: [
				{
					file: "foo.go",
					line: 10,
					rule: "dup-code",
					source: "astcheck:dup-code:parallel-method",
					severity: "advisory",
					symbol: "pair:A|B",
					message: "parallel methods A and B (overlap=0.72); double-check whether shared logic can be extracted",
					value: 1,
				},
			],
		});
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				return {
					code: 0,
					stdout: JSON.stringify(dir.includes("quality-rev-") ? astReport() : current),
					stderr: "",
				};
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const sessionStart = handlers.get("session_start")!;

		const first = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(first?.additionalContext ?? "", /FIX pkg\/a\/foo\.go/);
		assert.match(first?.additionalContext ?? "", /NOTE pkg\/a\/foo\.go \(near-limit advisory\):/);

		// Second edit emits FIX again, but suppresses the identical NOTE.
		const second = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(second?.additionalContext ?? "", /FIX pkg\/a\/foo\.go/);
		assert.doesNotMatch(second?.additionalContext ?? "", /NOTE pkg\/a\/foo\.go/);

		// New session resets deduplication.
		await sessionStart({}, { cwd: repo });
		const third = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(third?.additionalContext ?? "", /NOTE pkg\/a\/foo\.go \(near-limit advisory\):/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("tracks cross-file micro-helper slicing across a package and emits NOTE (never FIX) when cycDelta exceeds soft limit", async () => {
	const repo = initRepo({
		"pkg/a/alpha.go": "package a\n",
		"pkg/a/beta.go": "package a\n",
	});
	try {
		const unitBase = astReport({
			functions: [
				rawFn({ file: "alpha.go", name: "Alpha", cyclomatic: 8, cognitive: 12 }),
				rawFn({ file: "beta.go", name: "Beta", cyclomatic: 8, cognitive: 12 }),
			],
		});
		// Editing alpha.go adds +11 cyc and drops -6 cog -> unit cycDelta=+11 (> softMax=10), cogDelta=-6 -> NOTE.
		const alphaAfter = astReport({
			functions: [
				rawFn({ file: "alpha.go", name: "Alpha", cyclomatic: 6, cognitive: 4 }),
				rawFn({ file: "alpha.go", name: "a1", cyclomatic: 4, cognitive: 1 }),
				rawFn({ file: "alpha.go", name: "a2", cyclomatic: 4, cognitive: 1 }),
				rawFn({ file: "alpha.go", name: "a3", cyclomatic: 5, cognitive: 0 }),
			],
		});
		// Editing beta.go adds +7 cyc and drops -5 cog -> unit cycDelta=+18 (> softMax=10), cogDelta=-11 -> NOTE (never FIX mid-edit).
		const betaAfter = astReport({
			functions: [
				rawFn({ file: "beta.go", name: "Beta", cyclomatic: 5, cognitive: 4 }),
				rawFn({ file: "beta.go", name: "b1", cyclomatic: 5, cognitive: 2 }),
				rawFn({ file: "beta.go", name: "b2", cyclomatic: 5, cognitive: 1 }),
			],
		});
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				if (dir.includes("quality-rev-")) return { code: 0, stdout: JSON.stringify(unitBase), stderr: "" };
				const target = args.includes("beta.go") ? betaAfter : alphaAfter;
				return { code: 0, stdout: JSON.stringify(target), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const sessionStart = handlers.get("session_start")!;

		const first = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/alpha.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(
			first?.additionalContext ?? "",
			/NOTE pkg\/a\/alpha\.go: total_cyclomatic grew \+11 vs HEAD.*\(soft limit \+10, commit hard max \+14\)/,
		);
		assert.doesNotMatch(first?.additionalContext ?? "", /FIX pkg\/a\/alpha\.go/);

		const second = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/beta.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(
			second?.additionalContext ?? "",
			/NOTE pkg\/a\/beta\.go: total_cyclomatic grew \+18 vs HEAD.*\(soft limit \+10, commit hard max \+14\)/,
		);
		assert.doesNotMatch(second?.additionalContext ?? "", /FIX pkg\/a\/beta\.go/);

		// session_start resets live unit file totals so beta.go alone (+7) stays silent.
		await sessionStart({}, { cwd: repo });
		const afterReset = await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/beta.go" } },
			{ cwd: repo },
		);
		assert.equal(afterReset, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("emits deduplicated NOTE (not FIX) for newly introduced deadPrivate on existing files", async () => {
	const repo = initRepo({ "pkg/a/foo.go": "package a\n" });
	try {
		const unitBase = astReport({
			functions: [rawFn({ file: "foo.go", name: "Run", cyclomatic: 3, cognitive: 2 })],
			dead_unexported: [{ file: "foo.go", line: 2, name: "knownDead" }],
		});
		const current = astReport({
			functions: [rawFn({ file: "foo.go", name: "Run", cyclomatic: 3, cognitive: 2 })],
			dead_unexported: [
				{ file: "foo.go", line: 2, name: "knownDead" },
				{ file: "foo.go", line: 20, name: "freshDead" },
			],
		});
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				return {
					code: 0,
					stdout: JSON.stringify(dir.includes("quality-rev-") ? unitBase : current),
					stderr: "",
				};
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;

		const first = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(
			first?.additionalContext ?? "",
			/NOTE pkg\/a\/foo\.go: unused private function\(s\) in unit \(freshDead\) — wire caller or delete before commit/,
		);
		assert.doesNotMatch(first?.additionalContext ?? "", /FIX pkg\/a\/foo\.go/);

		// Deduplicated on repeated identical edit.
		const second = await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		);
		assert.equal(second, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("emits deduplicated NOTE (not FIX) for mid-edit singleUse and 1-method parameter-bag rules while keeping >10-field type-lifetime as FIX", async () => {
	const repo = initRepo({ "pkg/a/foo.go": "package a\n" });
	try {
		const unitBase = astReport({
			functions: [rawFn({ file: "foo.go", name: "Run", cyclomatic: 3, cognitive: 2 })],
		});
		const bagOnly = astReport({
			functions: [rawFn({ file: "foo.go", name: "Run", cyclomatic: 3, cognitive: 2 })],
			single_use_structs: [{ file: "foo.go", line: 10, name: "tempParams", refs: 1 }],
			rule_findings: [
				{
					file: "foo.go",
					line: 20,
					rule: "type-lifetime",
					source: "astcheck:type-lifetime",
					severity: "error",
					symbol: "oneShotSetup",
					message: "unexported struct oneShotSetup has 5 fields, 0 signature refs, and only 1 externally-called method",
					value: 1,
				},
			],
		});
		const giantStruct = astReport({
			functions: [rawFn({ file: "foo.go", name: "Run", cyclomatic: 3, cognitive: 2 })],
			rule_findings: [
				{
					file: "foo.go",
					line: 30,
					rule: "type-lifetime",
					source: "astcheck:type-lifetime",
					severity: "error",
					symbol: "mainSourceInputs",
					message: "unexported struct mainSourceInputs has 17 fields (max 10); split cohesive concerns",
					value: 17,
				},
			],
		});
		let mode: "bag" | "giant" = "bag";
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				if (dir.includes("quality-rev-")) return { code: 0, stdout: JSON.stringify(unitBase), stderr: "" };
				return { code: 0, stdout: JSON.stringify(mode === "bag" ? bagOnly : giantStruct), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;

		const first = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(
			first?.additionalContext ?? "",
			/NOTE pkg\/a\/foo\.go: single-use \/ 1-method parameter-bag struct\(s\) in unit \(tempParams, oneShotSetup\)/,
		);
		assert.doesNotMatch(first?.additionalContext ?? "", /FIX pkg\/a\/foo\.go/);

		// Deduplicated on second identical edit.
		assert.equal(
			await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } }, { cwd: repo }),
			undefined,
		);

		// >10-field struct (value=17) still emits immediate FIX.
		mode = "giant";
		const giantRes = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(giantRes?.additionalContext ?? "", /FIX pkg\/a\/foo\.go.*mainSourceInputs has 17 fields/);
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
		assert.match(res?.additionalContext ?? "", /NOTE pkg\/a\/foo_test\.go: test cases changed vs HEAD \(removed \(1\): drop-row; edited \(1\): keep-row\)/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("emits deduplicated NOTE when a HEAD rationale comment is dropped during edit", async () => {
	const before = [
		"package a",
		"func Run(x int) int {",
		"\t// NOTE: preserve monotonic sequence numbers so downstream replicas avoid replay collisions",
		"\t// Keep tie-breaking deterministic across shard restarts because checkpoints rely on stable",
		"\t// ordering when merging partial cursor pages from standby workers.",
		"\tif x > 0 {",
		"\t\treturn x",
		"\t}",
		"\treturn 0",
		"}",
	].join("\n") + "\n";
	const afterDropped = [
		"package a",
		"func Run(x int) int {",
		"\tif x > 0 {",
		"\t\treturn x",
		"\t}",
		"\treturn 0",
		"}",
	].join("\n") + "\n";
	const repo = initRepo({ "pkg/a/foo.go": before });
	try {
		const cleanReport = astReport({
			functions: [rawFn({ file: "foo.go", name: "Run", cyclomatic: 2, cognitive: 1 })],
		});
		const { pi, handlers } = makePi({
			astcheck() {
				return { code: 0, stdout: JSON.stringify(cleanReport), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;

		writeRepoFile(repo, "pkg/a/foo.go", afterDropped);
		const first = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(
			first?.additionalContext ?? "",
			/NOTE pkg\/a\/foo\.go: domain\/rationale comment from HEAD was removed \("NOTE: preserve monotonic sequence numbers/,
		);

		// Deduplicated on repeated identical edit.
		const second = await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		);
		assert.equal(second, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter8: +16 cyc / -39 cog stays NOTE-only while +27 cyc / -10 cog / +12 funcs emits runaway helper slicing FIX", async () => {
	const repo = initRepo({ "pkg/a/foo.go": "package a\n" });
	try {
		const baseReport = astReport({
			functions: [
				rawFn({ file: "foo.go", name: "Big", cyclomatic: 10, cognitive: 45 }),
			],
		});
		// +16 cyc / -39 cog (hardMax=20, softMax=14): 16 <= hardMax+6 (26) -> NOTE only, never FIX.
		const normalSliceReport = astReport({
			functions: [
				rawFn({ file: "foo.go", name: "Big", cyclomatic: 6, cognitive: 3 }),
				rawFn({ file: "foo.go", name: "h1", cyclomatic: 5, cognitive: 1 }),
				rawFn({ file: "foo.go", name: "h2", cyclomatic: 5, cognitive: 1 }),
				rawFn({ file: "foo.go", name: "h3", cyclomatic: 5, cognitive: 1 }),
				rawFn({ file: "foo.go", name: "h4", cyclomatic: 5, cognitive: 0 }),
			],
		});
		// +27 cyc / -10 cog / +12 funcs (hardMax=14, hardMax+6=20): 27 > 20 && 12 >= 10 -> FIX.
		const runawayFns = [rawFn({ file: "foo.go", name: "Big", cyclomatic: 1, cognitive: 11 })];
		for (let i = 1; i <= 12; i++) {
			runawayFns.push(rawFn({ file: "foo.go", name: `h${i}`, cyclomatic: 3, cognitive: 2 }));
		}
		const runawayReport = astReport({ functions: runawayFns });

		let mode: "normal" | "runaway" = "normal";
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				if (dir.includes("quality-rev-")) return { code: 0, stdout: JSON.stringify(baseReport), stderr: "" };
				return { code: 0, stdout: JSON.stringify(mode === "normal" ? normalSliceReport : runawayReport), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;

		const normalRes = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(normalRes?.additionalContext ?? "", /NOTE pkg\/a\/foo\.go: total_cyclomatic grew \+16 vs HEAD/);
		assert.doesNotMatch(normalRes?.additionalContext ?? "", /FIX pkg\/a\/foo\.go/);

		mode = "runaway";
		const runawayRes = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		assert.match(
			runawayRes?.additionalContext ?? "",
			/FIX pkg\/a\/foo\.go.*runaway helper slicing: total_cyclomatic grew \+27 \(\+12 funcs vs commit hard max \+14\)/,
		);
		assert.doesNotMatch(runawayRes?.additionalContext ?? "", /NOTE pkg\/a\/foo\.go: total_cyclomatic grew \+27/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
