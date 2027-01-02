import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import astcheckGuard from "../omp/.omp/agent/hooks/post/astcheck-guard.ts";
import { astReport, initRepo, makePi } from "./quality-test-support.ts";

test("redundant-receiver-param-emits-one-time-note-without-blocking-mid-edit", async () => {
	// Setup
	const repo = initRepo({ "pkg/a/svc.go": "package a\n" });
	try {
		const base = astReport();
		const current = astReport({
			rule_findings: [
				{
					file: "svc.go",
					line: 10,
					rule: "redundant-receiver-param",
					severity: "error",
					symbol: "(*Svc).run",
					message: 'method (*Svc).run takes param "cfg" always passed as receiver.cfg',
					value: 1,
				},
			],
		});
		const { pi, handlers } = makePi({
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

		// Action
		const first = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string } | undefined;
		const second = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string } | undefined;

		// Assert
		const context = first?.additionalContext ?? "";
		assert.match(context, /^\[astcheck-guard\]/);
		assert.doesNotMatch(context, /FIX pkg\/a\/svc\.go/);
		assert.match(
			context,
			/NOTE pkg\/a\/svc\.go: redundant-receiver-param on \(\*Svc\)\.run — update signature and callers before commit/,
		);
		assert.equal(second, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("preexisting-redundant-receiver-param-stays-silent-mid-edit", async () => {
	// Setup
	const repo = initRepo({ "pkg/a/svc.go": "package a\n" });
	try {
		const finding = {
			file: "svc.go",
			line: 10,
			rule: "redundant-receiver-param",
			severity: "error",
			symbol: "(*Svc).run",
			message: 'method (*Svc).run takes param "cfg" always passed as receiver.cfg',
			value: 1,
		};
		const steady = astReport({ rule_findings: [finding] });
		const { pi, handlers } = makePi({
			astcheck() {
				return { code: 0, stdout: JSON.stringify(steady), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;

		// Action
		const result = await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } },
			{ cwd: repo },
		);

		// Assert
		assert.equal(result, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("live-unit-type-ledger-catches-cross-file-parallel-method-structs-and-unpack-return-bag-immediately", async () => {
	// Setup
	const repo = initRepo({
		"pkg/a/main.go": "package a\n",
		"pkg/a/injected.go": "package a\n",
	});
	try {
		const unitBase = astReport({
			prod_types: [{ file: "main.go", line: 5, name: "MainSearch", exported: true, fields: 5, methods: ["Run"] }],
			functions: [{ file: "main.go", name: "MainSearch.Run", line: 10, cyclomatic: 18, cognitive: 35, exported: true }],
		});
		const mainEdited = astReport({
			prod_types: [
				{ file: "main.go", line: 5, name: "MainSearch", exported: true, fields: 5, methods: ["Run"] },
				{ file: "main.go", line: 20, name: "mainScope", exported: false, fields: 5, methods: ["build", "search"] },
			],
			functions: [{ file: "main.go", name: "(*mainScope).build", line: 25, cyclomatic: 3, cognitive: 4 }],
		});
		const injectedEdited = astReport({
			prod_types: [
				{ file: "main.go", line: 5, name: "MainSearch", exported: true, fields: 5, methods: ["Run"] },
				{ file: "main.go", line: 20, name: "mainScope", exported: false, fields: 5, methods: ["build", "search"] },
				{ file: "injected.go", line: 15, name: "injectedScope", exported: false, fields: 5, methods: ["build", "search"] },
			],
			functions: [{ file: "injected.go", name: "(*injectedScope).build", line: 20, cyclomatic: 3, cognitive: 4 }],
			rule_findings: [
				{
					file: "injected.go",
					line: 40,
					rule: "type-lifetime",
					source: "astcheck:type-lifetime:unpack-return-bag",
					severity: "error",
					symbol: "unpackResult",
					message: "unexported 0-method struct unpackResult (4 fields) is only returned by 1 helper and unpacked by callers",
					value: 1,
				},
			],
		});
		const afterMainScopeRemoved = astReport({
			prod_types: [
				{ file: "main.go", line: 5, name: "MainSearch", exported: true, fields: 5, methods: ["Run"] },
				{ file: "injected.go", line: 15, name: "injectedScope", exported: false, fields: 5, methods: ["build", "search"] },
			],
			functions: [{ file: "injected.go", name: "(*injectedScope).build", line: 20, cyclomatic: 3, cognitive: 4 }],
		});
		let phase: "parallel" | "collapsed" = "parallel";
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				if (dir.includes("quality-rev-")) return { code: 0, stdout: JSON.stringify(unitBase), stderr: "" };
				const fileIdx = args.indexOf("-file");
				const fileArg = fileIdx >= 0 ? args[fileIdx + 1] : "";
				if (phase === "collapsed") return { code: 0, stdout: JSON.stringify(afterMainScopeRemoved), stderr: "" };
				return {
					code: 0,
					stdout: JSON.stringify(fileArg === "main.go" ? mainEdited : injectedEdited),
					stderr: "",
				};
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;

		// Action
		const step1 = await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/main.go" } }, { cwd: repo });
		const step2 = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/injected.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string } | undefined;
		phase = "collapsed";
		const step3 = await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/injected.go" } }, { cwd: repo });

		// Assert
		assert.equal(step1, undefined);
		const ctx2 = step2?.additionalContext ?? "";
		assert.match(ctx2, /FIX pkg\/a\/injected\.go/);
		assert.match(ctx2, /\[91%\] parallel-method-structs: newly added unexported types mainScope \(main\.go:20\) and injectedScope \(injected\.go:15\)/);
		assert.match(ctx2, /\[84%\] type-lifetime: unexported 0-method struct unpackResult/);
		assert.equal(step3, undefined, "removing sibling mainScope outside edit should leave zero phantom parallel-method-structs error");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("advisory-dedupe-suppresses-shifted-line-and-changed-cyc-while-emitting-distinct-symbol", async () => {
	// Setup
	const repo = initRepo({ "pkg/a/svc.go": "package a\n" });
	try {
		const unitBase = astReport({
			functions: [
				{ file: "svc.go", name: "HotOne", line: 10, cyclomatic: 24, cognitive: 30, exported: true },
				{ file: "svc.go", name: "HotTwo", line: 60, cyclomatic: 22, cognitive: 28, exported: true },
			],
		});
		const edit1 = astReport({
			functions: [
				{ file: "svc.go", name: "HotOne", line: 10, cyclomatic: 18, cognitive: 22, exported: true },
				{ file: "svc.go", name: "HotTwo", line: 60, cyclomatic: 22, cognitive: 28, exported: true },
			],
		});
		const edit2ShiftedAndFurtherReduced = astReport({
			functions: [
				{ file: "svc.go", name: "HotOne", line: 14, cyclomatic: 16, cognitive: 19, exported: true },
				{ file: "svc.go", name: "HotTwo", line: 64, cyclomatic: 22, cognitive: 28, exported: true },
			],
		});
		const edit3DistinctSymbol = astReport({
			functions: [
				{ file: "svc.go", name: "HotOne", line: 14, cyclomatic: 16, cognitive: 19, exported: true },
				{ file: "svc.go", name: "HotTwo", line: 64, cyclomatic: 17, cognitive: 20, exported: true },
			],
		});
		let step = 0;
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				if (dir.includes("quality-rev-")) return { code: 0, stdout: JSON.stringify(unitBase), stderr: "" };
				step += 1;
				const cur = step === 1 ? edit1 : step === 2 ? edit2ShiftedAndFurtherReduced : edit3DistinctSymbol;
				return { code: 0, stdout: JSON.stringify(cur), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;

		// Action
		const res1 = (await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } }, { cwd: repo })) as
			| { additionalContext?: string }
			| undefined;
		const res2 = await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } }, { cwd: repo });
		const res3 = (await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } }, { cwd: repo })) as
			| { additionalContext?: string }
			| undefined;

		// Assert
		assert.match(res1?.additionalContext ?? "", /residual-touched-hotspot:.*HotOne/);
		assert.equal(res2, undefined, "same symbol HotOne with shifted line and updated cyc/cog should stay silent");
		assert.match(res3?.additionalContext ?? "", /residual-touched-hotspot:.*HotTwo/);
		assert.doesNotMatch(res3?.additionalContext ?? "", /HotOne/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("deferred-fragment-file-emits-mid-edit-note-when-caller-references-new-private-file", async () => {
	// Setup
	const repo = initRepo({ "pkg/a/svc.go": "package a\n" });
	try {
		const unitBase = astReport({
			file_stats: { "svc.go": { lines: 40, cognitive: 20 } },
			functions: [{ file: "svc.go", name: "Run", line: 10, cyclomatic: 4, cognitive: 6, exported: true }],
		});
		const afterWithFragment = astReport({
			file_stats: {
				"svc.go": { lines: 38, cognitive: 18 },
				"search_context.go": { lines: 12, cognitive: 2 },
			},
			functions: [{ file: "svc.go", name: "Run", line: 10, cyclomatic: 3, cognitive: 4, exported: true }],
			rule_findings: [
				{
					rule: "fragment-file",
					file: "search_context.go",
					line: 1,
					severity: "error",
					source: "astcheck:fragment-file",
					symbol: "search_context.go",
					value: 1,
					message:
						"private-only file search_context.go has total_cognitive=2 (min 12) and 0 types/exports; inline into caller file(s) svc.go",
				},
			],
		});
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				const rep = dir.includes("quality-rev-") ? unitBase : afterWithFragment;
				return { code: 0, stdout: JSON.stringify(rep), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;

		// Action
		const res = (await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } }, { cwd: repo })) as
			| { additionalContext?: string }
			| undefined;

		// Assert
		assert.match(res?.additionalContext ?? "", /NOTE pkg\/a\/svc\.go: fragment-file on search_context\.go/);
		assert.doesNotMatch(res?.additionalContext ?? "", /FIX pkg\/a\/svc\.go/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("headless-session-stop-continues-on-unresolved-fix-and-clears-once-fixed", async () => {
	// Setup
	const repo = initRepo({ "pkg/a/svc.go": "package a\n" });
	try {
		const unitBase = astReport({
			functions: [{ file: "svc.go", name: "Run", line: 10, cyclomatic: 3, cognitive: 2, exported: true }],
		});
		const brokenAfter = astReport({
			functions: [{ file: "svc.go", name: "Run", line: 10, cyclomatic: 14, cognitive: 20, exported: true }],
		});
		const cleanAfter = astReport({
			functions: [{ file: "svc.go", name: "Run", line: 10, cyclomatic: 5, cognitive: 6, exported: true }],
		});
		let fixed = false;
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				const rep = dir.includes("quality-rev-") ? unitBase : fixed ? cleanAfter : brokenAfter;
				return { code: 0, stdout: JSON.stringify(rep), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const onStop = handlers.get("session_stop")!;
		const headlessCtx = { cwd: repo, hasUI: false };

		// Action
		await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } }, headlessCtx);
		const stopWhileBroken = (await onStop({}, headlessCtx)) as { continue?: boolean; additionalContext?: string };
		fixed = true;
		await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } }, headlessCtx);
		const stopAfterClean = await onStop({}, headlessCtx);

		const subCtx = { cwd: repo, hasUI: false, agent: { kind: "sub" } };
		fixed = false;
		await handlers.get("session_start")!({}, subCtx);
		await toolResult({ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } }, subCtx);
		const subStopBroken = (await onStop({}, subCtx)) as { continue?: boolean; additionalContext?: string };

		// Assert
		assert.equal(stopWhileBroken?.continue, true);
		assert.match(stopWhileBroken?.additionalContext ?? "", /Unresolved - FIX structural\/complexity violations remain/);
		assert.equal(stopAfterClean, undefined);
		assert.equal(subStopBroken?.continue, true, "subagents must also be blocked from stopping with unresolved - FIX violations");
		assert.match(subStopBroken?.additionalContext ?? "", /before returning/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("bash-baseline-scan-emits-refactor-map-once-for-multi-hotspot-units", async () => {
	// Setup
	const repo = initRepo({ "pkg/a/svc.go": "package a\n" });
	try {
		const { pi, handlers } = makePi({});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const ctx = { cwd: repo, hasUI: false };
		const scanJson = JSON.stringify(
			astReport({
				functions: [
					{ file: "main.go", name: "MainSearch.CreateTasks", line: 40, cyclomatic: 17, cognitive: 30, exported: true },
					{ file: "injected.go", name: "InjectedSearch.CreateTasks", line: 28, cyclomatic: 14, cognitive: 27, exported: true },
				],
				rule_findings: [
					{
						file: "injected.go",
						line: 28,
						rule: "dup-code",
						source: "astcheck:dup-code:parallel-method",
						severity: "advisory",
						message: "parallel methods MainSearch.CreateTasks and InjectedSearch.CreateTasks (overlap=0.68)",
					},
				],
			}),
		);

		// Action
		const rootCall = await toolResult(
			{ isError: false, toolName: "bash", input: { command: "astcheck -dir pkg/a -shallow -root CreateTasks" }, output: scanJson },
			ctx,
		);
		const firstDirScan = (await toolResult(
			{ isError: false, toolName: "bash", input: { command: "astcheck -dir pkg/a -shallow" }, output: scanJson },
			ctx,
		)) as { additionalContext?: string } | undefined;
		const duplicateDirScan = await toolResult(
			{ isError: false, toolName: "bash", input: { command: "astcheck -dir pkg/a -shallow" }, output: scanJson },
			ctx,
		);

		// Assert
		assert.equal(rootCall, undefined, "-root call-depth scan must not emit duplicate [refactor-map]");
		assert.match(firstDirScan?.additionalContext ?? "", /\[refactor-map\] Multi-hotspot unit \(2 functions > 10\/15\)/);
		assert.match(firstDirScan?.additionalContext ?? "", /MainSearch\.CreateTasks \(cyc=17, cog=30\)/);
		assert.match(firstDirScan?.additionalContext ?? "", /Cross-function duplicates to unify FIRST/);
		assert.match(firstDirScan?.additionalContext ?? "", /max 1 new unexported struct\(s\) for this 2-hotspot unit/);
		assert.equal(duplicateDirScan, undefined, "same target directory emits [refactor-map] at most once per session");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("canonical-path-clears-active-fix-across-absolute-write-and-relative-edit", async () => {
	// Setup
	const repo = initRepo({ "pkg/a/svc.go": "package a\nfunc Run() {}\n" });
	try {
		let broken = true;
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				const isHead = dir.includes("quality-rev-");
				return {
					code: 0,
					stdout: JSON.stringify(
						astReport({
							functions: [
								{
									file: "svc.go",
									name: "Run",
									line: 2,
									cyclomatic: isHead ? 2 : broken ? 14 : 3,
									cognitive: isHead ? 1 : broken ? 20 : 2,
									exported: true,
								},
							],
						}),
					),
					stderr: "",
				};
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const sessionStop = handlers.get("session_stop")!;
		const ctx = { cwd: repo, hasUI: false };

		// Action: write with absolute path introduces - FIX, then edit with relative path fixes it.
		const absFile = join(repo, "pkg/a/svc.go");
		await toolResult({ isError: false, toolName: "write", input: { path: absFile } }, ctx);
		const stopBroken = (await sessionStop({}, ctx)) as { continue?: boolean } | undefined;
		broken = false;
		await toolResult({ isError: false, toolName: "edit", input: { input: `${"@" + "@:open "}pkg/a/svc.go\n` } }, ctx);
		const stopFixed = await sessionStop({}, ctx);

		// Assert
		assert.equal(stopBroken?.continue, true);
		assert.equal(stopFixed, undefined, "relative edit must clear activeFixFiles entry added by absolute write");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("redirected-baseline-scan-runs-adapter-directly-and-includes-max-struct-budget", async () => {
	// Setup
	const repo = initRepo({ "pkg/a/svc.go": "package a\nfunc Run() {}\n" });
	try {
		let calls = 0;
		const { pi, handlers } = makePi({
			astcheck() {
				calls += 1;
				return {
					code: 0,
					stdout: JSON.stringify(
						astReport({
							functions: [
								{ file: "main.go", name: "Main", line: 10, cyclomatic: 15, cognitive: 24, exported: true },
								{ file: "inj.go", name: "Inject", line: 20, cyclomatic: 14, cognitive: 21, exported: true },
							],
						}),
					),
					stderr: "",
				};
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const ctx = { cwd: repo, hasUI: false };

		// Action
		const redirected = (await toolResult(
			{
				isError: false,
				toolName: "bash",
				input: { command: "astcheck -dir pkg/a > .baseline-astcheck.txt" },
				output: "",
			},
			ctx,
		)) as { additionalContext?: string } | undefined;
		const secondScan = await toolResult(
			{
				isError: false,
				toolName: "bash",
				input: { command: "astcheck -dir pkg/a | jq '.summary'" },
				output: '{"hotspotCount": 2}',
			},
			ctx,
		);

		// Assert
		assert.equal(calls, 1, "direct adapter fallback runs once and caches per targetDir");
		assert.match(redirected?.additionalContext ?? "", /\[refactor-map\] Multi-hotspot unit \(2 functions > 10\/15\)/);
		assert.match(redirected?.additionalContext ?? "", /max 1 new unexported struct\(s\)/);
		assert.equal(secondScan, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("defers-new-struct-sprawl-mid-edit-while-other-unit-files-have-unedited-hotspots", async () => {
	// Setup
	const repo = initRepo({
		"pkg/a/first.go": "package a\nfunc First() {}\n",
		"pkg/a/other.go": "package a\nfunc Other() {}\n",
	});
	try {
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				const isHead = dir.includes("quality-rev-");
				if (isHead) {
					return {
						code: 0,
						stdout: JSON.stringify(
							astReport({
								functions: [
									{ file: "first.go", name: "First", line: 2, cyclomatic: 14, cognitive: 22, exported: true },
									{ file: "other.go", name: "Other", line: 2, cyclomatic: 16, cognitive: 24, exported: true },
								],
							}),
						),
						stderr: "",
					};
				}
				return {
					code: 0,
					stdout: JSON.stringify(
						astReport({
							prod_types: [
								{ file: "first.go", line: 5, name: "s1", exported: false, fields: 2, methods: [] },
								{ file: "first.go", line: 10, name: "s2", exported: false, fields: 2, methods: [] },
								{ file: "first.go", line: 15, name: "s3", exported: false, fields: 2, methods: [] },
								{ file: "first.go", line: 20, name: "s4", exported: false, fields: 2, methods: [] },
							],
							functions: [
								{ file: "first.go", name: "First", line: 2, cyclomatic: 6, cognitive: 8, exported: true },
							],
						}),
					),
					stderr: "",
				};
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;
		const sessionStop = handlers.get("session_stop")!;
		const ctx = { cwd: repo, hasUI: false };

		// Action
		const res = (await toolResult(
			{ isError: false, toolName: "edit", input: { input: `${"@" + "@:open "}pkg/a/first.go\n` } },
			ctx,
		)) as { additionalContext?: string } | undefined;
		const stopCheck = await sessionStop({}, ctx);

		// Assert
		assert.doesNotMatch(res?.additionalContext ?? "", /- FIX /);
		assert.match(res?.additionalContext ?? "", /NOTE pkg\/a\/first\.go: deferred mid-edit.*new-struct-sprawl/);
		assert.equal(stopCheck, undefined, "deferred sprawl note must not stall mid-slice session_stop");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
