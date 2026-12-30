import assert from "node:assert/strict";
import test from "node:test";
import {
	diffReports,
	evaluateCombinedRefactorDelta,
	evaluateGateDelta,
	guardViolations,
	makeQualityReport,
	parseGateMode,
	shouldBlock,
	type DirectiveItem,
	type FunctionMetric,
	type QualityReport,
	type QualityReportInput,
} from "../omp/.omp/agent/hooks/lib/quality.ts";

function input(overrides: Partial<QualityReportInput> = {}): QualityReportInput {
	return {
		productionLines: 0,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [],
		...overrides,
	};
}

function report(overrides: Partial<QualityReportInput> = {}): QualityReport {
	return makeQualityReport(input(overrides));
}

function emptyDelta() {
	return diffReports(report(), report());
}

function fn(overrides: Partial<FunctionMetric> & { name: string }): FunctionMetric {
	return {
		file: "a.go",
		line: 1,
		cyclomatic: 1,
		cognitive: 1,
		paramCount: 0,
		exported: false,
		passThrough: false,
		...overrides,
	};
}

test("parses gate modes and blocks by severity", () => {
	assert.equal(parseGateMode("REFACTOR"), "refactor");
	assert.equal(parseGateMode("invalid"), null);

	const growthOnly = emptyDelta();
	growthOnly.delta.production_lines = 25;
	growthOnly.delta.total_cognitive = 6;
	const growthFindings = evaluateCombinedRefactorDelta([{ pkg: "internal/types", diff: growthOnly }]);
	assert.equal(growthFindings.length, 1);
	assert.equal(shouldBlock("advisory", growthFindings), false);
	assert.equal(shouldBlock("strict", growthFindings), false);
	assert.equal(shouldBlock("refactor", growthFindings), true);
	assert.equal(shouldBlock("off", growthFindings), false);

	const sharedPkg = emptyDelta();
	sharedPkg.delta.production_lines = 30;
	sharedPkg.delta.total_cognitive = 6;
	const callerPkg = emptyDelta();
	callerPkg.delta.production_lines = -35;
	callerPkg.delta.total_cognitive = -12;
	const combinedFindings = evaluateCombinedRefactorDelta([
		{ pkg: "pkg/shared", diff: sharedPkg },
		{ pkg: "pkg/caller", diff: callerPkg },
	]);
	assert.equal(combinedFindings.length, 0);
	assert.equal(shouldBlock("refactor", combinedFindings), false);

	const shortcut = emptyDelta();
	shortcut.functions.added = [{ file: "a.go", name: "hotFn", line: 1, cyclomatic: 15, cognitive: 16, paramCount: 0, exported: false, passThrough: false }];
	shortcut.added_suppressions = [{ file: "a.go", line: 10, text: "//nolint:gocyclo" }];
	shortcut.added_dead_private = [{ file: "a.go", line: 20, name: "unusedFn" }];
	const shortcutFindings = evaluateGateDelta("internal/types", shortcut);
	assert.equal(shortcutFindings.length, 3);
	assert.equal(shouldBlock("advisory", shortcutFindings), false);
	assert.equal(shouldBlock("strict", shortcutFindings), true);
	assert.equal(shouldBlock("refactor", shortcutFindings), true);
});

test("evaluateCombinedRefactorDelta ignores production_lines and allows total_cognitive <= +5", () => {
	const base = makeQualityReport({
		metadata: { adapter: "go", unit: "pkg/a", shallow: true },
		productionLines: 100,
		functions: [{ file: "a.go", name: "F", line: 1, cyclomatic: 4, cognitive: 6, paramCount: 1, passThrough: false, exported: true }],
		singleUse: [], spacedSubtests: [], suppressions: [], testSkips: [], deadPrivate: [], ruleFindings: [],
	});
	const withinLeash = makeQualityReport({
		metadata: { adapter: "go", unit: "pkg/a", shallow: true },
		productionLines: 180,
		functions: [{ file: "a.go", name: "F", line: 1, cyclomatic: 6, cognitive: 11, paramCount: 1, passThrough: false, exported: true }],
		singleUse: [], spacedSubtests: [], suppressions: [], testSkips: [], deadPrivate: [], ruleFindings: [],
	});
	assert.deepEqual(evaluateCombinedRefactorDelta([{ pkg: "pkg/a", diff: diffReports(base, withinLeash) }]), []);

	const overLeash = makeQualityReport({
		metadata: { adapter: "go", unit: "pkg/a", shallow: true },
		productionLines: 100,
		functions: [{ file: "a.go", name: "F", line: 1, cyclomatic: 6, cognitive: 12, paramCount: 1, passThrough: false, exported: true }],
		singleUse: [], spacedSubtests: [], suppressions: [], testSkips: [], deadPrivate: [], ruleFindings: [],
	});
	const findings = evaluateCombinedRefactorDelta([{ pkg: "pkg/a", diff: diffReports(base, overLeash) }]);
	assert.equal(findings.length, 1);
	assert.equal(findings[0].severity, "refactor");
	assert.match(findings[0].message, /total_cognitive grew \(\+6, max \+5\)/);
	assert.equal(shouldBlock("strict", findings), false);
	assert.equal(shouldBlock("refactor", findings), true);
});

