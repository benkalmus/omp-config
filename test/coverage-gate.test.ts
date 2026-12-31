import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { collectCoverageGateFindings } from "../omp/.omp/agent/hooks/lib/coverage-gate.ts";
import { defaultReferenceConfig } from "../omp/.omp/agent/hooks/lib/reference.ts";
import type { QualityDelta } from "../omp/.omp/agent/hooks/lib/quality.ts";
import { initRepo } from "./quality-test-support.ts";

interface ExecCall {
	cmd: string;
	args: string[];
	opts?: { cwd?: string; timeout?: number };
}

function makeDelta(file = "a.go", line = 3, cognitive = 3): QualityDelta {
	return {
		summary: {
			productionLinesDelta: 10,
			totalCognitiveDelta: cognitive,
			totalCyclomaticDelta: 3,
			funcCountDelta: 1,
		},
		functions: {
			added: [
				{
					file,
					name: "Work",
					line,
					cyclomatic: 3,
					cognitive,
					maxDepth: 1,
					paramCount: 1,
					closures: 0,
					exported: true,
					passThrough: false,
					callDepth: 0,
					callees: 0,
				},
			],
			removed: [],
			changed: [],
		},
		singleUseAdded: [],
		spacedSubtestsAdded: [],
		suppressionsAdded: [],
		testSkipsAdded: [],
		deadPrivateAdded: [],
		ruleFindingsAdded: [],
	} as unknown as QualityDelta;
}

function makeExecPi(
	handler: (cmd: string, args: string[], opts?: { cwd?: string; timeout?: number }) => { code: number; stdout: string; stderr: string } | Promise<{ code: number; stdout: string; stderr: string }>,
) {
	const calls: ExecCall[] = [];
	const pi = {
		async exec(cmd: string, args: string[], opts?: { cwd?: string; timeout?: number }) {
			calls.push({ cmd, args, opts });
			return handler(cmd, args, opts);
		},
	} as unknown as ExtensionAPI;
	return { pi, calls };
}

