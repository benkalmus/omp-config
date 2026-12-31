import assert from "node:assert/strict";
import test from "node:test";
import { diffTestCases, extractTestCases, formatTestCaseDiff } from "../omp/.omp/agent/hooks/lib/test-cases.ts";

test("detects removed and edited Go table-driven test rows and top-level tests", () => {
	const before = `package a
import "testing"
func TestValidate(t *testing.T) {
	tests := []struct {
		name string
		in   int
		want int
	}{
		{
			name: "handles-nil-source",
			in:   0,
			want: 1,
		},
		{
			name: "rejects-empty-key",
			in:   2,
			want: 3,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) { _ = tc })
	}
}
`;
	const after = `package a
import "testing"
func TestValidate(t *testing.T) {
	tests := []struct {
		name string
		in   int
		want int
	}{
		{
			name: "rejects-empty-key",
			in:   2,
			want: 99,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) { _ = tc })
	}
}
`;
	const diff = diffTestCases(extractTestCases("a_test.go", before), extractTestCases("a_test.go", after));
	assert.deepEqual(diff.removed, ["handles-nil-source"]);
	assert.deepEqual(diff.edited, ["rejects-empty-key"]);
	assert.match(formatTestCaseDiff(diff) ?? "", /removed \(1\): handles-nil-source; edited \(1\): rejects-empty-key/);

	// Quote-aware comment stripping preserves URLs inside string literals.
	const urlBefore = `package a\nimport "testing"\nfunc TestURL(t *testing.T) { got := "https://a.com/x"; _ = got }\n`;
	const urlAfter = `package a\nimport "testing"\nfunc TestURL(t *testing.T) { got := "https://a.com/y"; _ = got }\n`;
	assert.deepEqual(
		diffTestCases(extractTestCases("u_test.go", urlBefore), extractTestCases("u_test.go", urlAfter)).edited,
		["TestURL"],
	);
});

test("detects removed and edited Python tests and parametrize ids", () => {
	const before = `import pytest

@pytest.mark.parametrize("x", [1, 2], ids=["valid-a", "drops-failure"])
def test_parse(x):
    assert x > 0

def test_legacy():
    assert True
`;
	const after = `import pytest

@pytest.mark.parametrize("x", [1], ids=["valid-a"])
def test_parse(x):
    assert x >= 0
`;
	const diff = diffTestCases(extractTestCases("test_parse.py", before), extractTestCases("test_parse.py", after));
	assert.deepEqual(diff.removed, ["param:drops-failure", "test_legacy"]);
	assert.deepEqual(diff.edited, ["param:valid-a", "test_parse"]);
});

test("detects removed and edited TS tests and ignores cross-file moves when combined", () => {
	const fileA = `test("keeps-contract", () => { assert.equal(1, 1); });\ntest("drops-me", () => { assert.equal(2, 2); });\n`;
	const fileB = `test("keeps-contract", () => { assert.equal(1, 1); });\n`;
	// Moved "keeps-contract" from fileA to fileB -> only "drops-me" is removed across the commit.
	const diff = diffTestCases(extractTestCases("a.test.ts", fileA), extractTestCases("b.test.ts", fileB));
	assert.deepEqual(diff.removed, ["drops-me"]);
	assert.deepEqual(diff.edited, []);
});

test("handles duplicate test names, comment apostrophes, and TS names containing apostrophes", () => {
	// Duplicate method names in two Python classes: dropping one must be reported as removed.
	const pyBefore = `class TestA:\n    def test_run(self):\n        assert 1 == 1\n\nclass TestB:\n    def test_run(self):\n        assert 2 == 2\n`;
	const pyAfter = `class TestA:\n    def test_run(self):\n        assert 1 == 1\n`;
	const pyDiff = diffTestCases(extractTestCases("test_dup.py", pyBefore), extractTestCases("test_dup.py", pyAfter));
	assert.deepEqual(pyDiff.removed, ["test_run"]);
	assert.deepEqual(pyDiff.edited, []);

	// Comment apostrophe in TestFirst must not bleed into TestSecond.
	const goBefore = `package a\nfunc TestFirst(t *testing.T) {\n\t// don't break here\n\t_ = 1\n}\nfunc TestSecond(t *testing.T) {\n\t_ = 2\n}\n`;
	const goAfter = `package a\nfunc TestFirst(t *testing.T) {\n\t// don't break here\n\t_ = 1\n}\nfunc TestSecond(t *testing.T) {\n\t_ = 99\n}\n`;
	const goDiff = diffTestCases(extractTestCases("a_test.go", goBefore), extractTestCases("a_test.go", goAfter));
	assert.deepEqual(goDiff.removed, []);
	assert.deepEqual(goDiff.edited, ["TestSecond"]);

	// TS test name with apostrophe inside double quotes.
	const tsBefore = `test("doesn't drop errors", () => { assert.equal(1, 1); });\n`;
	const tsAfter = ``;
	const tsDiff = diffTestCases(extractTestCases("a.test.ts", tsBefore), extractTestCases("a.test.ts", tsAfter));
	assert.deepEqual(tsDiff.removed, ["doesn't drop errors"]);
});

