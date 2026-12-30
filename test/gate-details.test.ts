import assert from "node:assert/strict";
import test from "node:test";
import {
	diffReports,
	evaluateGateDelta,
	formatFindings,
	guardViolations,
	makeQualityReport,
} from "../omp/.omp/agent/hooks/lib/quality.ts";

function functionMetric(
	name: string,
	file: string,
	cyclomatic: number,
	cognitive: number,
	passThrough = false,
) {
	return {
		file,
		name,
		line: 7,
		cyclomatic,
		cognitive,
		passThrough,
		paramCount: 1,
		exported: false,
		callDepth: 0,
		callees: 0,
		closures: 0,
		maxDepth: 1,
		maxNestingDepth: 1,
	};
}

const emptyReport = () =>
	makeQualityReport({
		productionLines: 0,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [],
	});

test("gate output carries file names for blocking findings in Go Python and TypeScript", () => {
	for (const pkg of ["go", "python", "typescript"]) {
		const report = makeQualityReport({
			productionLines: 4,
			functions: [
				functionMetric("HugeComplexity", `${pkg}/src/unit.${pkg === "go" ? "go" : pkg === "python" ? "py" : "ts"}`, 16, 16),
				functionMetric("OneShot", `${pkg}/src/unit.${pkg === "go" ? "go" : pkg === "python" ? "py" : "ts"}`, 1, 0, true),
			],
			singleUse: [],
			spacedSubtests: [],
			suppressions: [{ file: `${pkg}/src/unit.${pkg === "go" ? "go" : pkg === "python" ? "py" : "ts"}`, line: 8, text: "// nolint", source: `${pkg}:suppress` }],
			testSkips: [],
			deadPrivate: [],
			ruleFindings: [{ file: `${pkg}/src/unit.${pkg === "go" ? "go" : pkg === "python" ? "py" : "ts"}`, line: 9, rule: `${pkg}:rule`, message: "blocked" }],
		});
		const findings = evaluateGateDelta(pkg, diffReports(emptyReport(), report));
		const output = formatFindings(findings);
		assert.match(output, new RegExp(`${pkg}/src/unit`));
		assert.match(output, /HugeComplexity/);
		assert.match(output, /OneShot/);
		assert.match(output, /\/\/ nolint/);
		assert.match(output, /blocked/);
	}
});

test("post edit violations carry file names for all language paths", () => {
	for (const pkg of ["go", "python", "typescript"]) {
		const file = `${pkg}/src/unit.${pkg === "go" ? "go" : pkg === "python" ? "py" : "ts"}`;
		const report = makeQualityReport({
			productionLines: 4,
			functions: [
				functionMetric("PostHotspot", file, 16, 16),
				functionMetric("OneShot", file, 1, 0, true),
			],
			singleUse: [],
			spacedSubtests: [],
			suppressions: [{ file, line: 8, text: "// nolint", source: `${pkg}:suppress` }],
			testSkips: [],
			deadPrivate: [],
			ruleFindings: [{ file, line: 9, rule: `${pkg}:rule`, message: "blocked" }],
		});
		const violations = guardViolations(null, report, false);
		const output = violations.join("\n");
		assert.match(output, new RegExp(`${file}:7`));
		assert.match(output, /PostHotspot/);
		assert.match(output, /OneShot/);
		assert.match(output, /\/\/ nolint/);
		assert.match(output, /blocked/);
	}
});