test("diffs summaries, added directives, and function changes", () => {
	const before = report({
		productionLines: 10,
		functions: [fn({ name: "existing", cyclomatic: 2, cognitive: 2 })],
		singleUse: [{ file: "a.go", line: 1, name: "OldBag", refs: 1 }],
		spacedSubtests: [{ file: "a_test.go", line: 2, name: "old subtest" }],
		suppressions: [{ file: "a.go", line: 3, text: "//nolint:a" }],
		testSkips: [{ file: "a_test.go", line: 4, text: "t.Skip()" }],
		deadPrivate: [{ file: "a.go", line: 5, name: "oldDead" }],
	});
	const duplicate: DirectiveItem = { file: "a.go", line: 3, text: "//nolint:a" };
	const after = report({
		productionLines: 14,
		functions: [
			fn({ name: "existing", cyclomatic: 4, cognitive: 5 }),
			fn({ name: "fresh", line: 9, cyclomatic: 1, cognitive: 1 }),
		],
		singleUse: [
			{ file: "a.go", line: 1, name: "OldBag", refs: 1 },
			{ file: "a.go", line: 8, name: "NewBag", refs: 2 },
		],
		spacedSubtests: [
			{ file: "a_test.go", line: 2, name: "old subtest" },
			{ file: "a_test.go", line: 7, name: "spaced name" },
		],
		suppressions: [duplicate, duplicate],
		testSkips: [
			{ file: "a_test.go", line: 4, text: "t.Skip()" },
			{ file: "a_test.go", line: 6, text: "t.Skip()" },
		],
		deadPrivate: [
			{ file: "a.go", line: 5, name: "oldDead" },
			{ file: "a.go", line: 6, name: "newDead" },
		],
	});

	const delta = diffReports(before, after);
	assert.equal(delta.delta.production_lines, 4);
	assert.equal(delta.delta.total_cognitive, 4);
	assert.equal(delta.delta.single_use_count, 1);
	assert.equal(delta.delta.spaced_subtest_count, 1);
	assert.equal(delta.delta.suppression_count, 1);
	assert.equal(delta.delta.test_skip_count, 1);
	assert.equal(delta.delta.dead_private_count, 1);
	assert.deepEqual(delta.added_suppressions, [duplicate]);
	assert.deepEqual(delta.added_test_skips, [{ file: "a_test.go", line: 6, text: "t.Skip()" }]);
	assert.deepEqual(delta.added_dead_private, [{ file: "a.go", line: 6, name: "newDead" }]);
	assert.deepEqual(delta.added_single_use, [{ file: "a.go", line: 8, name: "NewBag", refs: 2 }]);
	assert.deepEqual(delta.added_spaced_subtests, [{ file: "a_test.go", line: 7, name: "spaced name" }]);
	assert.equal(delta.functions.added.length, 1);
	assert.equal(delta.functions.removed.length, 0);
	assert.equal(delta.functions.changed.length, 1);
	assert.equal(delta.functions.changed[0].after.cyclomatic, 4);
});

test("diffs rule findings and reports them in gate and guard output", () => {
	const before = report({
		ruleFindings: [
			{ rule: "ruff:E722", file: "a.py", line: 2, message: "Do not use bare `except`" },
		],
	});
	const after = report({
		ruleFindings: [
			{ rule: "ruff:E722", file: "a.py", line: 2, message: "Do not use bare `except`" },
			{ rule: "ruff:B006", file: "a.py", line: 5, message: "Do not use mutable defaults" },
			{ rule: "pyright:reportReturnType", file: "a.py", line: 7, message: "Bad return type" },
		],
	});
	const delta = diffReports(before, after);
	assert.deepEqual(delta.added_rule_findings, [
		{ rule: "ruff:B006", file: "a.py", line: 5, message: "Do not use mutable defaults" },
		{ rule: "pyright:reportReturnType", file: "a.py", line: 7, message: "Bad return type" },
	]);
	const findings = evaluateGateDelta("pkg/a", delta);
	assert.equal(findings.length, 1);
	assert.equal(findings[0].severity, "universal");
	assert.match(findings[0].message, /\+2 new rule finding\(s\) \(pyright:reportReturnType, ruff:B006\)/);
	assert.deepEqual(
		guardViolations(before, after, false).filter(line => line.includes("B006") || line.includes("pyright")),
		[
			"a.py:5 ruff:B006: Do not use mutable defaults",
			"a.py:7 pyright:reportReturnType: Bad return type",
		],
	);
});