test("returns immediately when remaining wall budget is below 4s", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/app\n\ngo 1.22\n",
		"pkg/a/a.go": "package a\nfunc Work(x int) int {\n\tif x > 0 { return 1 }\n\treturn 0\n}\n",
	});
	try {
		const { pi, calls } = makeExecPi(() => ({ code: 0, stdout: "", stderr: "" }));
		const cfg = { ...defaultReferenceConfig(), coverageGate: "advisory" as const };
		const res = await collectCoverageGateFindings(
			pi,
			{ repoRoot: repo, baseRev: "HEAD", source: "index", startedAtMs: Date.now() - 18_000 },
			["pkg/a"],
			["pkg/a/a.go"],
			[{ pkg: "pkg/a", diff: makeDelta() }],
			cfg,
		);
		assert.deepEqual(res, { findings: [], advisoryRules: [] });
		assert.equal(calls.length, 0);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("scoped index diff uses repoRoot directly when goPkgs clean and skips cleanly when goPkgs dirty", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/app\n\ngo 1.22\n",
		"pkg/a/a.go": "package a\nfunc Work(x int) int {\n\tif x > 0 { return 1 }\n\treturn 0\n}\n",
	});
	try {
		const cfg = { ...defaultReferenceConfig(), coverageGate: "advisory" as const };

		// Dirty goPkgs -> skips without checkout-index or go test.
		const dirtyMock = makeExecPi((cmd, args) => {
			if (cmd === "git" && args[0] === "diff") return { code: 0, stdout: "pkg/a/a.go\n", stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		});
		const dirtyRes = await collectCoverageGateFindings(
			dirtyMock.pi,
			{ repoRoot: repo, baseRev: "HEAD", source: "index", startedAtMs: Date.now() },
			["pkg/a"],
			["pkg/a/a.go"],
			[{ pkg: "pkg/a", diff: makeDelta() }],
			cfg,
		);
		assert.deepEqual(dirtyRes, { findings: [], advisoryRules: [] });
		assert.equal(dirtyMock.calls.length, 1);
		assert.deepEqual(dirtyMock.calls[0]?.args, ["diff", "--name-only", "--", "pkg/a"]);

		// Clean goPkgs -> runs go test in repoRoot with timeout <= 8_000, never calls checkout-index.
		const cleanMock = makeExecPi((cmd, args) => {
			if (cmd === "git" && args[0] === "diff") return { code: 0, stdout: "", stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		});
		await collectCoverageGateFindings(
			cleanMock.pi,
			{ repoRoot: repo, baseRev: "HEAD", source: "index", startedAtMs: Date.now() },
			["pkg/a"],
			["pkg/a/a.go"],
			[{ pkg: "pkg/a", diff: makeDelta() }],
			cfg,
		);
		assert.ok(cleanMock.calls.every(c => !(c.cmd === "git" && c.args[0] === "checkout-index")));
		const goCall = cleanMock.calls.find(c => c.cmd === "go");
		assert.ok(goCall);
		assert.equal(goCall.opts?.cwd, repo);
		assert.ok((goCall.opts?.timeout ?? 0) >= 1_000 && (goCall.opts?.timeout ?? 99_999) <= 8_000);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("caps subsumed subtest leaves at 4 and runs leaf tests in parallel with <=5s timeout", async () => {
	const repo = initRepo({
		"go.mod": "module example.com/app\n\ngo 1.22\n",
		"pkg/a/a_test.go": [
			"package a",
			'import "testing"',
			"func TestWork(t *testing.T) {",
			'\tt.Run("a", func(t *testing.T) {})',
			'\tt.Run("b", func(t *testing.T) {})',
			"}",
			"",
		].join("\n"),
	});
	try {
		const cfg = { ...defaultReferenceConfig(), coverageGate: "advisory" as const };
		let inFlight = 0;
		let maxInFlight = 0;
		const leafTimeouts: number[] = [];

		const makeSubtestJson = (names: string[]) =>
			names.map(name => JSON.stringify({ Action: "pass", Test: `TestWork/${name}` })).join("\n");

		// 5 leaves exceeds MAX_SUBTEST_LEAVES (4) -> no leaf cover runs.
		const tooManyMock = makeExecPi((cmd, args) => {
			if (cmd === "git" && args[0] === "show") return { code: 1, stdout: "", stderr: "" };
			if (cmd === "go" && args.includes("-json")) {
				return { code: 0, stdout: makeSubtestJson(["a", "b", "c", "d", "e"]), stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		});
		await collectCoverageGateFindings(
			tooManyMock.pi,
			{ repoRoot: repo, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["pkg/a"],
			["pkg/a/a_test.go"],
			[],
			cfg,
		);
		assert.equal(tooManyMock.calls.filter(c => c.cmd === "go" && c.args.some(a => a.startsWith("-coverprofile="))).length, 0);

		// 2 leaves (<= 4) -> runs both in parallel with timeout <= 5_000 and detects subsumed subtest.
		const bothStarted = Promise.withResolvers<void>();
		const parallelMock = makeExecPi(async (cmd, args, opts) => {
			if (cmd === "git" && args[0] === "show") return { code: 1, stdout: "", stderr: "" };
			if (cmd === "go" && args.includes("-json")) {
				return { code: 0, stdout: makeSubtestJson(["a", "b"]), stderr: "" };
			}
			if (cmd === "go" && args.some(a => a.startsWith("-coverprofile="))) {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				leafTimeouts.push(opts?.timeout ?? 0);
				if (inFlight === 2) bothStarted.resolve();
				await bothStarted.promise;
				const profArg = args.find(a => a.startsWith("-coverprofile="))!;
				const profPath = profArg.slice("-coverprofile=".length);
				const isA = args.includes("^TestWork$/^a$");
				writeFileSync(
					profPath,
					isA
						? "mode: set\nexample.com/app/pkg/a/a.go:2.1,4.2 1 1\nexample.com/app/pkg/a/a.go:5.1,6.2 1 1\n"
						: "mode: set\nexample.com/app/pkg/a/a.go:2.1,4.2 1 1\n",
				);
				inFlight -= 1;
				return { code: 0, stdout: "", stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		});
		const res = await collectCoverageGateFindings(
			parallelMock.pi,
			{ repoRoot: repo, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["pkg/a"],
			["pkg/a/a_test.go"],
			[],
			cfg,
		);
		assert.equal(maxInFlight, 2);
		assert.equal(leafTimeouts.length, 2);
		for (const t of leafTimeouts) assert.ok(t >= 1_000 && t <= 5_000);
		assert.equal(res.advisoryRules.length, 1);
		assert.equal(res.advisoryRules[0]?.rule, "subsumed-subtest-row");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
