import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { collectCoverageGateFindings } from "../omp/.omp/agent/hooks/lib/coverage-gate.ts";
import { defaultReferenceConfig } from "../omp/.omp/agent/hooks/lib/reference.ts";
import type { QualityDelta } from "../omp/.omp/agent/hooks/lib/quality.ts";
import { initRepo, runCommand, writeRepoFile } from "./quality-test-support.ts";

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

function makeRealPi(): ExtensionAPI {
	return {
		async exec(cmd: string, args: string[], opts?: { cwd?: string }) {
			return runCommand(opts?.cwd ?? "", cmd, args);
		},
	} as unknown as ExtensionAPI;
}

function makeDeltaWithFns(
	added: Array<{ file: string; name: string; line: number; cognitive: number; exported: boolean }>,
): QualityDelta {
	return {
		functions: {
			added: added.map(fn => ({
				file: fn.file,
				name: fn.name,
				line: fn.line,
				cyclomatic: fn.cognitive + 1,
				cognitive: fn.cognitive,
				maxDepth: 1,
				paramCount: 2,
				closures: 0,
				exported: fn.exported,
				passThrough: false,
				callDepth: 0,
				callees: 0,
			})),
			removed: [],
			changed: [],
		},
	} as unknown as QualityDelta;
}

const SHARED_KEY_GO = [
	"package store",
	"",
	'import (',
	'\t"errors"',
	'\t"strings"',
	")",
	"",
	'var ErrNotFound = errors.New("not found")',
	"",
	"func buildSharedKey(tenant, raw string) (string, error) {",
	'\tif tenant == "" {',
	'\t\treturn "", errors.New("empty tenant")',
	"\t}",
	'\tif raw == "" {',
	'\t\treturn "", errors.New("empty raw")',
	"\t}",
	'\tif strings.Contains(raw, ":") {',
	'\t\treturn "", errors.New("colon in raw")',
	"\t}",
	'\treturn tenant + ":" + raw, nil',
	"}",
	"",
	"func GetItem(m map[string]string, tenant, raw string) (string, error) {",
	"\tk, err := buildSharedKey(tenant, raw)",
	"\tif err != nil {",
	'\t\treturn "", err',
	"\t}",
	"\tv, ok := m[k]",
	"\tif !ok {",
	'\t\treturn "", ErrNotFound',
	"\t}",
	"\treturn v, nil",
	"}",
	"",
	"func DeleteItem(m map[string]string, tenant, raw string) error {",
	"\tk, err := buildSharedKey(tenant, raw)",
	"\tif err != nil {",
	"\t\treturn err",
	"\t}",
	"\tif _, ok := m[k]; !ok {",
	"\t\treturn ErrNotFound",
	"\t}",
	"\tdelete(m, k)",
	"\treturn nil",
	"}",
	"",
].join("\n");