test("evaluates function and directive regressions against baseline", () => {
	const current = report({
		functions: [
			fn({ name: "newComplex", line: 10, cyclomatic: 12, cognitive: 3 }),
			fn({ name: "stableComplex", line: 20, cyclomatic: 12, cognitive: 3 }),
			fn({ name: "worseComplex", line: 30, cyclomatic: 13, cognitive: 3 }),
			fn({ name: "tooManyParams", line: 40, paramCount: 7 }),
			fn({ name: "exportedManyParams", line: 50, paramCount: 7, exported: true }),
			fn({ name: "wrapped", line: 60, passThrough: true }),
		],
		singleUse: [
			{ file: "a.go", line: 1, name: "KnownBag", refs: 1 },
			{ file: "a.go", line: 2, name: "FreshBag", refs: 3 },
		],
		deadPrivate: [
			{ file: "a.go", line: 3, name: "knownDead" },
			{ file: "a.go", line: 4, name: "freshDead" },
		],
		suppressions: [
			{ file: "a.go", line: 5, text: "//nolint:a" },
			{ file: "a.go", line: 6, text: "//nolint:b" },
		],
		testSkips: [{ file: "a_test.go", line: 7, text: "t.Skip()" }],
		spacedSubtests: [{ file: "a_test.go", line: 8, name: "two words" }],
	});
	const base = report({
		functions: [
			fn({ name: "stableComplex", line: 20, cyclomatic: 12, cognitive: 3 }),
			fn({ name: "worseComplex", line: 30, cyclomatic: 12, cognitive: 3 }),
		],
		singleUse: [{ file: "a.go", line: 1, name: "KnownBag", refs: 1 }],
		deadPrivate: [{ file: "a.go", line: 3, name: "knownDead" }],
		suppressions: [{ file: "a.go", line: 5, text: "//nolint:a" }],
	});

	const violations = guardViolations(base, current, false);
	assert.deepEqual(violations, [
		"a.go:10 newComplex (cyc=12, cog=3)",
		"a.go:30 worseComplex (cyc=13, cog=3)",
		"a.go:40 tooManyParams (params=7, max 6; use cohesive scope struct or Options/Config struct)",
		"a.go:60 wrapped (pass-through wrapper)",
		"a.go:2 FreshBag (single-use type with 0 methods and 3 sig ref; remove one-shot parameter bag or give it cohesive methods)",
		"a.go:4 freshDead (unused private function in unit)",
		"a.go:6 new suppression (//nolint:b)",
		"a_test.go:7 new test skip (t.Skip())",
		"a_test.go:8 spaced subtest \"two words\"",
	]);

	const testFileViolations = guardViolations(base, current, true);
	assert.deepEqual(testFileViolations, [
		"a.go:6 new suppression (//nolint:b)",
		"a_test.go:7 new test skip (t.Skip())",
		"a_test.go:8 spaced subtest \"two words\"",
	]);
});

test("diffReports pairs same-named anonymous functions by exact metrics before position", () => {
	const base = report({
		functions: [
			fn({ file: "hook.ts", name: "hook.<anonymous>", line: 10, cyclomatic: 13, cognitive: 12 }),
			fn({ file: "hook.ts", name: "hook.<anonymous>", line: 50, cyclomatic: 2, cognitive: 1 }),
		],
	});
	const insertedBefore = report({
		functions: [
			fn({ file: "hook.ts", name: "hook.<anonymous>", line: 5, cyclomatic: 2, cognitive: 1 }),
			fn({ file: "hook.ts", name: "hook.<anonymous>", line: 20, cyclomatic: 13, cognitive: 12 }),
			fn({ file: "hook.ts", name: "hook.<anonymous>", line: 60, cyclomatic: 2, cognitive: 1 }),
		],
	});
	assert.deepEqual(evaluateGateDelta("pkg", diffReports(base, insertedBefore)), []);
	assert.deepEqual(guardViolations(base, insertedBefore, false), []);

	const grown = report({
		functions: [
			fn({ file: "hook.ts", name: "hook.<anonymous>", line: 5, cyclomatic: 2, cognitive: 1 }),
			fn({ file: "hook.ts", name: "hook.<anonymous>", line: 20, cyclomatic: 14, cognitive: 12 }),
			fn({ file: "hook.ts", name: "hook.<anonymous>", line: 60, cyclomatic: 2, cognitive: 1 }),
		],
	});
	const findings = evaluateGateDelta("pkg", diffReports(base, grown));
	assert.equal(findings.length, 1);
	assert.match(findings[0].details?.[0] ?? "", /hook\.ts:20 hook\.<anonymous> \(cyc=14\/10/);
	assert.deepEqual(guardViolations(base, grown, false), ["hook.ts:20 hook.<anonymous> (cyc=14, cog=12)"]);
});
