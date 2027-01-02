import assert from "node:assert/strict";
import test from "node:test";
import {
	clusterAdvisoryDupFindings,
	diffReports,
	evaluateCombinedRefactorDelta,
	evaluateGateDelta,
	extractHighConfidenceAdvisories,
	guardAdvisories,
	guardViolations,
	makeQualityReport,
	maxRefactorCyclomaticDelta,
	midEditDeferredRuleNames,
	parseGateMode,
	rankAndCapAdvisories,
	scoreRuleFinding,
	shouldBlock,
	softRefactorCyclomaticDelta,
	type DirectiveItem,
	type FunctionMetric,
	type QualityReport,
	type QualityReportInput,
	type RuleFinding,
} from "../omp/.omp/agent/hooks/lib/quality.ts";
import {
	findGoFunctionEndLine,
	findSubsumedSubtests,
	parseCoverProfile,
	parseDiffLineRanges,
} from "../omp/.omp/agent/hooks/lib/coverage-gate.ts";
import { findHardcodedPathInText } from "../omp/.omp/agent/hooks/lib/hardcoded-paths.ts";
import { parseReferenceConfig } from "../omp/.omp/agent/hooks/lib/reference.ts";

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

	// Hard anti-slicing: total_cognitive < 0 and total_cyclomatic > 14 blocks in both strict and refactor modes.
	const sliced = emptyDelta();
	sliced.delta.total_cognitive = -6;
	sliced.delta.total_cyclomatic = 15;
	const slicingFindings = evaluateCombinedRefactorDelta([{ pkg: "pkg/a", diff: sliced }]);
	assert.equal(slicingFindings.length, 1);
	assert.equal(slicingFindings[0].severity, "universal");
	assert.equal(slicingFindings[0].category, "slicing");
	assert.match(
		slicingFindings[0].message,
		/micro-helper slicing: total_cyclomatic grew \+15 \(hard max \+14 when total_cognitive drops -6; every extracted function adds \+1 base cyc and Allow-Slicing trailer cannot bypass — merge parallel structs\/methods across sibling files into ONE shared struct\/helper and combine pairs of small cyc<=4 step helpers into cohesive cyc<=9\/cog<=14 helpers \[each merged pair saves -2 total_cyc and lowers entrypoint cyc\] to cut >= 1 cyclomatic points\)/,
	);
	assert.equal(slicingFindings[0].details, undefined);
	assert.equal(shouldBlock("strict", slicingFindings), true);
	assert.equal(shouldBlock("refactor", slicingFindings), true);
	assert.equal(shouldBlock("advisory", slicingFindings), false);

	// Boundary: total_cyclomatic === 14 does not trigger hard anti-slicing.
	const atLimit = emptyDelta();
	atLimit.delta.total_cognitive = -6;
	atLimit.delta.total_cyclomatic = 14;
	assert.deepEqual(evaluateCombinedRefactorDelta([{ pkg: "pkg/a", diff: atLimit }]), []);

	// Cognitive-scaled slicing ceiling: (-39, +16) passes hardMax=20; (-30, +21) and (-35, +26) block hardMax=15/18.
	assert.equal(maxRefactorCyclomaticDelta(-39), 20);
	assert.equal(softRefactorCyclomaticDelta(-39), 14);
	assert.equal(maxRefactorCyclomaticDelta(-30), 15);
	assert.equal(maxRefactorCyclomaticDelta(-35), 18);
	assert.equal(maxRefactorCyclomaticDelta(-37, -3), 19);
	assert.equal(maxRefactorCyclomaticDelta(-46, -4), 27);
	assert.equal(maxRefactorCyclomaticDelta(-47, -5), 32);
	assert.equal(maxRefactorCyclomaticDelta(-47, -8), 36);

	const multiHotspotClean = emptyDelta();
	multiHotspotClean.delta.total_cognitive = -47;
	multiHotspotClean.delta.total_cyclomatic = 28;
	multiHotspotClean.delta.hotspot_count = -5;
	assert.deepEqual(evaluateCombinedRefactorDelta([{ pkg: "pkg/a", diff: multiHotspotClean }]), []);

	const multiHotspotLeafSpam = emptyDelta();
	multiHotspotLeafSpam.delta.total_cognitive = -47;
	multiHotspotLeafSpam.delta.total_cyclomatic = 28;
	multiHotspotLeafSpam.delta.hotspot_count = -5;
	multiHotspotLeafSpam.added_rule_findings = Array.from({ length: 5 }, (_, idx) => ({
		rule: "single-caller-leaf",
		file: "a.go",
		line: 10 + idx * 5,
		severity: "advisory" as const,
		symbol: `leaf${idx}`,
		message: `unexported leaf leaf${idx} has 1 caller`,
	}));
	const leafSpamFindings = evaluateCombinedRefactorDelta([{ pkg: "pkg/a", diff: multiHotspotLeafSpam }]);
	assert.equal(leafSpamFindings.length, 1);
	assert.equal(leafSpamFindings[0].severity, "universal");
	assert.match(leafSpamFindings[0].message, /5 new single-caller leaf helpers/);

	const deepClean = emptyDelta();
	deepClean.delta.total_cognitive = -39;
	deepClean.delta.total_cyclomatic = 16;
	assert.deepEqual(evaluateCombinedRefactorDelta([{ pkg: "pkg/a", diff: deepClean }]), []);

	const over30 = emptyDelta();
	over30.delta.total_cognitive = -30;
	over30.delta.total_cyclomatic = 21;
	const over30Findings = evaluateCombinedRefactorDelta([{ pkg: "pkg/a", diff: over30 }]);
	assert.equal(over30Findings.length, 1);
	assert.equal(over30Findings[0].severity, "universal");
	assert.match(over30Findings[0].message, /total_cyclomatic grew \+21 \(hard max \+15 when total_cognitive drops -30; every extracted function adds \+1 base cyc and Allow-Slicing trailer cannot bypass.*cut >= 6 cyclomatic points\)/);

	const over35 = emptyDelta();
	over35.delta.total_cognitive = -35;
	over35.delta.total_cyclomatic = 26;
	const over35Findings = evaluateCombinedRefactorDelta([{ pkg: "pkg/a", diff: over35 }]);
	assert.equal(over35Findings.length, 1);
	assert.equal(over35Findings[0].severity, "universal");
	assert.match(over35Findings[0].message, /total_cyclomatic grew \+26 \(hard max \+18 when total_cognitive drops -35; every extracted function adds \+1 base cyc and Allow-Slicing trailer cannot bypass.*cut >= 8 cyclomatic points\)/);

	// Lists <= 8 smallest added functions sorted ascending by cyclomatic (tie-break ascending lines) so callers inline safe leaf helpers first.
	const heavySlice = emptyDelta();
	heavySlice.delta.total_cognitive = -39;
	heavySlice.delta.total_cyclomatic = 35;
	heavySlice.functions.added = [
		fn({ file: "a.go", line: 10, name: "tinyA", cyclomatic: 2, lines: 5 }),
		fn({ file: "a.go", line: 20, name: "bigB", cyclomatic: 6, lines: 18 }),
		fn({ file: "a.go", line: 30, name: "bigA", cyclomatic: 6, lines: 9 }),
		fn({ file: "a.go", line: 40, name: "midC", cyclomatic: 4, lines: 14 }),
		fn({ file: "a.go", line: 50, name: "midA", cyclomatic: 4, lines: 7 }),
		fn({ file: "a.go", line: 60, name: "midB", cyclomatic: 4, lines: 11 }),
		fn({ file: "a.go", line: 70, name: "topFn", cyclomatic: 8, lines: 22 }),
		fn({ file: "a.go", line: 80, name: "lowB", cyclomatic: 3, lines: 12 }),
		fn({ file: "a.go", line: 90, name: "lowA", cyclomatic: 3, lines: 6 }),
		fn({ file: "a.go", line: 100, name: "leafZero", cyclomatic: 1, lines: 4 }),
	];
	const heavyFindings = evaluateCombinedRefactorDelta([{ pkg: "pkg/a", diff: heavySlice }]);
	assert.equal(heavyFindings.length, 1);
	assert.match(
		heavyFindings[0].message,
		/total_cyclomatic grew \+35 \(hard max \+20 when total_cognitive drops -39; every extracted function adds \+1 base cyc and Allow-Slicing trailer cannot bypass — merge parallel structs\/methods across sibling files into ONE shared struct\/helper and combine pairs of small cyc<=4 step helpers into cohesive cyc<=9\/cog<=14 helpers \[each merged pair saves -2 total_cyc and lowers entrypoint cyc\] to cut >= 15 cyclomatic points\)/,
	);
	assert.deepEqual(heavyFindings[0].details, [
		"a.go:100 leafZero (+1 cyc, 4 lines; 0-branch wrapper — inline into caller to save -1 total_cyc with +0 caller cyc)",
		"a.go:10 tinyA (+2 cyc, 5 lines; combine with an adjacent step helper into one cyc<=9/cog<=14 helper to save -1..-2 total_cyc without raising entrypoint cyc [inlining adds +1 cyc to caller])",
		"a.go:90 lowA (+3 cyc, 6 lines; combine with an adjacent step helper into one cyc<=9/cog<=14 helper to save -1..-2 total_cyc without raising entrypoint cyc [inlining adds +2 cyc to caller])",
		"a.go:80 lowB (+3 cyc, 12 lines; combine with an adjacent step helper into one cyc<=9/cog<=14 helper to save -1..-2 total_cyc without raising entrypoint cyc [inlining adds +2 cyc to caller])",
		"a.go:50 midA (+4 cyc, 7 lines; combine with an adjacent step helper into one cyc<=9/cog<=14 helper to save -1..-2 total_cyc without raising entrypoint cyc [inlining adds +3 cyc to caller])",
		"a.go:60 midB (+4 cyc, 11 lines; combine with an adjacent step helper into one cyc<=9/cog<=14 helper to save -1..-2 total_cyc without raising entrypoint cyc [inlining adds +3 cyc to caller])",
		"a.go:40 midC (+4 cyc, 14 lines; combine with an adjacent step helper into one cyc<=9/cog<=14 helper to save -1..-2 total_cyc without raising entrypoint cyc [inlining adds +3 cyc to caller])",
		"a.go:30 bigA (+6 cyc, 9 lines; combine with an adjacent step helper into one cyc<=9/cog<=14 helper to save -1..-2 total_cyc without raising entrypoint cyc [inlining adds +5 cyc to caller])",
	]);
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
			"a.py:5 [80%] ruff:B006: Do not use mutable defaults",
			"a.py:7 [80%] pyright:reportReturnType: Bad return type",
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
		"a.go:40 tooManyParams (params=7, max 6; reuse an existing package struct or extract a cohesive scope struct with <= 10 fields and >= 1 method — no 0-method one-shot parameter bags)",
		"a.go:60 wrapped (pass-through wrapper)",
		"a.go:6 new suppression (//nolint:b)",
		"a_test.go:7 new test skip (t.Skip())",
		"a_test.go:8 spaced subtest \"two words\"",
	]);
	assert.deepEqual(
		diffReports(base, current).added_single_use.map(s => s.name),
		["FreshBag"],
	);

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