const SHARED_KEY_TESTS_REPLAY = [
	"package store",
	"",
	'import "testing"',
	"",
	"func TestBuildSharedKey(t *testing.T) {",
	'\tt.Run("happy-path", func(t *testing.T) {',
	'\t\tgot, err := buildSharedKey("t1", "k1")',
	'\t\tif err != nil || got != "t1:k1" { t.Fatalf("got=%q err=%v", got, err) }',
	"\t})",
	'\tt.Run("empty-tenant", func(t *testing.T) {',
	'\t\tif _, err := buildSharedKey("", "k1"); err == nil { t.Fatal("want err") }',
	"\t})",
	'\tt.Run("empty-raw", func(t *testing.T) {',
	'\t\tif _, err := buildSharedKey("t1", ""); err == nil { t.Fatal("want err") }',
	"\t})",
	'\tt.Run("colon-in-raw", func(t *testing.T) {',
	'\t\tif _, err := buildSharedKey("t1", "a:b"); err == nil { t.Fatal("want err") }',
	"\t})",
	"}",
	"",
	"func TestGetItem(t *testing.T) {",
	'\tm := map[string]string{"t1:k1": "v1"}',
	'\tt.Run("happy-path", func(t *testing.T) {',
	'\t\tgot, err := GetItem(m, "t1", "k1")',
	'\t\tif err != nil || got != "v1" { t.Fatalf("got=%q err=%v", got, err) }',
	"\t})",
	'\tt.Run("empty-tenant", func(t *testing.T) {',
	'\t\tif _, err := GetItem(m, "", "k1"); err == nil { t.Fatal("want err") }',
	"\t})",
	'\tt.Run("empty-raw", func(t *testing.T) {',
	'\t\tif _, err := GetItem(m, "t1", ""); err == nil { t.Fatal("want err") }',
	"\t})",
	'\tt.Run("colon-in-raw", func(t *testing.T) {',
	'\t\tif _, err := GetItem(m, "t1", "a:b"); err == nil { t.Fatal("want err") }',
	"\t})",
	"}",
	"",
	"func TestDeleteItem(t *testing.T) {",
	'\tt.Run("happy-path", func(t *testing.T) {',
	'\t\tm := map[string]string{"t1:k1": "v1"}',
	'\t\tif err := DeleteItem(m, "t1", "k1"); err != nil { t.Fatalf("err=%v", err) }',
	"\t})",
	'\tt.Run("empty-tenant", func(t *testing.T) {',
	'\t\tif err := DeleteItem(map[string]string{}, "", "k1"); err == nil { t.Fatal("want err") }',
	"\t})",
	'\tt.Run("empty-raw", func(t *testing.T) {',
	'\t\tif err := DeleteItem(map[string]string{}, "t1", ""); err == nil { t.Fatal("want err") }',
	"\t})",
	'\tt.Run("colon-in-raw", func(t *testing.T) {',
	'\t\tif err := DeleteItem(map[string]string{}, "t1", "a:b"); err == nil { t.Fatal("want err") }',
	"\t})",
	"}",
	"",
].join("\n");

const SHARED_KEY_TESTS_LEAN = [
	"package store",
	"",
	'import "testing"',
	"",
	"func TestBuildSharedKey(t *testing.T) {",
	'\tt.Run("happy-path", func(t *testing.T) {',
	'\t\tgot, err := buildSharedKey("t1", "k1")',
	'\t\tif err != nil || got != "t1:k1" { t.Fatalf("got=%q err=%v", got, err) }',
	"\t})",
	'\tt.Run("empty-tenant", func(t *testing.T) {',
	'\t\tif _, err := buildSharedKey("", "k1"); err == nil { t.Fatal("want err") }',
	"\t})",
	'\tt.Run("empty-raw", func(t *testing.T) {',
	'\t\tif _, err := buildSharedKey("t1", ""); err == nil { t.Fatal("want err") }',
	"\t})",
	'\tt.Run("colon-in-raw", func(t *testing.T) {',
	'\t\tif _, err := buildSharedKey("t1", "a:b"); err == nil { t.Fatal("want err") }',
	"\t})",
	"}",
	"",
	"func TestGetItem(t *testing.T) {",
	'\tm := map[string]string{"t1:k1": "v1"}',
	'\tt.Run("happy-path", func(t *testing.T) {',
	'\t\tgot, err := GetItem(m, "t1", "k1")',
	'\t\tif err != nil || got != "v1" { t.Fatalf("got=%q err=%v", got, err) }',
	"\t})",
	'\tt.Run("empty-store-error", func(t *testing.T) {',
	'\t\tif _, err := GetItem(map[string]string{}, "t1", "k1"); err == nil { t.Fatal("want err") }',
	"\t})",
	"}",
	"",
].join("\n");

