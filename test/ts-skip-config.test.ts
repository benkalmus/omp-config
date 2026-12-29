/**
 * Focused test for tscheck test-skip detection with project-configured wrappers.
 * The fixture is copied under a "test/" segment so tscheck treats it as a test file.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "./quality-test-support.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = join(repoRoot, "test", "testdata", "quality", "ts", "skips-config.ts");
const REL = "test/skips-config.ts";

const fixtureSource = readFileSync(fixture, "utf8");
const lineOf = (needle: string): number => fixtureSource.split("\n").findIndex((line) => line.includes(needle)) + 1;

interface SkipHit {
	file: string;
	line: number;
	text: string;
	source: string;
}

function stagedDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tscheck-skips-"));
	mkdirSync(join(dir, "test"));
	copyFileSync(fixture, join(dir, "test", "skips-config.ts"));
	return dir;
}

function runTscheck(dir: string, extra: string[] = []): SkipHit[] {
	const res = runCommand(repoRoot, "node", ["tools/tscheck/tscheck.js", "-dir", dir, ...extra]);
	assert.equal(res.code, 0, `tscheck exited ${res.code}: ${res.stderr || res.stdout}`);
	const report = JSON.parse(res.stdout) as { testSkips: SkipHit[] };
	return report.testSkips;
}

test("without-wrappers-reports-only-recognized-skips", () => {
	// Setup
	const dir = stagedDir();

	// Action
	const hits = runTscheck(dir);

	// Assert
	assert.equal(hits.length, 3);
	for (const hit of hits) {
		assert.equal(hit.file, REL);
		assert.equal(hit.source, "tscheck:test-skip");
	}
	const lines = hits.map((hit) => hit.line).sort((a, b) => a - b);
	assert.deepEqual(lines, [lineOf("test.skip"), lineOf("test.runIf(false)"), lineOf("it.skipIf(true)")]);
	assert.ok(!hits.some((hit) => hit.line === lineOf("stressTest(\"stress case")), "stressTest must not be reported without the flag");
	assert.ok(!hits.some((hit) => hit.line === lineOf("runIf(process.env.CI)")), "dynamic runIf must not be reported");
	assert.ok(!hits.some((hit) => hit.line === lineOf("skipIf(flag)")), "dynamic skipIf must not be reported");
});

test("with-wrappers-reports-custom-skip", () => {
	// Setup
	const dir = stagedDir();

	// Action
	const hits = runTscheck(dir, ["-test-skip-wrappers", "stressTest"]);

	// Assert
	assert.equal(hits.length, 4);
	const custom = hits.filter((hit) => hit.source === "tscheck:custom-skip");
	assert.equal(custom.length, 1);
	assert.equal(custom[0].file, REL);
	assert.equal(custom[0].line, lineOf("stressTest(\"stress case"));
	assert.equal(custom[0].text, "stressTest()");
});

test("conditional-detection-reports-only-static-skips", () => {
	// Setup
	const dir = stagedDir();

	// Action
	const hits = runTscheck(dir);

	// Assert
	const conditional = hits.filter((hit) => hit.text.includes("runIf") || hit.text.includes("skipIf"));
	assert.equal(conditional.length, 2);
	const lines = conditional.map((hit) => hit.line).sort((a, b) => a - b);
	assert.deepEqual(lines, [lineOf("test.runIf(false)"), lineOf("it.skipIf(true)")]);
	for (const hit of conditional) {
		assert.equal(hit.file, REL);
		assert.equal(hit.source, "tscheck:test-skip");
	}
});