test("clusterAdvisoryDupFindings collapses >=3-node advisory pair components, preserves files, and separates structs from functions", () => {
	const advAB: RuleFinding = {
		file: "a.go",
		line: 10,
		rule: "dup-code",
		message: "duplicated function logic: A (a.go) and B (b.go)",
		source: "astcheck:dup-code:similar-function",
		severity: "advisory",
		symbol: "pair:A|B",
		value: 1,
	};
	const advBC: RuleFinding = {
		file: "b.go",
		line: 20,
		rule: "dup-code",
		message: "duplicated function logic: B (b.go) and C (c.go)",
		source: "astcheck:dup-code:similar-function",
		severity: "advisory",
		symbol: "pair:B|C",
		value: 1,
	};
	const advDE: RuleFinding = {
		file: "d.go",
		line: 30,
		rule: "dup-code",
		message: "duplicated function logic: D (d.go) and E (e.go)",
		source: "astcheck:dup-code:similar-function",
		severity: "advisory",
		symbol: "pair:D|E",
		value: 1,
	};
	const nonPairAdv: RuleFinding = {
		file: "e.go",
		line: 40,
		rule: "dup-code",
		message: "guard repeated 3x",
		severity: "advisory",
		symbol: "guard:.Cfg()==nil",
		value: 3,
	};

	const clustered = clusterAdvisoryDupFindings([advAB, advBC, advDE, nonPairAdv]);
	assert.equal(clustered.length, 3);
	assert.deepEqual(clustered[0], nonPairAdv);
	assert.equal(clustered[1].message, "3 functions share duplicated pattern: A (a.go), B (b.go), C (c.go)");
	assert.equal(clustered[1].severity, "advisory");
	assert.deepEqual(clustered[2], advDE);

	// Same function name in different files must NOT merge into one cluster.
	const sameNameA: RuleFinding = {
		file: "alpha.go",
		line: 12,
		rule: "dup-code",
		message: "duplicated function logic: Build (alpha.go) and X (alpha.go)",
		source: "astcheck:dup-code:similar-function",
		severity: "advisory",
		symbol: "pair:Build|X",
		value: 1,
	};
	const sameNameB: RuleFinding = {
		file: "beta.go",
		line: 22,
		rule: "dup-code",
		message: "duplicated function logic: Build (beta.go) and Y (beta.go)",
		source: "astcheck:dup-code:similar-function",
		severity: "advisory",
		symbol: "pair:Build|Y",
		value: 1,
	};
	const separated = clusterAdvisoryDupFindings([sameNameA, sameNameB]);
	assert.deepEqual(separated, [sameNameA, sameNameB]);

	// Struct signals cluster separately from function signals and use "structs" wording.
	const structAB: RuleFinding = {
		file: "a.go",
		line: 50,
		rule: "dup-code",
		message: "similar structs A (a.go) and B (b.go)",
		source: "astcheck:dup-code:similar-struct",
		severity: "advisory",
		symbol: "pair:A|B",
		value: 1,
	};
	const structBC: RuleFinding = {
		file: "b.go",
		line: 60,
		rule: "dup-code",
		message: "duplicate structs B (b.go) and C (c.go)",
		source: "astcheck:dup-code:duplicate-struct",
		severity: "advisory",
		symbol: "pair:B|C",
		value: 1,
	};
	const mixed = clusterAdvisoryDupFindings([advAB, advBC, structAB, structBC]);
	assert.equal(mixed.length, 2);
	assert.equal(mixed[0].message, "3 functions share duplicated pattern: A (a.go), B (b.go), C (c.go)");
	assert.equal(mixed[1].message, "3 structs share duplicated pattern: A (a.go), B (b.go), C (c.go)");

	// Errors stay unclustered.
	const errAB: RuleFinding = { ...advAB, severity: "error", value: 2 };
	const errBC: RuleFinding = { ...advBC, severity: "error", value: 2 };
	const errClustered = clusterAdvisoryDupFindings([errAB, errBC]);
	assert.deepEqual(errClustered, [errAB, errBC]);

	const base = report();
	const afterAdv = report({ ruleFindings: [advAB, advBC] });
	assert.deepEqual(guardAdvisories(base, afterAdv), [
		"a.go:10 [83%] dup-code: 3 functions share duplicated pattern: A (a.go), B (b.go), C (c.go)",
	]);
	const gateAdv = evaluateGateDelta("pkg/a", diffReports(base, afterAdv));
	assert.equal(gateAdv.length, 1);
	assert.equal(gateAdv[0].severity, "advisory");
	assert.deepEqual(gateAdv[0].details, [
		"a.go:10 [83%] dup-code: 3 functions share duplicated pattern: A (a.go), B (b.go), C (c.go) [astcheck:dup-code:similar-function]",
	]);

	const afterErr = report({ ruleFindings: [errAB, errBC] });
	const gateErr = evaluateGateDelta("pkg/a", diffReports(base, afterErr));
	assert.equal(gateErr.length, 1);
	assert.equal(gateErr[0].severity, "universal");
	assert.equal(gateErr[0].details?.length, 2);
});

test("single-caller-leaf commit-hint is never promoted to a universal hard blocker", () => {
	const base = report({
		functions: [
			fn({ name: "handleReq", line: 10, cyclomatic: 12, cognitive: 16 }),
		],
	});
	const microSliced = report({
		functions: [
			fn({ name: "handleReq", line: 10, cyclomatic: 9, cognitive: 11 }),
			fn({ name: "extractStep", line: 50, cyclomatic: 2, cognitive: 1 }),
		],
		ruleFindings: [
			{
				file: "a.go",
				line: 50,
				rule: "single-caller-leaf",
				message: "extractStep has 1 caller, 4 lines",
				severity: "commit-hint",
				symbol: "extractStep",
				caller: "handleReq",
			},
		],
	});
	const findings = evaluateGateDelta("pkg/a", diffReports(base, microSliced));
	assert.deepEqual(findings, []);
	assert.equal(shouldBlock("strict", findings), false);
});

test("scoreRuleFinding produces deterministic monotonic scores and boosts", () => {
	const exactBody = scoreRuleFinding({
		file: "a.go", line: 1, rule: "dup-code", message: "identical bodies", source: "astcheck:dup-code:exact-body", severity: "error",
	});
	const dupError = scoreRuleFinding({
		file: "a.go", line: 2, rule: "dup-code", message: "duplicate error", source: "astcheck:dup-code:duplicate-error", severity: "error",
	});
	const dupStructDefault = scoreRuleFinding({
		file: "a.go", line: 3, rule: "dup-code", message: "duplicate struct", source: "astcheck:dup-code:duplicate-struct", severity: "error",
	});
	const dupStructHigh = scoreRuleFinding({
		file: "a.go", line: 4, rule: "dup-code", message: "duplicate struct jaccard=0.90", source: "astcheck:dup-code:duplicate-struct", severity: "error",
	});
	const similarFn = scoreRuleFinding({
		file: "a.go", line: 5, rule: "dup-code", message: "similar fn", source: "astcheck:dup-code:similar-function", severity: "advisory",
	});
	const sharedBlock = scoreRuleFinding({
		file: "a.go", line: 6, rule: "dup-code", message: "shared block overlap=0.50", source: "astcheck:dup-code:shared-block", severity: "advisory",
	});
	const sharedBlockBoosted = scoreRuleFinding({
		file: "a.go", line: 7, rule: "dup-code", message: "shared block overlap=0.85", source: "astcheck:dup-code:shared-block", severity: "advisory",
	});
	const clusteredSimilarFn = scoreRuleFinding({
		file: "a.go", line: 8, rule: "dup-code", message: "4 functions", source: "astcheck:dup-code:similar-function", severity: "advisory", value: 4,
	});
	const parallelErr = scoreRuleFinding({
		file: "a.go", line: 9, rule: "parallel-method", message: "parallel", severity: "error",
	});
	const parallelAdv = scoreRuleFinding({
		file: "a.go", line: 10, rule: "parallel-method", message: "parallel", severity: "advisory",
	});

	assert.equal(exactBody, 100);
	assert.equal(dupError, 95);
	assert.equal(dupStructHigh, 93);
	assert.equal(dupStructDefault, 85);
	assert.equal(similarFn, 78);
	assert.equal(sharedBlockBoosted, 58);
	assert.equal(sharedBlock, 48);
	assert.equal(clusteredSimilarFn, 88);
	assert.equal(parallelErr, 88);
	assert.equal(parallelAdv, 65);
	assert.ok(exactBody > dupError && dupError > dupStructDefault && dupStructDefault > similarFn && similarFn > sharedBlock);
});

