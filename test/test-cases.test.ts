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
	assert.deepEqual(diff.edited, ["TestValidate", "rejects-empty-key"]);
	assert.match(formatTestCaseDiff(diff) ?? "", /removed \(1\): handles-nil-source; edited \(2\): TestValidate, rejects-empty-key/);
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
