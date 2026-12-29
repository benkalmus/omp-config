/**
 * Cross-language conformance test for the quality harness.
 * Runs the real analyzer CLIs against the checked-in fixture corpus
 * under test/testdata/quality; nothing is mocked.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "./quality-test-support.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = (...parts: string[]) => join(repoRoot, "test", "testdata", "quality", ...parts);

interface FunctionMetric {
	name: string;
	cyclomatic: number;
	exported?: boolean;
	passThrough?: boolean;
	pass_through?: boolean;
}

interface NamedHit {
	name?: string;
	text?: string;
	source?: string;
}

interface SummaryCounts {
	passThroughCount: number;
	singleUseCount: number;
	spacedSubtestCount: number;
	suppressionCount: number;
	testSkipCount: number;
	deadPrivateCount: number;
}

interface QualityReport {
	functions: FunctionMetric[];
	summary?: SummaryCounts;
	// Go reports counts at the top level in snake_case.
	pass_through_count?: number;
	single_use_struct_count?: number;
	single_use_structs?: NamedHit[];
	dead_unexported?: NamedHit[];
	spaced_subtests?: NamedHit[];
	nolint_count?: number;
	nolints?: NamedHit[];
	test_skip_count?: number;
	// Python and TS report counts inside summary and hits at the top level.
	singleUse?: NamedHit[];
	deadPrivate?: NamedHit[];
	spacedSubtests?: NamedHit[];
	suppressions?: NamedHit[];
}

function runJson(cmd: string, args: string[]): QualityReport {
	const res = runCommand(repoRoot, cmd, args);
	assert.equal(res.code, 0, `${cmd} exited ${res.code}: ${res.stderr || res.stdout}`);
	try {
		return JSON.parse(res.stdout) as QualityReport;
	} catch (err) {
		assert.fail(`${cmd} did not emit valid JSON: ${(err as Error).message}`);
	}
}

const go = runJson("astcheck", ["-dir", fixtures("go"), "-shallow"]);
const py = runJson("python3", ["tools/pycheck/pycheck.py", "-dir", fixtures("python")]);
const ts = runJson("node", ["tools/tscheck/tscheck.js", "-dir", fixtures("ts")]);

const fn = (report: QualityReport, name: string): FunctionMetric => {
	const hit = report.functions.find((f) => f.name === name);
	assert.ok(hit, `function ${name} not found`);
	return hit;
};
const deadNames = (report: QualityReport): Array<string | undefined> =>
	(report.dead_unexported ?? report.deadPrivate ?? []).map((d) => d.name);
const bagNames = (report: QualityReport): Array<string | undefined> =>
	(report.single_use_structs ?? report.singleUse ?? []).map((s) => s.name);

test("all analyzers return valid JSON with functions", () => {
	for (const report of [go, py, ts]) {
		assert.ok(Array.isArray(report.functions));
		assert.ok(report.functions.length > 0);
	}
});

test("expanded conformance fixtures parse every shared category", () => {
	// Setup

	// Action
	const pyNames = py.functions.map((fn) => fn.name);
	const tsNames = ts.functions.map((fn) => fn.name);

	// Assert
	for (const name of [
		"TernaryGate",
		"TryBranchScore",
		"NestedClosureScore",
		"UseBoundaryBag",
		"UseProtocolBag",
		"UseNestedClass",
		"UseDecoratedBoundaries",
	]) {
		assert.ok(pyNames.includes(name), `missing Python fixture ${name}`);
	}
	for (const name of [
		"TernaryGate",
		"TryBranchScore",
		"NestedClosureScore",
		"UseFrameworkBag",
		"UseMergedDeclaration",
		"LoadReexports",
		"DeclarationEntry",
	]) {
		assert.ok(tsNames.includes(name), `missing TypeScript fixture ${name}`);
	}
});

test("all analyzers find a high-complexity function and a complexity-1 trivial function", () => {
	assert.ok(fn(go, "Classify").cyclomatic > 8, "go Classify");
	assert.ok(fn(py, "Classify").cyclomatic > 8, "py Classify");
	assert.ok(fn(ts, "Classify").cyclomatic > 8, "ts Classify");
	assert.equal(fn(go, "TrivialAdd").cyclomatic, 1);
	assert.equal(fn(py, "TrivialAdd").cyclomatic, 1);
	assert.equal(fn(ts, "TrivialAdd").cyclomatic, 1);
});

test("every fixture exposes at least one exported function", () => {
	assert.ok(go.functions.some((f) => f.exported));
	assert.ok(py.functions.some((f) => f.exported));
	assert.ok(ts.functions.some((f) => f.name === "TrivialAdd"));
});

test("one-call wrapper is a pass-through; two-call wrapper is not (Go and Python)", () => {
	assert.equal(fn(go, "wrapScore").pass_through, true);
	assert.equal(fn(go, "doubleWrapScore").pass_through, false);
	assert.ok((go.pass_through_count ?? 0) >= 1);
	assert.equal(fn(py, "_wrap_score").passThrough, true);
	assert.equal(fn(py, "_double_wrap_score").passThrough, false);
	assert.equal(fn(ts, "wrapScore").passThrough, true);
	assert.equal(fn(ts, "doubleWrapScore").passThrough, false);
	assert.equal(ts.summary?.passThroughCount, 1);
});

test("dead private helper is reported; callback-referenced helper is not", () => {
	assert.deepEqual(deadNames(go), ["deadUnreferenced"]);
	assert.deepEqual(deadNames(py), ["_dead_unreferenced"]);
	assert.deepEqual(deadNames(ts), ["deadUnreferenced"]);
	for (const report of [go, py, ts]) {
		const dead = deadNames(report);
		assert.ok(!dead.includes("callbackReferenced"));
		assert.ok(!dead.includes("_callback_referenced"));
	}
});

test("single-use field-only parameter bag is reported", () => {
	assert.deepEqual(bagNames(go), ["scoreBag"]);
	assert.deepEqual(bagNames(py), ["_Bag"]);
	assert.deepEqual(bagNames(ts), ["_Bag"]);
});

test("record with a method is not flagged as a parameter bag", () => {
	for (const report of [go, py, ts]) {
		assert.ok(!bagNames(report).includes("ScoreLedger"));
	}
});

test("suppression directives are reported with source tags", () => {
	assert.ok((go.nolint_count ?? 0) >= 1);
	assert.ok((go.nolints ?? []).some((n) => (n.text ?? "").includes("nolint")));
	assert.ok((py.summary?.suppressionCount ?? 0) >= 1);
	assert.ok((py.suppressions ?? []).some((s) => String(s.source).startsWith("pycheck:")));
	assert.ok((ts.summary?.suppressionCount ?? 0) >= 1);
	assert.ok((ts.suppressions ?? []).some((s) => String(s.source).startsWith("tscheck:")));
});

test("test skips are reported", () => {
	assert.ok((go.test_skip_count ?? 0) >= 1);
	assert.ok((py.summary?.testSkipCount ?? 0) >= 1);
	assert.ok((ts.summary?.testSkipCount ?? 0) >= 1);
});

test("Python and TypeScript reports include analyzer metadata", () => {
	// Setup

	// Action
	const pySummary = py.summary as unknown as Record<string, unknown>;
	const tsSummary = ts.summary as unknown as Record<string, unknown>;

	// Assert
	assert.equal(typeof pySummary.filesLoaded, "number");
	assert.equal(typeof pySummary.elapsedMs, "number");
	assert.equal(typeof tsSummary.filesLoaded, "number");
	assert.equal(typeof tsSummary.elapsedMs, "number");
});

test("Go spaced t.Run literal names are detected", () => {
	const names = (go.spaced_subtests ?? []).map((s) => s.name ?? "");
	assert.ok(names.some((n) => n.includes(" ")));
});

test("Python spaced parametrize ids are detected", () => {
	const names = (py.spacedSubtests ?? []).map((s) => s.name ?? "");
	assert.ok(names.some((n) => n.includes(" ")));
});