test("rankAndCapAdvisories filters, sorts descending, caps, and reports omitted count", () => {
	const findings: RuleFinding[] = [
		{ file: "b.go", line: 20, rule: "dup-code", message: "shared block", source: "astcheck:dup-code:shared-block", severity: "advisory" },
		{ file: "a.go", line: 10, rule: "dup-code", message: "similar fn", source: "astcheck:dup-code:similar-function", severity: "advisory" },
		{ file: "a.go", line: 5, rule: "dup-code", message: "shared skeleton", source: "astcheck:dup-code:shared-skeleton", severity: "advisory" },
		{ file: "c.go", line: 30, rule: "dup-code", message: "repeated block", source: "astcheck:dup-code:repeated-block", severity: "advisory" },
		{ file: "d.go", line: 40, rule: "single-caller-leaf", message: "leaf", severity: "advisory" },
	];

	const ranked = rankAndCapAdvisories(findings, { advisoryMinScore: 60, advisoryMaxItems: 2 });
	assert.deepEqual(
		ranked.shown.map(item => [item.file, item.score]),
		[
			["a.go", 78],
			["a.go", 72],
		],
	);
	assert.equal(ranked.omitted, 3);

	const base = report();
	const current = report({ ruleFindings: findings });
	assert.deepEqual(guardAdvisories(base, current, { advisoryMinScore: 60, advisoryMaxItems: 2 }), [
		"a.go:10 [78%] dup-code: similar fn",
		"a.go:5 [72%] dup-code: shared skeleton",
		"(+3 lower-priority advisories omitted)",
	]);

	const gate = evaluateGateDelta("pkg/a", diffReports(base, current), { advisoryMinScore: 60, advisoryMaxItems: 2 });
	assert.equal(gate.length, 1);
	assert.deepEqual(gate[0].details, [
		"a.go:10 [78%] dup-code: similar fn [astcheck:dup-code:similar-function]",
		"a.go:5 [72%] dup-code: shared skeleton [astcheck:dup-code:shared-skeleton]",
		"(+3 lower-priority advisories omitted)",
	]);
});

test("blocking rule findings in guardViolations and evaluateGateDelta are ordered highest score first", () => {
	const base = report();
	const current = report({
		ruleFindings: [
			{ file: "a.go", line: 10, rule: "custom:err", message: "default error", severity: "error" },
			{ file: "b.go", line: 20, rule: "mode-param", message: "mode param", source: "tscheck:mode-param", severity: "error" },
			{ file: "c.go", line: 30, rule: "dup-code", message: "identical body", source: "astcheck:dup-code:exact-body", severity: "error" },
			{ file: "d.go", line: 40, rule: "dup-code", message: "dup enum", source: "astcheck:dup-code:duplicate-enum", severity: "error" },
		],
	});

	assert.deepEqual(guardViolations(base, current, false), [
		"c.go:30 [100%] dup-code: identical body [astcheck:dup-code:exact-body]",
		"d.go:40 [95%] dup-code: dup enum [astcheck:dup-code:duplicate-enum]",
		"b.go:20 [85%] mode-param: mode param [tscheck:mode-param]",
		"a.go:10 [80%] custom:err: default error",
	]);

	const gate = evaluateGateDelta("pkg/a", diffReports(base, current));
	assert.equal(gate.length, 1);
	assert.deepEqual(gate[0].details, [
		"c.go:30 [100%] dup-code: identical body [astcheck:dup-code:exact-body]",
		"d.go:40 [95%] dup-code: dup enum [astcheck:dup-code:duplicate-enum]",
		"b.go:20 [85%] mode-param: mode param [tscheck:mode-param]",
		"a.go:10 [80%] custom:err: default error",
	]);
});

test("parseReferenceConfig parses valid advisoryMinScore and advisoryMaxItems and rejects out-of-range values", () => {
	const defaults = parseReferenceConfig({});
	assert.equal(defaults.advisoryMinScore, 50);
	assert.equal(defaults.advisoryMaxItems, 5);

	const custom = parseReferenceConfig({ advisoryMinScore: 0, advisoryMaxItems: 100 });
	assert.equal(custom.advisoryMinScore, 0);
	assert.equal(custom.advisoryMaxItems, 100);

	const mid = parseReferenceConfig({ advisoryMinScore: 70, advisoryMaxItems: 3 });
	assert.equal(mid.advisoryMinScore, 70);
	assert.equal(mid.advisoryMaxItems, 3);

	assert.throws(() => parseReferenceConfig({ advisoryMinScore: -1 }), /advisoryMinScore/);
	assert.throws(() => parseReferenceConfig({ advisoryMinScore: 101 }), /advisoryMinScore/);
	assert.throws(() => parseReferenceConfig({ advisoryMinScore: 50.5 }), /advisoryMinScore/);
	assert.throws(() => parseReferenceConfig({ advisoryMaxItems: 0 }), /advisoryMaxItems/);
	assert.throws(() => parseReferenceConfig({ advisoryMaxItems: 101 }), /advisoryMaxItems/);
	assert.throws(() => parseReferenceConfig({ advisoryMaxItems: "5" }), /advisoryMaxItems/);
});

test("parseReferenceConfig parses file cognitive budget defaults, bounds, and file-complexity-growth category", () => {
	const defaults = parseReferenceConfig({});
	assert.equal(defaults.minNewFileCognitive, 12);
	assert.equal(defaults.splitFileCognitive, 60);
	assert.equal(defaults.maxFileCognitive, 120);

	const custom = parseReferenceConfig({
		minNewFileCognitive: 0,
		splitFileCognitive: 2000,
		maxFileCognitive: 5000,
		blockingCategories: ["file-complexity-growth"],
	});
	assert.equal(custom.minNewFileCognitive, 0);
	assert.equal(custom.splitFileCognitive, 2000);
	assert.equal(custom.maxFileCognitive, 5000);
	assert.deepEqual(custom.blockingCategories, ["file-complexity-growth"]);

	assert.throws(() => parseReferenceConfig({ minNewFileCognitive: -1 }), /minNewFileCognitive/);
	assert.throws(() => parseReferenceConfig({ minNewFileCognitive: 501 }), /minNewFileCognitive/);
	assert.throws(() => parseReferenceConfig({ splitFileCognitive: -1 }), /splitFileCognitive/);
	assert.throws(() => parseReferenceConfig({ splitFileCognitive: 2001 }), /splitFileCognitive/);
	assert.throws(() => parseReferenceConfig({ maxFileCognitive: 9 }), /maxFileCognitive/);
	assert.throws(() => parseReferenceConfig({ maxFileCognitive: 5001 }), /maxFileCognitive/);
});

test("scoreRuleFinding returns expected scores for file budget and redundant test rules", () => {
	assert.equal(scoreRuleFinding({ file: "a.go", line: 1, rule: "fragment-file", message: "frag", severity: "error" }), 90);
	assert.equal(scoreRuleFinding({ file: "a_test.go", line: 1, rule: "redundant-layer-test", message: "layer", severity: "error" }), 88);
	assert.equal(scoreRuleFinding({ file: "a_test.go", line: 1, rule: "duplicate-test-matrix", message: "matrix", severity: "error" }), 88);
	assert.equal(scoreRuleFinding({ file: "a.go", line: 1, rule: "premature-file-split", message: "split", severity: "error" }), 85);
	assert.equal(scoreRuleFinding({ file: "a.go", line: 1, rule: "file-complexity-growth", message: "growth", severity: "advisory" }), 76);
});

test("evaluateGateDelta emits file-complexity-growth advisory only when existing file crosses ceiling by >= 15", () => {
	const makeFuncs = (file: string, count: number, cog: number): FunctionMetric[] =>
		Array.from({ length: count }, (_, i) => fn({ file, name: `f${i}`, line: (i + 1) * 5, cyclomatic: 3, cognitive: cog }));

	// Existing file crosses 120 with +15 growth (110 -> 125) -> fires.
	const base = report({ functions: makeFuncs("big.go", 11, 10) });
	const grown = report({
		functions: [...makeFuncs("big.go", 11, 10), fn({ file: "big.go", name: "extra1", line: 100, cyclomatic: 4, cognitive: 8 }), fn({ file: "big.go", name: "extra2", line: 120, cyclomatic: 4, cognitive: 7 })],
	});
	const diff = diffReports(base, grown);
	assert.deepEqual(diff.file_cognitive_growth, [{ file: "big.go", before: 110, after: 125 }]);
	const findings = evaluateGateDelta("pkg/a", diff);
	assert.equal(findings.length, 1);
	assert.equal(findings[0].severity, "advisory");
	assert.equal(findings[0].category, "file-complexity-growth");
	assert.deepEqual(findings[0].details, [
		"big.go:1 [76%] file-complexity-growth: file big.go grew by +15 cognitive complexity (110 -> 125, ceiling 120); extract a cohesive type or subsystem (>= 12 cognitive)",
	]);

	// Custom maxFileCognitive suppresses finding when ceiling is higher.
	assert.deepEqual(evaluateGateDelta("pkg/a", diff, { maxFileCognitive: 130 }), []);

	// Growth < +15 (110 -> 124) stays silent.
	const smallGrowth = report({
		functions: [...makeFuncs("big.go", 11, 10), fn({ file: "big.go", name: "extra1", line: 100, cyclomatic: 4, cognitive: 7 }), fn({ file: "big.go", name: "extra2", line: 120, cyclomatic: 4, cognitive: 7 })],
	});
	assert.deepEqual(evaluateGateDelta("pkg/a", diffReports(base, smallGrowth)), []);

	// Brand-new cohesive file (0 -> 140) stays silent.
	const brandNew = report({ functions: makeFuncs("fresh.go", 14, 10) });
	const newDiff = diffReports(report(), brandNew);
	assert.deepEqual(newDiff.file_cognitive_growth, []);
	assert.deepEqual(evaluateGateDelta("pkg/a", newDiff), []);
});

test("filterNewlyIntroducedRules suppresses fragment-file when simplifying an existing private-only file", () => {
	const before = report({
		functions: [fn({ file: "frag.go", name: "helper", line: 5, cyclomatic: 5, cognitive: 13 })],
	});
	const after = report({
		functions: [fn({ file: "frag.go", name: "helper", line: 5, cyclomatic: 4, cognitive: 11 })],
		ruleFindings: [
			{
				file: "frag.go",
				line: 1,
				rule: "fragment-file",
				severity: "error",
				symbol: "frag.go",
				message: "private-only file frag.go has cognitive complexity 11 (< 12)",
			},
		],
	});

	assert.deepEqual(guardViolations(before, after, false), []);
	assert.deepEqual(evaluateGateDelta("pkg/a", diffReports(before, after)), []);
});

