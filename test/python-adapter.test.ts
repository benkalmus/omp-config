import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pythonAdapter } from "../omp/.omp/agent/hooks/lib/adapters/python.ts";
import { makeQualityReport, type RuleFinding } from "../omp/.omp/agent/hooks/lib/quality.ts";
import astcheckGuard from "../omp/.omp/agent/hooks/post/astcheck-guard.ts";
import qualityGate from "../omp/.omp/agent/hooks/post/quality-gate.ts";
import {
	initRepo,
	makePi,
	stageRepoFile,
	writeRepoFile,
	type ExecResult,
} from "./quality-test-support.ts";

function emptyReport(ruleFindings: RuleFinding[] = []) {
	return makeQualityReport({
		productionLines: 0,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings,
	});
}

test("collects Python units, filters ignored paths, and identifies test files", () => {
	assert.deepEqual(
		pythonAdapter.collectUnits([
			"pkg/a/foo.py",
			"pkg/a/README.md",
			"pkg/b/bar.py",
			"vendor/x.py",
			".venv/lib/site.py",
		]),
		["pkg/a", "pkg/b"],
	);
	assert.equal(pythonAdapter.handlesFile("foo.py"), true);
	assert.equal(pythonAdapter.handlesFile("foo.pyi"), false);
	assert.equal(pythonAdapter.handlesFile("vendor/x.py"), false);
	assert.equal(pythonAdapter.isTestFile("test_foo.py"), true);
	assert.equal(pythonAdapter.isTestFile("foo_test.py"), true);
	assert.equal(pythonAdapter.isTestFile("conftest.py"), true);
	assert.equal(pythonAdapter.isTestFile("foo.py"), false);
});

test("merges pycheck metrics with ruff and pyright findings", async () => {
	const unitDir = realpathSync(mkdtempSync(join(tmpdir(), "python-adapter-")));
	writeFileSync(join(unitDir, "foo.py"), "def run() -> int:\n    return 1\n", "utf8");
	const files = [join(unitDir, "foo.py")];
	const pycheckReport = makeQualityReport({
		productionLines: 12,
		functions: [
			{
				file: "foo.py",
				name: "run",
				line: 1,
				cyclomatic: 2,
				cognitive: 2,
				paramCount: 1,
				exported: true,
				passThrough: false,
			},
		],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [],
	});
	const cwdLog: string[] = [];
	const { pi } = makePi({
		exec(cmd, args, cwd) {
			cwdLog.push(`${cmd}@${cwd}`);
			if (cmd === "pycheck") {
				assert.deepEqual(args, [
					"-dir",
					unitDir,
					"-unit",
					".",
					"-timeout-ms",
					"30000",
					"--dup-interfaces=true",
					"--dup-configs=false",
					"--min-file-cog=12",
					"--split-file-cog=60",
				]);
				return { code: 0, stdout: JSON.stringify(pycheckReport), stderr: "" };
			}
			if (cmd === "ruff") {
				assert.equal(args[0], "check");
				assert.equal(args.includes("E722,B006,S110,F401,F841,PT006"), true);
				assert.equal(args.includes(files[0]), true);
				return {
					code: 1,
					stdout: JSON.stringify([
						{
							code: "E722",
							filename: files[0],
							location: { row: 4 },
							message: "Do not use bare `except`",
						},
					]),
					stderr: "",
				};
			}
			if (cmd === "pyright") {
				assert.deepEqual(args, ["--outputjson", "--project", "/repo", files[0]]);
				return {
					code: 1,
					stdout: JSON.stringify({
						generalDiagnostics: [
							{
								file: files[0],
								severity: "error",
								message: 'Type "int" is not assignable\n  to "str"',
								rule: "reportReturnType",
								range: { start: { line: 1 } },
							},
							{
								file: files[0],
								severity: "warning",
								message: "ignored warning",
								range: { start: { line: 0 } },
							},
						],
					}),
					stderr: "",
				};
			}
			return undefined;
		},
	});
	try {
		const report = await pythonAdapter.analyze(pi as never, {
			unitDir,
			cwd: "/repo",
			repoRoot: "/repo",
			referenceCorpus: "unit",
		});
		assert.equal(report.summary.funcCount, 1);
		assert.deepEqual(report.ruleFindings, [
			{ rule: "ruff:E722", file: "foo.py", line: 4, message: "Do not use bare `except`", source: "python:ruff" },
			{
				rule: "pyright:reportReturnType",
				file: "foo.py",
				line: 2,
				message: 'Type "int" is not assignable to "str"',
				source: "python:pyright",
			},
		]);
		assert.ok(cwdLog.includes("ruff@/repo"));
		assert.ok(cwdLog.includes("pyright@/repo"));
	} finally {
		rmSync(unitDir, { recursive: true, force: true });
	}
});

test("empty units skip tool execution", async () => {
	const { pi, calls } = makePi();
	const report = await pythonAdapter.analyze(pi as never, {
		unitDir: "/definitely/missing",
		cwd: "/repo",
		repoRoot: "/repo",
	});
	assert.equal(report.summary.funcCount, 0);
	assert.equal(calls.length, 0);
});