test("detects body-only edits in Python multi-line signatures and TS destructured or options-object tests", () => {
	const pyBefore = `def test_multiline(\n    client,\n    fixture,\n) -> None:\n    assert client.ok(fixture)\n`;
	const pyAfter = `def test_multiline(\n    client,\n    fixture,\n) -> None:\n    assert True\n`;
	const pyDiff = diffTestCases(extractTestCases("test_ml.py", pyBefore), extractTestCases("test_ml.py", pyAfter));
	assert.deepEqual(pyDiff.edited, ["test_multiline"]);

	const tsBefore = [
		`test("destructured", async ({ page }) => { assert.equal(await page.title(), "A"); });`,
		`test("options-obj", { timeout: 5000 }, () => { assert.equal(1, 1); });`,
	].join("\n");
	const tsAfter = [
		`test("destructured", async ({ page }) => { assert.equal(await page.title(), "B"); });`,
		`test("options-obj", { timeout: 5000 }, () => { assert.equal(1, 2); });`,
	].join("\n");
	const tsDiff = diffTestCases(extractTestCases("a.test.ts", tsBefore), extractTestCases("a.test.ts", tsAfter));
	assert.deepEqual(tsDiff.edited, ["destructured", "options-obj"]);
});

test("handles Python trailing-comment headers and TS regex literals with escaped parens", () => {
	const pyBefore = `def test_a():  # trailing comment\n    assert 1 == 1\n\ndef test_b():\n    assert 2 == 2\n`;
	const pyAfter = `def test_a():  # trailing comment\n    assert 1 == 1\n\ndef test_b():\n    assert 2 == 3\n`;
	const pyDiff = diffTestCases(extractTestCases("test_c.py", pyBefore), extractTestCases("test_c.py", pyAfter));
	assert.deepEqual(pyDiff.edited, ["test_b"]);

	const tsBefore = `test("regex-paren", () => { assert.match(x, /foo\\(/); });\ntest("second", () => { assert.equal(1, 1); });\n`;
	const tsAfter = `test("regex-paren", () => { assert.match(x, /foo\\(/); });\ntest("second", () => { assert.equal(1, 2); });\n`;
	const tsDiff = diffTestCases(extractTestCases("r.test.ts", tsBefore), extractTestCases("r.test.ts", tsAfter));
	assert.deepEqual(tsDiff.edited, ["second"]);
});

test("detects-removed-and-edited-bats-and-shell-test-cases", () => {
	const batsBefore = [
		`@test "keeps-quoted-case" {`,
		`  # don't close } in comment`,
		`  run echo ok`,
		`  [ "$status" -eq 0 ]`,
		`}`,
		`@test 'drops-single-quoted' {`,
		`  run false`,
		`}`,
		`@test "edits-body" {`,
		`  run echo before`,
		`}`,
	].join("\n");
	const batsAfter = [
		`@test "keeps-quoted-case" {`,
		`  # updated comment only`,
		`  run echo ok`,
		`  [ "$status" -eq 0 ]`,
		`}`,
		`@test "edits-body" {`,
		`  run echo after`,
		`}`,
	].join("\n");
	const batsDiff = diffTestCases(
		extractTestCases("suite.bats", batsBefore),
		extractTestCases("suite.bats", batsAfter),
	);
	assert.deepEqual(batsDiff.removed, ["drops-single-quoted"]);
	assert.deepEqual(batsDiff.edited, ["edits-body"]);

	const shBefore = [
		`test_keep() {`,
		`  local n=\${#arr[@]}`,
		`  [ "$n" -eq 1 ]`,
		`}`,
		`function test_drop {`,
		`  echo bye`,
		`}`,
		`function test_edit() {`,
		`  echo old`,
		`}`,
	].join("\n");
	const shAfter = [
		`test_keep() {`,
		`  local n=\${#arr[@]}`,
		`  [ "$n" -eq 1 ]`,
		`}`,
		`function test_edit() {`,
		`  echo new`,
		`}`,
	].join("\n");
	const shDiff = diffTestCases(
		extractTestCases("deploy_test.sh", shBefore),
		extractTestCases("deploy_test.sh", shAfter),
	);
	assert.deepEqual(shDiff.removed, ["test_drop"]);
	assert.deepEqual(shDiff.edited, ["test_edit"]);

	const mjsBefore = `it("handles-mjs", () => { assert.equal(1, 1); });\n`;
	const mjsAfter = `it("handles-mjs", () => { assert.equal(1, 2); });\n`;
	assert.deepEqual(
		diffTestCases(extractTestCases("a.test.mjs", mjsBefore), extractTestCases("a.test.mjs", mjsAfter)).edited,
		["handles-mjs"],
	);
});
