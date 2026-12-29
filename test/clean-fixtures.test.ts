import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runCommand } from "./quality-test-support.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const checks = (summary: Record<string, number | undefined>): void => {
	assert.equal(summary.passThroughCount ?? summary.pass_through_count ?? 0, 0);
	assert.equal(summary.singleUseCount ?? summary.single_use_struct_count ?? 0, 0);
	assert.equal(summary.spacedSubtestCount ?? summary.spaced_subtest_count ?? 0, 0);
	assert.equal(summary.suppressionCount ?? summary.nolint_count ?? 0, 0);
	assert.equal(summary.testSkipCount ?? summary.test_skip_count ?? 0, 0);
	assert.equal(summary.deadPrivateCount ?? summary.dead_private_count ?? 0, 0);
	assert.equal(summary.hotspotCount ?? summary.hotspot_count ?? 0, 0);
};

const reportType = (result: { stdout: string }): Record<string, unknown> => {
	const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
	const summary = (parsed.summary ?? parsed) as Record<string, number | undefined>;
	return { ...parsed, summary };
};

function helper(): { root: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "quality-clean-"));
	return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("Go Python and TypeScript clean fixtures produce no blocking categories", () => {
	// Setup
	const { root, cleanup } = helper();
	try {
		const goDir = join(root, "go");
		const pyDir = join(root, "py");
		const tsDir = join(root, "ts");
		mkdirSync(goDir);
		mkdirSync(pyDir);
		mkdirSync(tsDir);
		writeFileSync(join(goDir, "clean.go"), "package clean\n\nfunc Add(a, b int) int { return a + b }\n", "utf8");
		writeFileSync(join(pyDir, "clean.py"), "def add(a: int, b: int) -> int:\n    return a + b\n", "utf8");
		writeFileSync(join(tsDir, "clean.ts"), "export function add(a: number, b: number): number { return a + b; }\n", "utf8");

		// Action
		const go = runCommand(root, "astcheck", ["-dir", goDir, "-shallow"]);
		const py = runCommand(repoRoot, "python3", ["tools/pycheck/pycheck.py", "-dir", pyDir]);
		const ts = runCommand(repoRoot, "node", ["tools/tscheck/tscheck.js", "-dir", tsDir]);

		// Assert
		assert.equal(go.code, 0);
		assert.equal(py.code, 0);
		assert.equal(ts.code, 0);
		const goReport = reportType(go);
		const pyReport = reportType(py);
		const tsReport = reportType(ts);
		checks(goReport.summary as Record<string, number | undefined>);
		checks(pyReport.summary as Record<string, number | undefined>);
		checks(tsReport.summary as Record<string, number | undefined>);
	} finally {
		cleanup();
	}
});