test("filterNewlyIntroducedRules suppresses redundant-layer-test when one test existed in baseline and fires when both are new", () => {
	const layerFinding: RuleFinding = {
		file: "a_test.go",
		line: 20,
		rule: "redundant-layer-test",
		severity: "error",
		symbol: "layer-test:a_test.go:TestOldHelper|a_test.go:TestExported",
		message: "TestOldHelper tests private helper already exercised by TestExported",
	};

	const beforeWithExisting = report({
		testFunctions: [{ file: "a_test.go", line: 10, name: "TestOldHelper" }],
	});
	const after = report({
		testFunctions: [
			{ file: "a_test.go", line: 10, name: "TestOldHelper" },
			{ file: "a_test.go", line: 20, name: "TestExported" },
		],
		ruleFindings: [layerFinding],
	});

	assert.deepEqual(guardViolations(beforeWithExisting, after, true), []);
	assert.deepEqual(evaluateGateDelta("pkg/a", diffReports(beforeWithExisting, after)), []);

	const beforeWithOther = report({
		testFunctions: [{ file: "a_test.go", line: 1, name: "TestUnrelated" }],
	});
	assert.equal(guardViolations(beforeWithOther, after, true).length, 1);
	const gateFindings = evaluateGateDelta("pkg/a", diffReports(beforeWithOther, after));
	assert.equal(gateFindings.length, 1);
	assert.equal(gateFindings[0].category, "rule");
});

test("file-complexity-growth emits its own GateFinding even when advisoryMaxItems caps rule-advisory", () => {
	const makeFuncs = (file: string, count: number, cog: number): FunctionMetric[] =>
		Array.from({ length: count }, (_, i) => fn({ file, name: `f${i}`, line: (i + 1) * 5, cyclomatic: 3, cognitive: cog }));

	const base = report({ functions: makeFuncs("big.go", 11, 10) });
	const grown = report({
		functions: [
			...makeFuncs("big.go", 11, 10),
			fn({ file: "big.go", name: "extra1", line: 100, cyclomatic: 4, cognitive: 8 }),
			fn({ file: "big.go", name: "extra2", line: 120, cyclomatic: 4, cognitive: 7 }),
		],
		ruleFindings: [
			{
				file: "big.go",
				line: 100,
				rule: "dup-code",
				severity: "advisory",
				source: "astcheck:dup-code:similar-body",
				message: "similar body (jaccard=0.78)",
			},
		],
	});

	const findings = evaluateGateDelta("pkg/a", diffReports(base, grown), { advisoryMaxItems: 1 });
	assert.equal(findings.length, 2);
	assert.equal(findings[0].category, "rule-advisory");
	assert.equal(findings[0].severity, "advisory");
	assert.equal(findings[1].category, "file-complexity-growth");
	assert.equal(findings[1].severity, "advisory");
	assert.equal(findings[1].message, "+1 file complexity growth advisory(s)");
	assert.deepEqual(findings[1].details, [
		"big.go:1 [76%] file-complexity-growth: file big.go grew by +15 cognitive complexity (110 -> 125, ceiling 120); extract a cohesive type or subsystem (>= 12 cognitive)",
	]);
});

test("Option B dynamic scoring differentiates confidence tiers for parallel-method, duplicate-interface, duplicate-enum, and mode-param", () => {
	assert.equal(
		scoreRuleFinding({
			file: "a.go", line: 1, rule: "dup-code", message: "parallel (overlap=0.72)",
			source: "astcheck:dup-code:parallel-method", severity: "advisory",
		}),
		88,
	);
	assert.equal(
		scoreRuleFinding({
			file: "a.go", line: 1, rule: "dup-code", message: "parallel (overlap=0.48)",
			source: "astcheck:dup-code:parallel-method", severity: "advisory",
		}),
		65,
	);
	assert.equal(
		scoreRuleFinding({
			file: "a.go", line: 1, rule: "dup-code", message: "exact interface",
			source: "astcheck:dup-code:duplicate-interface", severity: "error",
		}),
		95,
	);
	assert.equal(
		scoreRuleFinding({
			file: "a.go", line: 1, rule: "dup-code", message: "partial interface (overlap=0.80)",
			source: "astcheck:dup-code:duplicate-interface", severity: "advisory",
		}),
		85,
	);
	assert.equal(
		scoreRuleFinding({
			file: "a.go", line: 1, rule: "dup-code", message: "partial enum (overlap=0.75)",
			source: "astcheck:dup-code:duplicate-enum", severity: "advisory",
		}),
		84,
	);
	assert.equal(
		scoreRuleFinding({
			file: "a.go", line: 1, rule: "mode-param", message: "literal call args",
			source: "astcheck:mode-param", severity: "error",
		}),
		85,
	);
	assert.equal(
		scoreRuleFinding({
			file: "a.go", line: 1, rule: "mode-param", message: "caller-computed",
			source: "astcheck:mode-param", severity: "advisory",
		}),
		84,
	);
});

test("guardViolations suppresses mid-edit fragment-file, premature-file-split, and new-file deadPrivate while commit gate enforces them", () => {
	const base = report({
		functions: [fn({ file: "main.go", name: "Run", line: 1, cyclomatic: 3, cognitive: 10 })],
	});
	const current = report({
		functions: [
			fn({ file: "main.go", name: "Run", line: 1, cyclomatic: 3, cognitive: 10 }),
			fn({ file: "helper.go", name: "step", line: 5, cyclomatic: 2, cognitive: 3 }),
		],
		deadPrivate: [
			{ file: "helper.go", line: 5, name: "step" },
		],
		ruleFindings: [
			{
				file: "helper.go", line: 1, rule: "fragment-file", severity: "error",
				symbol: "helper.go", message: "private-only file helper.go has cognitive complexity 3 (< 12)",
			},
			{
				file: "helper.go", line: 1, rule: "premature-file-split", severity: "error",
				symbol: "helper.go",
				message: "private-only file helper.go split prematurely while caller file(s) main.go are below split budget (cognitive < 60, lines < 450); keep helpers in main.go",
			},
		],
	});

	// Mid-edit guard stays silent on whole-slice rules and brand-new file deadPrivate.
	assert.deepEqual(guardViolations(base, current, false), []);

	// Commit gate still blocks fragment-file, premature-file-split (calm caller), and deadPrivate.
	const gateFindings = evaluateGateDelta("pkg/a", diffReports(base, current));
	assert.equal(gateFindings.some(f => f.category === "dead-private"), true);
	assert.equal(gateFindings.some(f => f.category === "rule" && f.message.includes("fragment-file")), true);
	assert.equal(gateFindings.some(f => f.category === "rule" && f.message.includes("premature-file-split")), true);

	// When caller file already had >= splitFileCognitive OR >= 450 lines in before, premature-file-split is suppressed!
	const busyCogBase = report({
		functions: [fn({ file: "main.go", name: "Run", line: 1, cyclomatic: 10, cognitive: 65 })],
	});
	assert.equal(
		diffReports(busyCogBase, current, { splitFileCognitive: 60 }).added_rule_findings.some(f => f.rule === "premature-file-split"),
		false,
	);

	const busyLinesBase = report({
		fileStats: { "main.go": { lines: 500, cognitive: 20 } },
		functions: [fn({ file: "main.go", name: "Run", line: 1, cyclomatic: 3, cognitive: 20 })],
	});
	assert.equal(
		diffReports(busyLinesBase, current, { splitFileCognitive: 60 }).added_rule_findings.some(f => f.rule === "premature-file-split"),
		false,
	);

	// 10 trivial getters (< 450 lines, cog < 60) in base caller MUST STILL block premature-file-split!
	const tenGettersBase = report({
		fileStats: { "main.go": { lines: 45, cognitive: 0 } },
		functions: Array.from({ length: 10 }, (_, i) =>
			fn({ file: "main.go", name: `Get${i}`, line: i + 1, cyclomatic: 1, cognitive: 0 }),
		),
	});
	assert.equal(
		diffReports(tenGettersBase, current, { splitFileCognitive: 60 }).added_rule_findings.some(f => f.rule === "premature-file-split"),
		true,
	);
});