test("iter14-shared-key-helper-3-test-replay-blocks-while-lean-caller-wiring-passes", async () => {
	const cfg = { ...defaultReferenceConfig(), coverageGate: "strict" as const };
	const delta = makeDeltaWithFns([
		{ file: "store.go", name: "buildSharedKey", line: 10, cognitive: 4, exported: false },
		{ file: "store.go", name: "GetItem", line: 23, cognitive: 2, exported: true },
		{ file: "store.go", name: "DeleteItem", line: 35, cognitive: 2, exported: true },
	]);

	// Case A: 3-test replay must hard-block in strict mode naming buildSharedKey and TestBuildSharedKey.
	const repoA = initRepo({ "go.mod": "module example.com/fanin\n\ngo 1.22\n" });
	try {
		writeRepoFile(repoA, "store/store.go", SHARED_KEY_GO);
		writeRepoFile(repoA, "store/store_test.go", SHARED_KEY_TESTS_REPLAY);
		const resA = await collectCoverageGateFindings(
			makeRealPi(),
			{ repoRoot: repoA, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["store"],
			["store/store.go", "store/store_test.go"],
			[{ pkg: "store", diff: delta }],
			cfg,
		);
		const faninA = resA.findings.filter(f => f.severity === "universal" && f.message.includes("buildSharedKey"));
		assert.equal(faninA.length, 2, `expected 2 fanin blocks (TestGetItem + TestDeleteItem), got ${JSON.stringify(resA.findings)}`);
		for (const f of faninA) {
			assert.match(f.message, /buildSharedKey/);
			assert.match(f.message, /TestBuildSharedKey/);
		}
	} finally {
		rmSync(repoA, { recursive: true, force: true });
	}

	// Case B: lean caller wiring (happy-path + empty-store-error) must pass with 0 fanin findings.
	const repoB = initRepo({ "go.mod": "module example.com/fanin\n\ngo 1.22\n" });
	try {
		writeRepoFile(repoB, "store/store.go", SHARED_KEY_GO);
		writeRepoFile(repoB, "store/store_test.go", SHARED_KEY_TESTS_LEAN);
		const resB = await collectCoverageGateFindings(
			makeRealPi(),
			{ repoRoot: repoB, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["store"],
			["store/store.go", "store/store_test.go"],
			[{ pkg: "store", diff: delta }],
			cfg,
		);
		const faninB = resB.findings.filter(f => f.message.includes("buildSharedKey") && f.message.includes("replays"));
		assert.equal(faninB.length, 0, `unexpected fanin findings: ${JSON.stringify(faninB)}`);
	} finally {
		rmSync(repoB, { recursive: true, force: true });
	}

	// Case C: pre-existing subtests in HEAD must NEVER be counted as replayLeaves when 1 new subtest is added.
	const repoC = initRepo({
		"go.mod": "module example.com/fanin\n\ngo 1.22\n",
		"store/store.go": SHARED_KEY_GO,
		"store/store_test.go": SHARED_KEY_TESTS_REPLAY,
	});
	try {
		const updatedStore = SHARED_KEY_GO.replace('"colon in raw"', '"colon not allowed"');
		const updatedTest = SHARED_KEY_TESTS_REPLAY.replace(
			'\t\tif _, err := GetItem(m, "t1", "a:b"); err == nil { t.Fatal("want err") }\n\t})\n}',
			'\t\tif _, err := GetItem(m, "t1", "a:b"); err == nil { t.Fatal("want err") }\n\t})\n\tt.Run("not-found-new", func(t *testing.T) {\n\t\tif _, err := GetItem(map[string]string{}, "t1", "k1"); err == nil { t.Fatal("want err") }\n\t})\n}',
		);
		writeRepoFile(repoC, "store/store.go", updatedStore);
		writeRepoFile(repoC, "store/store_test.go", updatedTest);
		const resC = await collectCoverageGateFindings(
			makeRealPi(),
			{ repoRoot: repoC, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["store"],
			["store/store.go", "store/store_test.go"],
			[{ pkg: "store", diff: delta }],
			cfg,
		);
		const faninC = resC.findings.filter(f => f.message.includes("replays") && f.message.includes("buildSharedKey"));
		assert.equal(faninC.length, 0, `pre-existing HEAD subtests must not trigger fanin: ${JSON.stringify(faninC)}`);
	} finally {
		rmSync(repoC, { recursive: true, force: true });
	}
});

test("iter14-failing-go-test-blocks-universal-even-when-covered", async () => {
	const repo = initRepo({ "go.mod": "module example.com/faildemo\n\ngo 1.22\n" });
	try {
		writeRepoFile(
			repo,
			"pkg/calc.go",
			"package pkg\nfunc Work(x int) int {\n\tif x > 0 { return 1 }\n\treturn 0\n}\n",
		);
		writeRepoFile(
			repo,
			"pkg/calc_test.go",
			'package pkg\nimport "testing"\nfunc TestWork(t *testing.T) {\n\tif Work(1) != 999 { t.Fatal("intentional failure") }\n}\n',
		);
		const cfg = { ...defaultReferenceConfig(), coverageGate: "strict" as const };
		const res = await collectCoverageGateFindings(
			makeRealPi(),
			{ repoRoot: repo, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["pkg"],
			["pkg/calc.go", "pkg/calc_test.go"],
			[{ pkg: "pkg", diff: makeDelta("calc.go", 2, 2) }],
			cfg,
		);
		assert.equal(res.findings.length, 1);
		assert.equal(res.findings[0]?.severity, "universal");
		assert.equal(res.findings[0]?.category, "test-failure");
		assert.match(res.findings[0]?.message ?? "", /go test failed in touched package\(s\):.*--- FAIL: TestWork/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter14-two-tier-diff-coverage-blocks-below-70-and-advises-70-to-85", async () => {
	const calcGo = [
		"package tier",
		"",
		"func Score(x int) int {",
		"\tif x == 1 {",
		"\t\treturn 10",
		"\t}",
		"\tif x == 2 {",
		"\t\treturn 20",
		"\t}",
		"\tif x == 3 {",
		"\t\treturn 30",
		"\t}",
		"\tif x == 4 {",
		"\t\treturn 40",
		"\t}",
		"\tif x == 5 {",
		"\t\treturn 50",
		"\t}",
		"\treturn 0",
		"}",
		"",
	].join("\n");
	const cfg = { ...defaultReferenceConfig(), coverageGate: "strict" as const };
	const delta = makeDeltaWithFns([{ file: "tier.go", name: "Score", line: 3, cognitive: 5, exported: true }]);

	// Subcase 1: <70% covered -> universal hard block in strict mode (< 70.0%).
	const repoLow = initRepo({ "go.mod": "module example.com/tier\n\ngo 1.22\n" });
	try {
		writeRepoFile(repoLow, "tier/tier.go", calcGo);
		writeRepoFile(
			repoLow,
			"tier/tier_test.go",
			'package tier\nimport "testing"\nfunc TestScore(t *testing.T) {\n\tif Score(1) != 10 { t.Fatal("bad") }\n}\n',
		);
		const resLow = await collectCoverageGateFindings(
			makeRealPi(),
			{ repoRoot: repoLow, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["tier"],
			["tier/tier.go", "tier/tier_test.go"],
			[{ pkg: "tier", diff: delta }],
			cfg,
		);
		const block = resLow.findings.find(f => f.severity === "universal" && f.category === "rule");
		assert.ok(block, `expected universal block <70%, got ${JSON.stringify(resLow.findings)}`);
		assert.match(block.message, /covered=\d+\.\d+% < 70\.0%/);
		assert.match(block.message, /\(Score\)/);
		assert.equal(resLow.advisoryRules.filter(r => r.rule === "uncovered-diff-blocks").length, 0);
	} finally {
		rmSync(repoLow, { recursive: true, force: true });
	}

	// Subcase 2: 70%-85% covered (81.8% = 9/11 blocks) -> 1-shot [83%] advisory in strict mode with 1-decimal %.
	const repoMid = initRepo({ "go.mod": "module example.com/tier\n\ngo 1.22\n" });
	try {
		writeRepoFile(repoMid, "tier/tier.go", calcGo);
		writeRepoFile(
			repoMid,
			"tier/tier_test.go",
			[
				"package tier",
				'import "testing"',
				"func TestScore(t *testing.T) {",
				'\tif Score(1) != 10 { t.Fatal("1") }',
				'\tif Score(2) != 20 { t.Fatal("2") }',
				'\tif Score(3) != 30 { t.Fatal("3") }',
				'\tif Score(0) != 0 { t.Fatal("0") }',
				"}",
				"",
			].join("\n"),
		);
		const resMid = await collectCoverageGateFindings(
			makeRealPi(),
			{ repoRoot: repoMid, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["tier"],
			["tier/tier.go", "tier/tier_test.go"],
			[{ pkg: "tier", diff: delta }],
			cfg,
		);
		assert.equal(resMid.findings.filter(f => f.severity === "universal").length, 0);
		const adv = resMid.findings.find(f => f.severity === "advisory" && f.category === "rule-advisory");
		assert.ok(adv, `expected advisory finding in 70-85% band, got ${JSON.stringify(resMid.findings)}`);
		assert.match(adv.message, /\[83%\] uncovered-diff-blocks:.*covered=\d+\.\d+% < 85\.0%/);
		assert.equal(resMid.advisoryRules.filter(r => r.rule === "uncovered-diff-blocks").length, 1);
	} finally {
		rmSync(repoMid, { recursive: true, force: true });
	}
});

test("iter14-timeout-emits-coverage-skipped-and-low-yield-test-bloat-advises-above-10-tloc-per-block", async () => {
	// Timeout skip advisory
	const repoTimeout = initRepo({
		"go.mod": "module example.com/tout\n\ngo 1.22\n",
		"pkg/a.go": "package pkg\nfunc Work(x int) int {\n\tif x > 0 { return 1 }\n\treturn 0\n}\n",
	});
	try {
		const { pi } = makeExecPi((cmd) => {
			if (cmd === "go") return { code: -1, stdout: "", stderr: "command timed out (SIGTERM)" };
			return { code: 0, stdout: "", stderr: "" };
		});
		const cfg = { ...defaultReferenceConfig(), coverageGate: "strict" as const };
		const res = await collectCoverageGateFindings(
			pi,
			{ repoRoot: repoTimeout, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["pkg"],
			["pkg/a.go"],
			[{ pkg: "pkg", diff: makeDelta("a.go", 2, 2) }],
			cfg,
		);
		assert.equal(res.findings.length, 1);
		assert.equal(res.findings[0]?.severity, "advisory");
		assert.equal(res.findings[0]?.category, "coverage-skipped");
		assert.match(res.findings[0]?.message ?? "", /coverage check skipped \(go test timed out\)/);
	} finally {
		rmSync(repoTimeout, { recursive: true, force: true });
	}

	// Low-yield test bloat: >= 80 added test lines for 3 covered diff blocks (> 10.0 TLOC/Blk).
	const repoBloat = initRepo({ "go.mod": "module example.com/bloat\n\ngo 1.22\n" });
	try {
		writeRepoFile(
			repoBloat,
			"pkg/a.go",
			"package pkg\nfunc Work(x int) int {\n\tif x > 0 { return 1 }\n\treturn 0\n}\n",
		);
		const filler = Array.from({ length: 85 }, (_, i) => `\tif Work(${i + 1}) != 1 { t.Fatal("bad") }`).join("\n");
		writeRepoFile(
			repoBloat,
			"pkg/a_test.go",
			`package pkg\nimport "testing"\nfunc TestWork(t *testing.T) {\n\tif Work(0) != 0 { t.Fatal("zero") }\n${filler}\n}\n`,
		);
		const cfg = { ...defaultReferenceConfig(), coverageGate: "advisory" as const };
		const res = await collectCoverageGateFindings(
			makeRealPi(),
			{ repoRoot: repoBloat, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["pkg"],
			["pkg/a.go", "pkg/a_test.go"],
			[{ pkg: "pkg", diff: makeDelta("a.go", 2, 2) }],
			cfg,
		);
		const bloat = res.advisoryRules.find(r => r.rule === "low-yield-test-bloat");
		assert.ok(bloat, `expected low-yield-test-bloat advisory, got ${JSON.stringify(res.advisoryRules)}`);
		assert.match(bloat.message, /TLOC\/Blk > 10\.0/);
		assert.ok(res.findings.some(f => f.message.includes("[84%] low-yield-test-bloat:")));
	} finally {
		rmSync(repoBloat, { recursive: true, force: true });
	}
});

test("iter14-redundant-helper-test-flags-zero-unique-block-internal-test-and-allows-unique-branch-test", async () => {
	const repo = initRepo({ "go.mod": "module example.com/helpertest\n\ngo 1.22\n" });
	try {
		const scopeGo = [
			"package scope",
			"",
			"func newScope(x int) int {",
			"\tif x == 0 {",
			"\t\treturn 1",
			"\t}",
			"\treturn x * 2",
			"}",
			"",
			"func formatEdge(x int) string {",
			"\tif x == -999 {",
			'\t\treturn "sentinel"',
			"\t}",
			"\tif x > 0 {",
			'\t\treturn "pos"',
			"\t}",
			'\treturn "zero"',
			"}",
			"",
			"func ExportedRun(x int) string {",
			"\tif x < 0 {",
			"\t\tx = 0",
			"\t}",
			"\tv := newScope(x)",
			"\treturn formatEdge(v)",
			"}",
			"",
		].join("\n");
		const scopeTestGo = [
			"package scope",
			"",
			'import "testing"',
			"",
			"func TestExportedRun(t *testing.T) {",
			'\tif got := ExportedRun(0); got != "pos" {',
			'\t\tt.Fatalf("got %q", got)',
			"\t}",
			'\tif got := ExportedRun(5); got != "pos" {',
			'\t\tt.Fatalf("got %q", got)',
			"\t}",
			"}",
			"",
			"func TestNewScope(t *testing.T) {",
			"\tif got := newScope(0); got != 1 {",
			'\t\tt.Fatalf("got %d", got)',
			"\t}",
			"\tif got := newScope(5); got != 10 {",
			'\t\tt.Fatalf("got %d", got)',
			"\t}",
			"}",
			"",
			"func TestFormatEdgeNegative(t *testing.T) {",
			'\tif got := formatEdge(-999); got != "sentinel" {',
			'\t\tt.Fatalf("got %q", got)',
			"\t}",
			"}",
			"",
		].join("\n");
		writeRepoFile(repo, "scope/scope.go", scopeGo);
		writeRepoFile(repo, "scope/scope_test.go", scopeTestGo);
		const delta = makeDeltaWithFns([
			{ file: "scope.go", name: "newScope", line: 3, cognitive: 1, exported: false },
			{ file: "scope.go", name: "formatEdge", line: 10, cognitive: 2, exported: false },
			{ file: "scope.go", name: "ExportedRun", line: 20, cognitive: 1, exported: true },
		]);
		const cfg = { ...defaultReferenceConfig(), coverageGate: "strict" as const };
		const res = await collectCoverageGateFindings(
			makeRealPi(),
			{ repoRoot: repo, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["scope"],
			["scope/scope.go", "scope/scope_test.go"],
			[{ pkg: "scope", diff: delta }],
			cfg,
		);
		const helperRules = res.advisoryRules.filter(r => r.rule === "redundant-helper-test");
		assert.equal(helperRules.length, 1, `expected 1 redundant-helper-test advisory, got ${JSON.stringify(helperRules)}`);
		assert.match(helperRules[0]?.message ?? "", /TestNewScope/);
		assert.doesNotMatch(helperRules[0]?.message ?? "", /TestFormatEdgeNegative/);
		const helperFindings = res.findings.filter(f => f.message.includes("[87%] redundant-helper-test:"));
		assert.equal(helperFindings.length, 1, `expected 1 [87%] redundant-helper-test finding, got ${JSON.stringify(res.findings)}`);
		assert.equal(helperFindings[0]?.severity, "advisory");
		assert.match(helperFindings[0]?.message ?? "", /TestNewScope/);
		assert.doesNotMatch(helperFindings[0]?.message ?? "", /TestFormatEdgeNegative/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("iter15-under-tested-refactor-strict-block-advisory-and-pass", async () => {
	const cases = [
		{
			name: "zero-added-test-lines-strict-hard-blocks",
			extraTestLines: 0,
			wantSeverity: "universal" as const,
			wantRuleCount: 0,
		},
		{
			name: "ten-added-test-lines-emits-advisory",
			extraTestLines: 10,
			wantSeverity: "advisory" as const,
			wantRuleCount: 1,
		},
		{
			name: "thirty-added-test-lines-passes",
			extraTestLines: 30,
			wantSeverity: null,
			wantRuleCount: 0,
		},
	];

	for (const tc of cases) {
		const repo = initRepo({
			"go.mod": "module example.com/utrcov\n\ngo 1.22\n",
			"pkg/a.go": "package pkg\nfunc Work(x int) int {\n\tif x > 0 { return 1 }\n\treturn 0\n}\n",
			"pkg/a_test.go": 'package pkg\nimport "testing"\nfunc TestWork(t *testing.T) {\n\tif Work(1) != 1 || Work(0) != 0 { t.Fatal("bad") }\n}\n',
		});
		try {
			writeRepoFile(repo, "pkg/a.go", "package pkg\nfunc Work(x int) int {\n\tif x >= 1 { return 1 }\n\treturn 0\n}\n");
			const files = ["pkg/a.go"];
			if (tc.extraTestLines > 0) {
				const added = Array.from({ length: tc.extraTestLines }, (_, i) => `\tif Work(${i + 1}) != 1 { t.Fatal("bad") }`).join("\n");
				writeRepoFile(
					repo,
					"pkg/a_test.go",
					`package pkg\nimport "testing"\nfunc TestWork(t *testing.T) {\n\tif Work(1) != 1 || Work(0) != 0 { t.Fatal("bad") }\n${added}\n}\n`,
				);
				files.push("pkg/a_test.go");
			}
			const delta = {
				...makeDelta("a.go", 2, 2),
				delta: {
					production_lines: -10,
					total_cognitive: -30,
					total_cyclomatic: -5,
					pass_through_count: 0,
					single_use_count: 0,
					spaced_subtest_count: 0,
					suppression_count: 0,
					test_skip_count: 0,
					dead_private_count: 0,
					hotspot_count: -1,
				},
			} as unknown as QualityDelta;
			const cfg = { ...defaultReferenceConfig(), coverageGate: "strict" as const };
			const res = await collectCoverageGateFindings(
				makeRealPi(),
				{ repoRoot: repo, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
				["pkg"],
				files,
				[{ pkg: "pkg", diff: delta }],
				cfg,
			);
			const utrFindings = res.findings.filter(f => f.message.includes("refactored -30 cognitive complexity"));
			const utrRules = res.advisoryRules.filter(r => r.rule === "under-tested-refactor");
			if (tc.wantSeverity === null) {
				assert.equal(utrFindings.length, 0, `${tc.name}: expected no under-tested-refactor finding`);
			} else {
				assert.equal(utrFindings.length, 1, `${tc.name}: expected 1 finding, got ${JSON.stringify(res.findings)}`);
				assert.equal(utrFindings[0].severity, tc.wantSeverity, tc.name);
				if (tc.wantSeverity === "advisory") {
					assert.match(utrFindings[0].message, /\[88%\] under-tested-refactor:/, tc.name);
				}
			}
			assert.equal(utrRules.length, tc.wantRuleCount, tc.name);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	}
});

test("iter17-zero-diff-coverage-blocks-irrelevant-test-allows-20-subtest-table-and-catches-dirty-index-refactor", async () => {
	const prodBefore = `package pkg
func Dispatch(x int) int {
	if x < 0 { return -1 }
	return x
}
func Unrelated() int { return 42 }
`;
	const prodAfter = `package pkg
func Dispatch(x int) int {
	if x < -10 { return -2 }
	if x < 0 { return -1 }
	if x == 0 { return 0 }
	if x == 1 { return 10 }
	if x == 2 { return 20 }
	if x == 3 { return 30 }
	if x == 4 { return 40 }
	if x == 5 { return 50 }
	return x * 2
}
func Unrelated() int { return 42 }
`;
	const baseTest = `package pkg
import "testing"
func TestDispatchExisting(t *testing.T) {
	for _, x := range []int{-20, -5, 0, 1, 2, 3, 4, 5, 6} {
		_ = Dispatch(x)
	}
}
`;

	// Case 1: New test only calls Unrelated() (0/N diff blocks covered) -> universal zero-diff-coverage-test block.
	const repoZero = initRepo({
		"go.mod": "module example.com/zerodiff\n\ngo 1.22\n",
		"pkg/a.go": prodBefore,
		"pkg/a_test.go": baseTest,
	});
	try {
		writeRepoFile(repoZero, "pkg/a.go", prodAfter);
		writeRepoFile(
			repoZero,
			"pkg/unrelated_test.go",
			`package pkg\nimport "testing"\nfunc TestUnrelatedOnly(t *testing.T) {\n\tif Unrelated() != 42 { t.Fatal("bad") }\n}\n`,
		);
		const cfg = { ...defaultReferenceConfig(), coverageGate: "strict" as const };
		const resZero = await collectCoverageGateFindings(
			makeRealPi(),
			{ repoRoot: repoZero, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["pkg"],
			["pkg/a.go", "pkg/unrelated_test.go"],
			[{ pkg: "pkg", diff: makeDelta("a.go", 2, 9) }],
			cfg,
		);
		const zeroHit = resZero.findings.find(f => f.message.includes("executed 0/"));
		assert.ok(zeroHit, `expected zero-diff-coverage-test finding, got ${JSON.stringify(resZero.findings)}`);
		assert.equal(zeroHit!.severity, "universal");

		// Case 2: Table test with 20 subtests (>16 leaf cap!) covering Dispatch -> 0 zero-diff-coverage-test findings.
		const rows20 = Array.from({ length: 20 }, (_, i) => `\t\t{name: "case-${i}", in: ${i - 5}},`).join("\n");
		writeRepoFile(
			repoZero,
			"pkg/unrelated_test.go",
			`package pkg\nimport "testing"\nfunc TestDispatch20Rows(t *testing.T) {\n\ttests := []struct{ name string; in int }{\n${rows20}\n\t}\n\tfor _, tt := range tests {\n\t\tt.Run(tt.name, func(t *testing.T) { _ = Dispatch(tt.in) })\n\t}\n}\n`,
		);
		const res20 = await collectCoverageGateFindings(
			makeRealPi(),
			{ repoRoot: repoZero, baseRev: "HEAD", source: "worktree", startedAtMs: Date.now() },
			["pkg"],
			["pkg/a.go", "pkg/unrelated_test.go"],
			[{ pkg: "pkg", diff: makeDelta("a.go", 2, 9) }],
			cfg,
		);
		assert.equal(res20.findings.some(f => f.message.includes("executed 0/")), false);

		// Case 3: Staged index commit of -30 cog refactor with unstaged dirty test file in worktree still blocks!
		await runCommand("git", ["checkout", "--", "."], repoZero);
		await runCommand("git", ["clean", "-fd"], repoZero);
		writeRepoFile(repoZero, "pkg/a.go", prodAfter);
		await runCommand("git", ["add", "pkg/a.go"], repoZero);
		// Leave pkg/a_test.go dirty & unstaged in worktree so prepareWorkDir returns null!
		writeFileSync(`${repoZero}/pkg/a_test.go`, `${baseTest}\n// unstaged comment\n`, "utf8");
		const bigRefactorDelta = {
			...makeDelta("a.go", 2, 2),
			delta: {
				production_lines: -15,
				total_cognitive: -30,
				total_cyclomatic: -4,
				pass_through_count: 0,
				single_use_count: 0,
				spaced_subtest_count: 0,
				suppression_count: 0,
				test_skip_count: 0,
				dead_private_count: 0,
				hotspot_count: -1,
			},
		} as unknown as QualityDelta;
		const resDirtyIdx = await collectCoverageGateFindings(
			makeRealPi(),
			{ repoRoot: repoZero, baseRev: "HEAD", source: "index", startedAtMs: Date.now() },
			["pkg"],
			["pkg/a.go"],
			[{ pkg: "pkg", diff: bigRefactorDelta }],
			cfg,
		);
		assert.equal(
			resDirtyIdx.findings.some(f => f.severity === "universal" && f.message.includes("refactored -30 cognitive complexity")),
			true,
			`expected dirty-index staged refactor to still block, got ${JSON.stringify(resDirtyIdx.findings)}`,
		);
	} finally {
		rmSync(repoZero, { recursive: true, force: true });
	}
});
