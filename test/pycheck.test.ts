import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runCommand, writeRepoFile } from "./quality-test-support.ts";

const SCRIPT = realpathSync(
	join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "pycheck", "pycheck.py"),
);

function runPycheck(root: string, extra: string[] = []) {
	return runCommand(root, "python3", [SCRIPT, "-dir", root, ...extra]);
}

const MODULE_SOURCE = `class _OnlyOnce:
    value: str
    other: int


def uses(bag: _OnlyOnce) -> int:
    return bag.other


def _forward(x):
    return helper(x)


def helper(x):
    if x and x:
        return 1
    for i in range(x):
        if i:
            pass
    return 0


def runner():
    return _forward(1)


def _unused():
    return 1


def public_many(a, b, c, d, e, f, g):
    return a  # noqa: E501
`;

const TEST_SOURCE = `import pytest


@pytest.mark.skip(reason="later")
def test_skipped():
    pytest.skip("nope")


@pytest.mark.parametrize("x", [1], ids=["two words"])
def test_param(x):
    assert x


class Case:
    def test_sub(self):
        with self.subTest("two words"):
            pass
`;

function fixtureDir(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pycheck-fixture-")));
	writeRepoFile(root, "module.py", MODULE_SOURCE);
	writeRepoFile(root, "test_module.py", TEST_SOURCE);
	return root;
}

test("reports production function metrics, single-use classes, and private dead code", () => {
	const root = fixtureDir();
	try {
		const res = runPycheck(root);
		assert.equal(res.code, 0, res.stderr);
		const report = JSON.parse(res.stdout);
		const names = report.functions.map((fn: { name: string }) => fn.name);
		assert.deepEqual(names, ["uses", "_forward", "helper", "runner", "_unused", "public_many"]);

		const helper = report.functions.find((fn: { name: string }) => fn.name === "helper");
		assert.equal(helper.cyclomatic, 5);
		assert.equal(helper.cognitive, 5);

		const forward = report.functions.find((fn: { name: string }) => fn.name === "_forward");
		assert.equal(forward.passThrough, true);
		const runner = report.functions.find((fn: { name: string }) => fn.name === "runner");
		assert.equal(runner.passThrough, false);

		const publicMany = report.functions.find((fn: { name: string }) => fn.name === "public_many");
		assert.equal(publicMany.paramCount, 7);
		assert.equal(publicMany.exported, true);

		assert.deepEqual(report.singleUse, [
			{ file: "module.py", line: 1, name: "_OnlyOnce", refs: 1 },
		]);
		assert.deepEqual(report.deadPrivate, [
			{ file: "module.py", line: 27, name: "_unused" },
		]);
		assert.deepEqual(report.suppressions, [
			{ file: "module.py", line: 32, text: "# noqa: E501", source: "pycheck:noqa" },
		]);
		assert.equal(report.summary.funcCount, 6);
		assert.equal(report.summary.passThroughCount, 1);
		assert.equal(report.summary.singleUseCount, 1);
		assert.equal(report.summary.deadPrivateCount, 1);
		assert.equal(report.testSkips.length, 2);
		assert.equal(report.spacedSubtests.length, 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("reports test skips and spaced pytest ids from test files", () => {
	const root = fixtureDir();
	try {
		const res = runPycheck(root);
		const report = JSON.parse(res.stdout);
		assert.deepEqual(
			report.testSkips.map((hit: { text: string }) => hit.text),
			["pytest.mark.skip", "pytest.skip()"],
		);
		assert.deepEqual(
			report.spacedSubtests.map((hit: { name: string }) => hit.name),
			["two words", "two words"],
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("file filter restricts reported findings to one file", () => {
	const root = fixtureDir();
	try {
		const res = runPycheck(root, ["-file", "module.py"]);
		assert.equal(res.code, 0, res.stderr);
		const report = JSON.parse(res.stdout);
		assert.equal(report.functions.every((fn: { file: string }) => fn.file === "module.py"), true);
		assert.equal(report.testSkips.length, 0);
		assert.equal(report.spacedSubtests.length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("empty directories report zero metrics and missing filters fail", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pycheck-empty-")));
	try {
		const empty = runPycheck(root);
		assert.equal(empty.code, 0, empty.stderr);
		const report = JSON.parse(empty.stdout);
		assert.equal(report.summary.funcCount, 0);
		assert.equal(report.summary.productionLines, 0);

		const missing = runPycheck(root, ["-file", "missing.py"]);
		assert.notEqual(missing.code, 0);
		assert.match(missing.stderr, /matched no Python files/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