test("reports ruff failures with tool context", async () => {
	const repo = initRepo({ "pkg/a/foo.py": "def run():\n    return 1\n" });
	try {
		const { pi } = makePi({
			exec(cmd) {
				if (cmd === "pycheck") {
					return { code: 0, stdout: JSON.stringify(emptyReport()), stderr: "" };
				}
				if (cmd === "ruff") return { code: 2, stdout: "", stderr: "ruff exploded" };
				return { code: 0, stdout: "{}", stderr: "" };
			},
		});
		await assert.rejects(
			() => pythonAdapter.analyze(pi as never, { unitDir: join(repo, "pkg/a"), cwd: repo, repoRoot: repo }),
			/ruff failed \(ruff exploded; command=ruff check/,
		);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("gate blocks new Python rule findings and guard reports them", async () => {
	const repo = initRepo({ "pkg/a/foo.py": "def run():\n    return 1\n" });
	try {
		writeRepoFile(repo, ".omp-quality.json", JSON.stringify({ enforcement: "block" }));
		stageRepoFile(repo, "pkg/a/foo.py", "def run():\n    try:\n        return 1\n    except:\n        pass\n");
		writeRepoFile(repo, ".venv/bin/python", "");
		const pyrightArgs: string[][] = [];
		const handler = (cmd: string, args: string[]): ExecResult | undefined => {
			if (cmd === "pycheck") {
				return { code: 0, stdout: JSON.stringify(emptyReport()), stderr: "" };
			}
			if (cmd === "ruff") {
				const files = args.filter(arg => arg.endsWith(".py"));
				const filename = files[0] ?? "";
				if (filename.includes("quality-rev-")) {
					return { code: 0, stdout: "[]", stderr: "" };
				}
				return {
					code: 1,
					stdout: JSON.stringify([
						{
							code: "E722",
							filename,
							location: { row: 4 },
							message: "Do not use bare `except`",
						},
					]),
					stderr: "",
				};
			}
			if (cmd === "pyright") {
				pyrightArgs.push(args);
				return { code: 0, stdout: JSON.stringify({ generalDiagnostics: [] }), stderr: "" };
			}
			return undefined;
		};
		const gate = makePi({ exec: handler });
		qualityGate(gate.pi as never);
		const gateRes = (await gate.handlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "git commit -m 'x'" } },
			{ cwd: repo, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(gateRes?.block, true);
		assert.match(gateRes?.reason ?? "", /pkg\/a: \+1 new rule finding\(s\) \(ruff:E722\)/);
		const venvPython = join(repo, ".venv", "bin", "python");
		const assertProjectArgs = (calls: string[][]) => {
			assert.equal(calls.length > 0, true);
			for (const args of calls) {
				assert.equal(args[args.indexOf("--project") + 1], repo);
				assert.equal(args[args.indexOf("--pythonpath") + 1], venvPython);
			}
		};
		assertProjectArgs(pyrightArgs);
		const basePyright = pyrightArgs.filter(args => args.some(arg => arg.includes("quality-rev-")));
		const currentPyright = pyrightArgs.filter(args => args.some(arg => arg.includes("quality-index-")));
		assert.equal(basePyright.length, 0);
		assert.ok(currentPyright.length > 0);

		pyrightArgs.length = 0;
		const guard = makePi({ exec: handler });
		astcheckGuard(guard.pi as never);
		const guardRes = (await guard.handlers.get("tool_result")!(
			{ isError: false, toolName: "write", input: { path: "pkg/a/foo.py" } },
			{ cwd: repo },
		)) as { additionalContext?: string };
		const context = guardRes?.additionalContext ?? "";
		assert.match(context, /^\[astcheck-guard\]/);
		assert.match(context, /FIX pkg\/a\/foo\.py/);
		assert.match(context, /foo\.py:4 \[80%\] ruff:E722: Do not use bare `except`/);
		assertProjectArgs(pyrightArgs);
		assert.ok(pyrightArgs.some(args => args.some(arg => arg.includes("quality-rev-"))));
		assert.ok(pyrightArgs.some(args => args.some(arg => arg.endsWith("pkg/a/foo.py"))));
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("preserves ruff and pyright findings when unitDir goes through a symlink", async () => {
	const dir = mkdtempSync(join(tmpdir(), "py-adapter-sym-"));
	const realUnit = join(dir, "real-pkg");
	const linkUnit = join(dir, "link-pkg");
	mkdirSync(realUnit, { recursive: true });
	writeFileSync(join(realUnit, "a.py"), "def f():\n    pass\n");
	symlinkSync(realUnit, linkUnit, "dir");

	try {
		const { pi } = makePi({
			exec(cmd) {
				if (cmd === "pycheck") {
					return {
						code: 0,
						stdout: JSON.stringify({
							summary: {
								production_lines: 2,
								func_count: 1,
								max_cyclomatic: 1,
								max_cognitive: 0,
								total_cyclomatic: 1,
								total_cognitive: 0,
								pass_through_count: 0,
								single_use_count: 0,
								dead_private_count: 0,
							},
							functions: [],
							singleUse: [],
							spacedSubtests: [],
							suppressions: [],
							testSkips: [],
							deadPrivate: [],
							ruleFindings: [],
						}),
						stderr: "",
					};
				}
				if (cmd === "ruff") {
					return {
						code: 1,
						stdout: JSON.stringify([
							{ filename: join(realUnit, "a.py"), code: "E722", message: "Do not use bare except", location: { row: 2 } },
						]),
						stderr: "",
					};
				}
				if (cmd === "pyright") {
					return {
						code: 1,
						stdout: JSON.stringify({
							generalDiagnostics: [
								{ file: join(realUnit, "a.py"), severity: "error", rule: "reportReturnType", message: "bad return", range: { start: { line: 1 } } },
							],
						}),
						stderr: "",
					};
				}
				throw new Error(`unexpected cmd ${cmd}`);
			},
		});
		const report = await pythonAdapter.analyze(pi as never, {
			unitDir: linkUnit,
			cwd: dir,
		});
		assert.equal(report.ruleFindings.length, 2);
		assert.equal(report.ruleFindings[0]!.file, "a.py");
		assert.equal(report.ruleFindings[1]!.file, "a.py");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