test("redundant-receiver-param-suppressed-mid-edit-but-blocks-at-commit", () => {
	// Setup
	const base = report({
		functions: [fn({ file: "svc.go", name: "run", line: 10, cyclomatic: 2, cognitive: 2 })],
	});
	const current = report({
		functions: [fn({ file: "svc.go", name: "run", line: 10, cyclomatic: 2, cognitive: 2 })],
		ruleFindings: [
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

	// Action
	const midEditViolations = guardViolations(base, current, false);
	const deferredNames = midEditDeferredRuleNames(base, current, "redundant-receiver-param");
	const gateFindings = evaluateGateDelta("pkg/a", diffReports(base, current));

	// Assert
	assert.deepEqual(midEditViolations, []);
	assert.deepEqual(deferredNames, ["(*Svc).run"]);
	assert.equal(gateFindings.length, 1);
	assert.equal(gateFindings[0].severity, "universal");
	assert.equal(gateFindings[0].category, "rule");
	assert.match(gateFindings[0].message, /redundant-receiver-param/);
});

test("guardAdvisories suppresses redundant-layer-test when one test existed in baseline and extractHighConfidenceAdvisories filters >= 80%", () => {
	const layerAdv: RuleFinding = {
		file: "source_config_test.go",
		line: 12,
		rule: "redundant-layer-test",
		severity: "advisory",
		symbol: "layer-test:source_config_test.go:TestHelper|mainsearch_test.go:TestMainSearch",
		message: "TestHelper tests private helper; double-check whether helper is already exercised",
		value: 1,
	};
	const before = report({
		testFunctions: [{ file: "mainsearch_test.go", line: 10, name: "TestMainSearch" }],
	});
	const after = report({
		testFunctions: [
			{ file: "mainsearch_test.go", line: 10, name: "TestMainSearch" },
			{ file: "source_config_test.go", line: 12, name: "TestHelper" },
		],
		ruleFindings: [layerAdv],
	});
	assert.deepEqual(guardAdvisories(before, after), []);

	// When an old ancestor sorts first (TestACaller) AND a new ancestor (TestZCaller) is added alongside TestHelper, it MUST still report!
	const mixedAncAdv: RuleFinding = {
		file: "source_config_test.go",
		line: 12,
		rule: "redundant-layer-test",
		severity: "advisory",
		symbol: "layer-test:source_config_test.go:TestHelper|mainsearch_test.go:TestACaller,source_config_test.go:TestZCaller",
		message: "TestHelper tests private helper; double-check whether helper is already exercised",
		value: 1,
	};
	const beforeWithA = report({
		testFunctions: [{ file: "mainsearch_test.go", line: 10, name: "TestACaller" }],
	});
	const afterWithAZ = report({
		testFunctions: [
			{ file: "mainsearch_test.go", line: 10, name: "TestACaller" },
			{ file: "source_config_test.go", line: 12, name: "TestHelper" },
			{ file: "source_config_test.go", line: 24, name: "TestZCaller" },
		],
		ruleFindings: [mixedAncAdv],
	});
	assert.equal(guardAdvisories(beforeWithA, afterWithAZ).length, 1);

	const extracted = extractHighConfidenceAdvisories([
		layerAdv,
		{
			file: "a.go", line: 20, rule: "mode-param", severity: "advisory",
			source: "astcheck:mode-param", symbol: "check", message: "caller-computed", value: 1,
		},
		{
			file: "a.go", line: 25, rule: "repeated-literal", severity: "advisory",
			source: "astcheck:repeated-literal", symbol: "lit", message: "repeated", value: 1,
		},
		{
			file: "a.go", line: 30, rule: "single-caller-leaf", severity: "commit-hint",
			symbol: "tiny", message: "tiny has 1 caller", value: 1,
		},
	]);
	assert.equal(extracted.length, 2);
	assert.equal(extracted[0].key, `redundant-layer-test|${layerAdv.symbol}`);
	assert.equal(extracted[0].score, 88);
	assert.equal(extracted[1].key, "mode-param|check");
	assert.equal(extracted[1].score, 84);
});

test("parseReferenceConfig parses coverageGate, OMP_COVERAGE_GATE fallback, and testLayers", () => {
	const prevEnv = process.env.OMP_COVERAGE_GATE;
	delete process.env.OMP_COVERAGE_GATE;
	try {
		const def = parseReferenceConfig({});
		assert.equal(def.coverageGate, "off");
		assert.deepEqual(def.testLayers, { unit: [], integration: [], e2e: [] });

		const valid = parseReferenceConfig({
			coverageGate: "strict",
			testLayers: { unit: ["pkg/a"], integration: ["int/"], e2e: ["e2e/"] },
		});
		assert.equal(valid.coverageGate, "strict");
		assert.deepEqual(valid.testLayers, { unit: ["pkg/a"], integration: ["int/"], e2e: ["e2e/"] });

		process.env.OMP_COVERAGE_GATE = "advisory";
		assert.equal(parseReferenceConfig({}).coverageGate, "advisory");
		assert.equal(parseReferenceConfig({ coverageGate: "off" }).coverageGate, "off");

		assert.throws(() => parseReferenceConfig({ coverageGate: "invalid" }), /unsupported coverageGate/);
		assert.throws(() => parseReferenceConfig({ testLayers: ["e2e"] }), /testLayers must be an object/);
		assert.throws(() => parseReferenceConfig({ testLayers: { smoke: ["a"] } }), /unsupported testLayers key/);
		assert.throws(() => parseReferenceConfig({ testLayers: { e2e: [""] } }), /testLayers\.e2e/);
	} finally {
		if (prevEnv === undefined) delete process.env.OMP_COVERAGE_GATE;
		else process.env.OMP_COVERAGE_GATE = prevEnv;
	}
});

test("scoreRuleFinding returns expected scores for iter2/iter3 and coverage-gate rules", () => {
	const expected: Array<[string, number]> = [
		["no-hardcoded-path", 90],
		["no-hardcoded-credential", 92],
		["no-hardcoded-port", 72],
		["no-test-sleep", 82],
		["residual-touched-hotspot", 89],
		["under-tested-refactor", 88],
		["unmerged-target-tests", 83],
		["weak-test-assertion", 86],
		["tautological-mock-matrix", 84],
		["e2e-error-matrix", 84],
		["redundant-helper-fanin", 89],
		["redundant-helper-test", 87],
		["low-yield-test-bloat", 84],
		["uncovered-diff-blocks", 83],
		["intra-table-duplicate-row", 82],
		["duplicate-standalone-test", 82],
		["untested-caller-package", 86],
		["branching-table-test", 85],
		["subsumed-subtest-row", 68],
	];
	for (const [rule, wantScore] of expected) {
		const score = scoreRuleFinding({ file: "a.go", line: 1, rule, message: "msg", severity: "advisory" });
		assert.equal(score, wantScore, `rule=${rule}`);
	}
	assert.equal(
		scoreRuleFinding({ file: "a.go", line: 1, rule: "no-hardcoded-endpoint", message: "msg", severity: "error" }),
		90,
	);
	assert.equal(
		scoreRuleFinding({ file: "a.go", line: 1, rule: "no-hardcoded-endpoint", message: "msg", severity: "advisory" }),
		74,
	);
});

test("coverage-gate helpers parse coverprofile, diff ranges, Go func bounds, and subsumed subtests", () => {
	const profile = [
		"mode: set",
		"example.com/app/pkg/a.go:10.20,14.2 3 1",
		"example.com/app/pkg/a.go:10.20,14.2 3 0",
		"example.com/app/pkg/a.go:15.2,18.3 2 0",
	].join("\n");
	const blocks = parseCoverProfile(profile, "example.com/app");
	assert.equal(blocks.length, 2);
	assert.deepEqual(blocks[0], { file: "pkg/a.go", startLine: 10, endLine: 14, numStmt: 3, count: 1 });
	assert.deepEqual(blocks[1], { file: "pkg/a.go", startLine: 15, endLine: 18, numStmt: 2, count: 0 });

	const diffText = [
		"+++ b/pkg/a.go",
		"@@ -10,0 +11,4 @@ func F()",
		"@@ -20,2 +25 @@ func G()",
	].join("\n");
	const ranges = parseDiffLineRanges(diffText);
	assert.deepEqual(ranges.get("pkg/a.go"), [[11, 14], [25, 25]]);

	const goLines = [
		"package a",
		"func F(x int) int {",
		'\tif x > 0 { return 1 } // } ignored',
		"\treturn 0",
		"}",
		"func G() {}",
	];
	assert.equal(findGoFunctionEndLine(goLines, 2), 5);

	const hits = findSubsumedSubtests(
		["TestF/existing", "TestF/new-sub", "TestF/new-unique"],
		new Set(["TestF/new-sub", "TestF/new-unique"]),
		new Map([
			["TestF/existing", new Set(["a.go:2-4", "a.go:5-7"])],
			["TestF/new-sub", new Set(["a.go:2-4"])],
			["TestF/new-unique", new Set(["a.go:8-10"])],
		]),
	);
	assert.deepEqual(hits, [
		{ subtest: "TestF/new-sub", sibling: "TestF/existing", coveredCount: 1, siblingCount: 2 },
	]);
});

test("iter15-residual-touched-hotspot-and-mid-edit-slicing-warning", () => {
	const base = report({
		functions: [
			fn({ file: "search.go", name: "RunSearch", line: 10, cyclomatic: 18, cognitive: 26 }),
			fn({ file: "clean.go", name: "CleanMe", line: 5, cyclomatic: 12, cognitive: 18 }),
		],
	});
	const after = report({
		functions: [
			fn({ file: "search.go", name: "RunSearch", line: 10, cyclomatic: 12, cognitive: 17 }),
			fn({ file: "clean.go", name: "CleanMe", line: 5, cyclomatic: 8, cognitive: 10 }),
			fn({ file: "search.go", name: "leaf1", line: 40, cyclomatic: 6, cognitive: 3 }),
			fn({ file: "search.go", name: "leaf2", line: 50, cyclomatic: 6, cognitive: 3 }),
			fn({ file: "search.go", name: "leaf3", line: 60, cyclomatic: 6, cognitive: 3 }),
		],
	});
	const diff = diffReports(base, after);
	const residual = diff.added_rule_findings.filter(f => f.rule === "residual-touched-hotspot");
	assert.equal(residual.length, 1);
	assert.equal(residual[0].symbol, "RunSearch");
	assert.match(residual[0].message, /cyc 18->12, cog 26->17/);

	const gateFindings = evaluateGateDelta("pkg", diff);
	assert.ok(gateFindings.some(f => f.details?.some(d => d.includes("[89%] residual-touched-hotspot"))));

	const highConf = extractHighConfidenceAdvisories([{ pkg: "pkg", diff }]);
	assert.ok(highConf.some(a => a.score === 89 && a.key === "residual-touched-hotspot|RunSearch"));

	const guardLines = guardAdvisories(base, after);
	assert.ok(guardLines.some(l => l.includes("[89%] residual-touched-hotspot")));
	assert.ok(guardLines.some(l => l.includes("slicing-warning:") && l.includes("+8") && l.includes("-8")));
});

test("iter15-leaf-count-anti-slicing-hard-block", () => {
	const makeLeaf = (i: number): RuleFinding => ({
		file: "a.go",
		line: 10 + i,
		rule: "single-caller-leaf",
		severity: "commit-hint",
		symbol: `leaf${i}`,
		message: `leaf${i} has 1 caller`,
		value: 1,
	});
	const makeBase = () => report({
		functions: [fn({ file: "a.go", name: "Big", line: 1, cyclomatic: 20, cognitive: 60 })],
	});
	const makeAfter = (extraCyc: number, leaves: number) => report({
		functions: [fn({ file: "a.go", name: "Big", line: 1, cyclomatic: 20 + extraCyc, cognitive: 20 })],
		ruleFindings: Array.from({ length: leaves }, (_, i) => makeLeaf(i + 1)),
	});

	// totalCog = -40 (hardMax = 20), totalCyc = +12 (<= hardMax, > 10), 5 leaves -> universal slicing hard block.
	const blocked = evaluateCombinedRefactorDelta([{ pkg: "pkg", diff: diffReports(makeBase(), makeAfter(12, 5)) }]);
	assert.equal(blocked.length, 1);
	assert.equal(blocked[0].severity, "universal");
	assert.equal(blocked[0].category, "slicing");
	assert.match(blocked[0].message, /5 new single-caller leaf helpers/);

	// 4 leaves with +12 cyc -> allowed.
	const fourLeaves = evaluateCombinedRefactorDelta([{ pkg: "pkg", diff: diffReports(makeBase(), makeAfter(12, 4)) }]);
	assert.equal(fourLeaves.length, 0);

	// 5 leaves with +10 cyc -> allowed.
	const tenCyc = evaluateCombinedRefactorDelta([{ pkg: "pkg", diff: diffReports(makeBase(), makeAfter(10, 5)) }]);
	assert.equal(tenCyc.length, 0);
});

test("iter15-findHardcodedPathInText-matches-tilde-and-user-paths-only", () => {
	const flagged = [
		'dir = "~/.config/foo"',
		"export PATH=~/go/bin",
		'root: "~/repos/app"',
		'home = "/Users/alice/work"',
		'data = "/home/bob/data"',
		'win = "C:\\Users\\alice\\work"',
		'tmp = "/private/var/folders/ab/cd/T/x"',
		'ptmp = "/private/tmp/cache"',
	];
	for (const line of flagged) {
		assert.ok(findHardcodedPathInText(line) !== null, `expected match for: ${line}`);
	}
	const clean = [
		'if raw.startsWith("~/") {}',
		'doc = "uses ~/... placeholder"',
		'tmpl = "~/${APP_DIR}"',
		'hint = "~/<dir>"',
		'brew = "/home/linuxbrew/.linuxbrew/bin"',
		'ok = "$HOME/.config/foo"',
	];
	for (const line of clean) {
		assert.equal(findHardcodedPathInText(line), null, `expected clean for: ${line}`);
	}
});

test("iter15-new-struct-sprawl-and-cross-file-similar-function-scoring", () => {
	const base = report({
		functions: [fn({ file: "main.go", name: "BigA", line: 1, cyclomatic: 18, cognitive: 40 })],
	});
	// 1 shared multi-file struct (like Opus sourceBuilder) -> 0 sprawl findings.
	const cleanShared = report({
		functions: [
			fn({ file: "main.go", name: "BigA", line: 1, cyclomatic: 8, cognitive: 10 }),
			fn({ file: "builder.go", name: "(*sourceBuilder).build", line: 10, cyclomatic: 4, cognitive: 5 }),
			fn({ file: "injected.go", name: "(*sourceBuilder).apply", line: 10, cyclomatic: 3, cognitive: 4 }),
		],
	});
	assert.equal(diffReports(base, cleanShared).added_rule_findings.some(f => f.rule === "new-struct-sprawl"), false);

	// 4 existing exported structs gaining unexported helper methods -> 0 sprawl findings.
	const baseExported = report({
		functions: [
			fn({ file: "a.go", name: "MainSearch.Run", line: 1, cyclomatic: 18, cognitive: 40, exported: true }),
			fn({ file: "b.go", name: "InjectedSearch.Run", line: 1, cyclomatic: 5, cognitive: 8, exported: true }),
			fn({ file: "c.go", name: "SourceClient.Fetch", line: 1, cyclomatic: 4, cognitive: 5, exported: true }),
			fn({ file: "d.go", name: "ResultMapper.Map", line: 1, cyclomatic: 4, cognitive: 5, exported: true }),
		],
	});
	const afterExportedWithPrivateHelpers = report({
		functions: [
			fn({ file: "a.go", name: "MainSearch.Run", line: 1, cyclomatic: 6, cognitive: 8, exported: true }),
			fn({ file: "a.go", name: "MainSearch.postInputs", line: 20, cyclomatic: 3, cognitive: 4, exported: false }),
			fn({ file: "b.go", name: "InjectedSearch.Run", line: 1, cyclomatic: 4, cognitive: 5, exported: true }),
			fn({ file: "b.go", name: "InjectedSearch.searchSource", line: 20, cyclomatic: 3, cognitive: 4, exported: false }),
			fn({ file: "c.go", name: "SourceClient.Fetch", line: 1, cyclomatic: 4, cognitive: 5, exported: true }),
			fn({ file: "c.go", name: "SourceClient.headers", line: 20, cyclomatic: 2, cognitive: 2, exported: false }),
			fn({ file: "d.go", name: "ResultMapper.Map", line: 1, cyclomatic: 4, cognitive: 5, exported: true }),
			fn({ file: "d.go", name: "ResultMapper.trim", line: 20, cyclomatic: 2, cognitive: 2, exported: false }),
		],
	});
	assert.equal(
		diffReports(baseExported, afterExportedWithPrivateHelpers).added_rule_findings.some(f => f.rule === "new-struct-sprawl"),
		false,
	);

	// 4+ new private structs with >=2 single-file during refactor -> [89%] new-struct-sprawl error.
	const sprawled = report({
		functions: [
			fn({ file: "main.go", name: "BigA", line: 1, cyclomatic: 8, cognitive: 10 }),
			fn({ file: "main.go", name: "(*mainBuild).source", line: 20, cyclomatic: 3, cognitive: 3 }),
			fn({ file: "injected.go", name: "(*injectedBuild).source", line: 20, cyclomatic: 3, cognitive: 3 }),
		],
		singleUse: [{ file: "main.go", line: 5, name: "mainQuery", refs: 1 }],
		ruleFindings: [{
			file: "setup.go",
			line: 8,
			rule: "type-lifetime",
			severity: "advisory",
			symbol: "sourceOverrides",
			value: 3,
			message: "unexported 0-method struct sourceOverrides (4 fields) is only returned by 1 helper and unpacked by callers",
		}],
	});
	const delta = diffReports(base, sprawled);
	const sprawl = delta.added_rule_findings.find(f => f.rule === "new-struct-sprawl");
	assert.ok(sprawl, "expected new-struct-sprawl finding");
	assert.equal(sprawl!.severity, "error");
	assert.equal(scoreRuleFinding(sprawl!), 89);
	assert.ok(guardViolations(base, sprawled, false).some(l => l.includes("[89%] new-struct-sprawl")));

	// Same-package cross-file similar-function scores 83%, while same-file and cross-package stay 78%.
	const crossSim: RuleFinding = {
		file: "injection.go",
		line: 12,
		rule: "dup-code",
		source: "astcheck:dup-code:similar-function",
		severity: "advisory",
		message: "duplicated function logic: a (injection.go) and b (rules.go) share 3-gram jaccard=0.45",
		spanA: { file: "injection.go", startLine: 12, endLine: 30 },
		spanB: { file: "rules.go", startLine: 8, endLine: 25 },
	};
	const sameSim: RuleFinding = { ...crossSim, spanB: { file: "injection.go", startLine: 40, endLine: 55 } };
	const crossPkgSim: RuleFinding = {
		...crossSim,
		spanA: { file: "schema/httprequest/configuration.go", startLine: 26, endLine: 45 },
		spanB: { file: "validator/injection.go", startLine: 80, endLine: 100 },
	};
	assert.equal(scoreRuleFinding(crossSim), 83);
	assert.equal(scoreRuleFinding(sameSim), 78);
	assert.equal(scoreRuleFinding(crossPkgSim), 78);

	// Newly added unexported/private functions across Go, Python, TS, and Bash promote mode-param from advisory to error.
	const baseMode = report({
		functions: [fn({ file: "old.go", name: "existingHelper", line: 5, exported: false })],
		ruleFindings: [],
	});
	const curMode = report({
		functions: [
			fn({ file: "old.go", name: "existingHelper", line: 5, exported: false }),
			fn({ file: "deploy.sh", name: "_run_step", line: 10, exported: false }),
		],
		ruleFindings: [
			{ file: "old.go", line: 5, rule: "mode-param", severity: "advisory", symbol: "existingHelper", message: "existing" },
			{ file: "deploy.sh", line: 10, rule: "mode-param", severity: "advisory", symbol: "_run_step", message: "new bash helper" },
			{ file: "deploy.sh", line: 18, rule: "wide-return-tuple", severity: "advisory", symbol: "_build_plan", message: "wide tuple" },
		],
	});
	const modeDiff = diffReports(baseMode, curMode);
	assert.equal(modeDiff.added_rule_findings.find(f => f.symbol === "_run_step")?.severity, "error");
	assert.equal(scoreRuleFinding(modeDiff.added_rule_findings.find(f => f.rule === "wide-return-tuple")!), 85);
});

test("parallel-method-structs-and-adaptive-topology-rules", () => {
	const base = report({
		prodTypes: [{ file: "main.go", line: 5, name: "MainSearch", exported: true, fields: 6, methods: ["Run"] }],
		functions: [fn({ file: "main.go", name: "MainSearch.Run", line: 10, cyclomatic: 18, cognitive: 36, exported: true })],
	});
	const parallelAfter = report({
		prodTypes: [
			{ file: "main.go", line: 5, name: "MainSearch", exported: true, fields: 6, methods: ["Run"] },
			{ file: "main.go", line: 30, name: "mainSourceScope", exported: false, fields: 5, methods: ["build", "recommend", "search"] },
			{ file: "injected.go", line: 25, name: "injectedSourceScope", exported: false, fields: 5, methods: ["build", "recommend", "search"] },
		],
		functions: [
			fn({ file: "main.go", name: "MainSearch.Run", line: 10, cyclomatic: 6, cognitive: 8, exported: true }),
			fn({ file: "main.go", name: "(*mainSourceScope).build", line: 40, cyclomatic: 3, cognitive: 4 }),
			fn({ file: "injected.go", name: "(*injectedSourceScope).build", line: 35, cyclomatic: 3, cognitive: 4 }),
		],
		ruleFindings: [
			{
				file: "injected.go",
				line: 25,
				rule: "dup-code",
				source: "astcheck:dup-code:similar-struct",
				severity: "advisory",
				symbol: "pair:mainSourceScope|injectedSourceScope",
				message: "similar structs mainSourceScope and injectedSourceScope",
			},
		],
	});
	const delta = diffReports(base, parallelAfter);
	const par = delta.added_rule_findings.find(f => f.rule === "parallel-method-structs");
	assert.ok(par, "expected parallel-method-structs error");
	assert.equal(par!.severity, "error");
	assert.equal(scoreRuleFinding(par!), 91);
	assert.equal(
		delta.added_rule_findings.some(f => f.source?.endsWith(":similar-struct")),
		false,
		"parallel-method-structs should supersede redundant similar-struct on same pair",
	);
	assert.ok(guardViolations(base, parallelAfter, false).some(v => v.includes("[91%] parallel-method-structs")));

	// Low-hotspot unit (<= 3 hotspots) adding 2 unexported structs + status bool triggers adaptive sprawl and two-phase-slice advisories.
	const lowHotspotAfter = report({
		prodTypes: [
			{ file: "main.go", line: 5, name: "MainSearch", exported: true, fields: 6, methods: ["Run"] },
			{ file: "validator.go", line: 20, name: "checkScope", exported: false, fields: 4, methods: ["run"] },
			{ file: "validator.go", line: 50, name: "matchOutcome", exported: false, fields: 3, methods: [], statusFields: ["Found"] },
		],
		functions: [fn({ file: "main.go", name: "MainSearch.Run", line: 10, cyclomatic: 7, cognitive: 10, exported: true })],
	});
	const lowDelta = diffReports(base, lowHotspotAfter);
	assert.ok(lowDelta.added_rule_findings.some(f => f.rule === "new-struct-sprawl" && f.severity === "advisory"));
	assert.ok(lowDelta.added_rule_findings.some(f => f.rule === "two-phase-slice" && f.symbol === "matchOutcome"));

	// Reduced legacy func below 15/15 is silent; struct-field-bloat blocks >=+3 field growth on exported same-file domain structs while skipping unexported/Options/other-file types.
	const bloatCheckBase = report({
		prodTypes: [
			{ file: "main.go", line: 5, name: "MainSearch", exported: true, fields: 6, methods: ["Run"] },
			{ file: "main.go", line: 15, name: "SearchOptions", exported: true, fields: 4, methods: [] },
			{ file: "main.go", line: 25, name: "scopeState", exported: false, fields: 3, methods: ["step"] },
		],
		functions: [fn({ file: "main.go", name: "MainSearch.Run", line: 10, cyclomatic: 18, cognitive: 36, exported: true })],
	});
	const bloatCheckAfter = report({
		prodTypes: [
			{ file: "main.go", line: 5, name: "MainSearch", exported: true, fields: 9, methods: ["Run"] },
			{ file: "other.go", line: 5, name: "MainSearch", exported: true, fields: 12, methods: [] },
			{ file: "main.go", line: 15, name: "SearchOptions", exported: true, fields: 10, methods: [] },
			{ file: "main.go", line: 25, name: "scopeState", exported: false, fields: 9, methods: ["step"] },
		],
		functions: [fn({ file: "main.go", name: "MainSearch.Run", line: 10, cyclomatic: 12, cognitive: 13, exported: true })],
	});
	const bloatDelta = diffReports(bloatCheckBase, bloatCheckAfter);
	assert.equal(bloatDelta.added_rule_findings.some(f => f.rule === "residual-touched-hotspot"), false);
	const bloatHits = bloatDelta.added_rule_findings.filter(f => f.rule === "struct-field-bloat");
	assert.equal(bloatHits.length, 1);
	assert.equal(bloatHits[0].file, "main.go");
	assert.equal(bloatHits[0].symbol, "MainSearch");
	assert.equal(bloatHits[0].severity, "error");
	assert.equal(scoreRuleFinding(bloatHits[0]), 89);
});

test("stateful-rule-tension-precedence-resolver-rewrites-conflicting-prescriptions", () => {
	const base = report({
		prodTypes: [],
		functions: [
			fn({ file: "a.go", name: "BigEntry", line: 1, cyclomatic: 22, cognitive: 42, exported: true }),
		],
	});
	const after = report({
		prodTypes: [
			{ file: "setup.go", line: 12, name: "sourceBuilder", exported: false, fields: 6, methods: ["build", "recommend"] },
		],
		functions: [
			fn({ file: "a.go", name: "BigEntry", line: 1, cyclomatic: 12, cognitive: 18, exported: true }),
			fn({ file: "b.go", name: "wideStep", line: 30, cyclomatic: 4, cognitive: 5, paramCount: 7, exported: false }),
		],
		ruleFindings: [
			{
				file: "b.go",
				line: 30,
				rule: "wide-return-tuple",
				source: "astcheck:wide-return-tuple",
				severity: "advisory",
				symbol: "wideStep",
				value: 4,
				message: "unexported wideStep returns 4 positional values (3 non-error); prefer cohesive methods on a shared scope struct",
			},
		],
	});
	const tightTopology = {
		baseHotspots: 5,
		slicingBudget: { cycDelta: 17, cogDelta: -24, hotspotDelta: -1, hardMax: 18, softMax: 10 },
	};
	const violations = guardViolations(base, after, false, tightTopology);
	assert.ok(
		violations.some(v => v.includes("attach a cohesive method to shared sourceBuilder (setup.go:12)") && v.includes("do NOT mint a parallel per-file struct")),
		`expected params>6 to point at existing sourceBuilder, got ${JSON.stringify(violations)}`,
	);
	const advisories = guardAdvisories(base, after, { topology: tightTopology });
	assert.ok(
		advisories.some(a => a.includes("wide-return-tuple") && a.includes("shared sourceBuilder (setup.go:12)")),
		`expected wide-return-tuple to point at sourceBuilder, got ${JSON.stringify(advisories)}`,
	);
	assert.ok(
		advisories.some(a => a.includes("[74%] residual-touched-hotspot") && a.includes("do NOT extract 1-caller leaf helpers")),
		`expected tight-budget residual-touched-hotspot rewrite, got ${JSON.stringify(advisories)}`,
	);
});

test("parallel-twin-methods-scoped-python-tuple-and-hotspot-dup-hint", () => {
	// Setup
	const base = report({
		prodTypes: [],
		functions: [fn({ file: "main.go", name: "Run", line: 1, cyclomatic: 20, cognitive: 40, exported: true })],
	});
	const twinAfter = report({
		prodTypes: [
			{
				file: "builder.go",
				line: 10,
				name: "sourceBuilder",
				exported: false,
				fields: 5,
				methods: [
					"recommendMain",
					"recommendInjected",
					"externalProviderMain",
					"externalProviderInjected",
					"searchMain",
					"searchInjected",
				],
			},
			{
				file: "codec.go",
				line: 40,
				name: "wireCodec",
				exported: false,
				fields: 2,
				methods: ["encodeHeader", "decodeHeader", "encodeBody", "decodeBody"],
			},
		],
		functions: [
			fn({ file: "main.go", name: "Run", line: 1, cyclomatic: 12, cognitive: 18, exported: true }),
		],
		ruleFindings: [
			{
				file: "main.go",
				line: 5,
				rule: "dup-code",
				source: "astcheck:dup-code:similar-function",
				severity: "advisory",
				symbol: "pair:Run|RunPeer",
				message: "duplicated logic",
				spanA: { file: "main.go", startLine: 5, endLine: 20 },
				spanB: { file: "injected.go", startLine: 14, endLine: 30 },
			},
		],
	});

	// Action
	const twinDelta = diffReports(base, twinAfter);
	const twinHits = twinDelta.added_rule_findings.filter(f => f.rule === "parallel-twin-methods");
	const hotspotAdv = guardAdvisories(base, twinAfter, {
		topology: {
			baseHotspots: 2,
			slicingBudget: { cycDelta: 9, cogDelta: -22, hotspotDelta: 0, hardMax: 10, softMax: 6 },
		},
	});

	const pyBase = report({ prodTypes: [], functions: [] });
	const pyAfter = report({
		prodTypes: [{ file: "evaluate.py", line: 70, name: "_CoveragePartition", exported: false, fields: 4, methods: ["ratio"] }],
		functions: [],
		ruleFindings: [
			{
				file: "analyze.py",
				line: 186,
				rule: "wide-return-tuple",
				source: "pycheck:wide-return-tuple",
				severity: "advisory",
				symbol: "_derive_coverage_ratios",
				value: 4,
				message: "unexported _derive_coverage_ratios returns 4 positional values",
			},
		],
	});
	const pyAdv = guardAdvisories(pyBase, pyAfter);

	// Assert
	assert.equal(twinHits.length, 1, "sourceBuilder flags twin *Main/*Injected methods while encode/decode inverse pair is exempt");
	assert.equal(twinHits[0]!.severity, "error");
	assert.equal(scoreRuleFinding(twinHits[0]!), 89);
	assert.match(twinHits[0]!.message, /recommend, search/);
	assert.ok(
		hotspotAdv.some(a => a.includes("residual-touched-hotspot") && a.includes("starting with duplicated block at injected.go:14")),
		`expected hotspot hint to cite paired duplicate span, got ${JSON.stringify(hotspotAdv)}`,
	);
	assert.equal(
		pyAdv.some(a => a.includes("_CoveragePartition")),
		false,
		`single-file Python private class in evaluate.py must not leak into analyze.py: ${JSON.stringify(pyAdv)}`,
	);
});

test("iter43-body-modified-incomplete-hotspot-surviving-receiver-and-ts-cross-file-isolation", () => {
	// Setup
	const base = report({
		functions: [
			fn({ file: "svc.go", name: "UntouchedShifted", line: 10, lines: 45, cyclomatic: 16, cognitive: 22, exported: true }),
			fn({ file: "svc.go", name: "UnreducedHot", line: 60, lines: 50, cyclomatic: 17, cognitive: 21, exported: true }),
			fn({ file: "svc.go", name: "SevereResidual", line: 120, lines: 70, cyclomatic: 25, cognitive: 40, exported: true }),
			fn({ file: "svc.go", name: "algoliaRetrievalTask", line: 200, lines: 30, cyclomatic: 8, cognitive: 18, exported: false }),
		],
		ruleFindings: [
			{
				file: "svc.go",
				line: 200,
				rule: "redundant-receiver-param",
				source: "astcheck:redundant-receiver-param",
				severity: "error",
				symbol: "algoliaRetrievalTask:index",
				message: "algoliaRetrievalTask passes s.index alongside receiver s",
				value: 1,
			},
		],
	});
	const after = report({
		functions: [
			// Pure line-number shift from top-of-file import edits: body metrics unchanged -> must NOT trigger.
			fn({ file: "svc.go", name: "UntouchedShifted", line: 22, lines: 45, cyclomatic: 16, cognitive: 22, exported: true }),
			// Body modified (lines 50->46) with zero complexity reduction -> hard error.
			fn({ file: "svc.go", name: "UnreducedHot", line: 72, lines: 46, cyclomatic: 17, cognitive: 21, exported: true }),
			// Body reduced 25/40 -> 14/21 (still cyc>=14 & cog>=20) -> hard error.
			fn({ file: "svc.go", name: "SevereResidual", line: 130, lines: 52, cyclomatic: 14, cognitive: 21, exported: true }),
			// Body reduced 8/18 -> 5/9, but redundant-receiver-param survived -> retained error.
			fn({ file: "svc.go", name: "algoliaRetrievalTask", line: 190, lines: 22, cyclomatic: 5, cognitive: 9, exported: false }),
			fn({ file: "svc.go", name: "validateInjectionSourceConfigs", line: 230, lines: 14, cyclomatic: 4, cognitive: 4, exported: false }),
		],
		ruleFindings: [
			{
				file: "svc.go",
				line: 190,
				rule: "redundant-receiver-param",
				source: "astcheck:redundant-receiver-param",
				severity: "error",
				symbol: "algoliaRetrievalTask:index",
				message: "algoliaRetrievalTask passes s.index alongside receiver s",
				value: 1,
			},
			{
				file: "svc.go",
				line: 235,
				rule: "eager-error-arg",
				source: "astcheck:eager-error-arg",
				severity: "commit-hint",
				symbol: "validateInjectionSourceConfigs",
				message: "fmt.Errorf allocated eagerly inside loop",
				value: 1,
			},
		],
	});

	const tsBase = report({ prodTypes: [], functions: [] });
	const tsAfter = report({
		prodTypes: [
			{ file: "quality-gate.ts", line: 1980, name: "PendingCommitCheck", exported: false, fields: 5, methods: ["evaluate"] },
			{ file: "other.ts", line: 10, name: "PendingCommitCheck", exported: false, fields: 5, methods: [] },
		],
		functions: [],
		ruleFindings: [
			{
				file: "coverage-gate.ts",
				line: 120,
				rule: "wide-return-tuple",
				source: "tscheck:wide-return-tuple",
				severity: "advisory",
				symbol: "partitionDiff",
				value: 4,
				message: "unexported partitionDiff returns 4 positional values",
			},
		],
	});

	// Action
	const delta = diffReports(base, after);
	const tsAdv = guardAdvisories(tsBase, tsAfter);

	// Assert
	const hotspots = delta.added_rule_findings.filter(f => f.rule === "residual-touched-hotspot");
	assert.deepEqual(
		hotspots.map(f => `${f.symbol}:${f.severity}`),
		["UnreducedHot:error", "SevereResidual:error"],
	);
	const receivers = delta.added_rule_findings.filter(f => f.rule === "redundant-receiver-param");
	assert.equal(receivers.length, 1);
	assert.equal(receivers[0]!.severity, "error");
	const eager = delta.added_rule_findings.filter(f => f.rule === "eager-error-arg");
	assert.equal(eager.length, 1);
	assert.equal(eager[0]!.severity, "advisory");
	assert.equal(scoreRuleFinding(eager[0]!), 84);
	assert.equal(
		tsAdv.some(a => a.includes("PendingCommitCheck")),
		false,
		`non-Go private class in quality-gate.ts must never be suggested for coverage-gate.ts: ${JSON.stringify(tsAdv)}`,
	);
});

test("diff-reports-emits-test-pinned-dead-code-legacy-compat-shim-and-fallback-provenance", () => {
	// Setup
	const base = report({
		symbolRefs: [
			{
				file: "plan.go",
				line: 10,
				name: "oldHelper",
				kind: "func",
				exported: false,
				prodRefs: 2,
				testRefs: 1,
				completeness: "exact",
			},
			{
				file: "plan.go",
				line: 20,
				name: "BuildLegacy",
				kind: "func",
				exported: true,
				prodRefs: 1,
				testRefs: 1,
				completeness: "open",
			},
		],
		functions: [
			fn({ file: "plan.go", name: "buildInternal", line: 30, lines: 12, cognitive: 4, cyclomatic: 3, exported: false }),
			fn({ file: "plan.go", name: "BuildPublic", line: 50, lines: 10, cognitive: 3, cyclomatic: 2, exported: true }),
			fn({ file: "plan.go", name: "legacyFetch", line: 80, lines: 8, cognitive: 2, cyclomatic: 2, exported: false }),
		],
	});
	const after = report({
		symbolRefs: [
			{
				file: "plan.go",
				line: 10,
				name: "oldHelper",
				kind: "func",
				exported: false,
				prodRefs: 0,
				testRefs: 2,
				completeness: "exact",
				testRefSite: "plan_test.go:42",
			},
			{
				file: "plan.go",
				line: 20,
				name: "BuildLegacy",
				kind: "func",
				exported: true,
				prodRefs: 0,
				testRefs: 1,
				completeness: "open",
				testRefSite: "plan_test.go:55",
			},
		],
		functions: [
			fn({
				file: "plan.go",
				name: "buildInternal",
				line: 30,
				lines: 3,
				cognitive: 0,
				cyclomatic: 1,
				exported: false,
				delegatesTo: { target: "buildInternalV2", injectsDefaults: true },
			}),
			fn({
				file: "plan.go",
				name: "BuildPublic",
				line: 50,
				lines: 3,
				cognitive: 0,
				cyclomatic: 1,
				exported: true,
				delegatesTo: { target: "BuildPublicV2", injectsDefaults: true },
			}),
			fn({ file: "plan.go", name: "buildInternalV2", line: 35, lines: 10, cognitive: 3, cyclomatic: 2, exported: false }),
			fn({ file: "plan.go", name: "BuildPublicV2", line: 55, lines: 9, cognitive: 2, cyclomatic: 2, exported: true }),
			fn({ file: "plan.go", name: "newFetch", line: 90, lines: 8, cognitive: 2, cyclomatic: 2, exported: false }),
			fn({ file: "plan.go", name: "legacyFetch", line: 80, lines: 8, cognitive: 2, cyclomatic: 2, exported: false }),
		],
		ruleFindings: [
			{
				file: "plan.go",
				line: 92,
				rule: "fallback-error-catch",
				source: "astcheck:fallback:error-catch",
				severity: "advisory",
				symbol: "newFetch->legacyFetch",
				message: "catches error and falls back to legacyFetch",
			},
			{
				file: "plan.go",
				line: 95,
				rule: "fallback-dual-field",
				source: "astcheck:fallback:dual-field",
				severity: "advisory",
				symbol: "newFetch:newFetch->legacyFetch",
				message: "falls back across two fields",
			},
		],
	});

	// Action
	const delta = diffReports(base, after);

	// Assert
	const dead = delta.added_rule_findings.filter(f => f.rule === "test-pinned-dead-code");
	assert.equal(dead.length, 2);
	const exactDead = dead.find(f => f.symbol === "oldHelper")!;
	const openDead = dead.find(f => f.symbol === "BuildLegacy")!;
	assert.equal(exactDead.severity, "error");
	assert.equal(scoreRuleFinding(exactDead), 90);
	assert.match(exactDead.message, /plan_test\.go:42/);
	assert.equal(openDead.severity, "advisory");
	assert.equal(scoreRuleFinding(openDead), 88);

	const shims = delta.added_rule_findings.filter(f => f.rule === "legacy-compat-shim");
	assert.equal(shims.length, 2);
	const privShim = shims.find(f => f.symbol === "buildInternal")!;
	const pubShim = shims.find(f => f.symbol === "BuildPublic")!;
	assert.equal(privShim.severity, "error");
	assert.equal(scoreRuleFinding(privShim), 89);
	assert.equal(pubShim.severity, "advisory");
	assert.equal(scoreRuleFinding(pubShim), 87);

	const errCatch = delta.added_rule_findings.find(f => f.rule === "fallback-error-catch")!;
	const dualField = delta.added_rule_findings.find(f => f.rule === "fallback-dual-field")!;
	assert.match(errCatch.message, /\[provenance: primary=NEW secondary=HEAD\]/);
	assert.match(dualField.message, /\[provenance: primary=NEW secondary=HEAD\]/);
	assert.equal(scoreRuleFinding(errCatch), 86);
	assert.equal(scoreRuleFinding(dualField), 86);
	assert.equal(
		scoreRuleFinding({ file: "a.go", line: 1, rule: "dead-param-fallback", message: "default", severity: "advisory" }),
		85,
	);
	assert.equal(
		scoreRuleFinding({ file: "a.go", line: 1, rule: "untouched-named-hotspot", message: "hotspot", severity: "error" }),
		90,
	);
});
