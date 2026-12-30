import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { diffReports, guardAdvisories, guardViolations, makeQualityReport, shouldBlock } from "../omp/.omp/agent/hooks/lib/quality.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PYCHECK = join(ROOT, "tools", "pycheck", "pycheck.py");
const TSCHECK = join(ROOT, "tools", "tscheck", "tscheck.js");

interface Finding {
	rule: string;
	file: string;
	line: number;
	severity?: string;
	message: string;
}

function runPycheck(files: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "pycheck-design-"));
	try {
		for (const [name, src] of Object.entries(files)) {
			writeFileSync(join(dir, name), src, "utf8");
		}
		const out = execFileSync("python3", [PYCHECK, "-dir", dir], { encoding: "utf8" });
		return JSON.parse(out) as { ruleFindings: Finding[] };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function runTscheck(files: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "tscheck-design-"));
	try {
		for (const [name, src] of Object.entries(files)) {
			writeFileSync(join(dir, name), src, "utf8");
		}
		const out = execFileSync("node", [TSCHECK, "-dir", dir, "-shallow"], { encoding: "utf8" });
		return JSON.parse(out) as { ruleFindings: Finding[] };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("pycheck detects bound self mode-param, kwonly mode-param, eager-error-arg, and 3-zone type-lifetime", () => {
	const positive = runPycheck({
		"mod.py": `from typing import Protocol

class _SingleProto(Protocol):
    def fetch(self) -> int: ...

class _RealImpl:
    def fetch(self) -> int:
        return 1

class _AmberBag:
    f1: int; f2: int; f3: int; f4: int; f5: int; f6: int; f7: int; f8: int; f9: int

class _Svc:
    def _bound(self, x: str, only_id: bool) -> int:
        if only_id:
            return 1
        return 0
    def _kwflag(self, x: str, *, strict: bool) -> int:
        if strict:
            return 1
        return 0
    def run(self, k: str) -> int:
        self._bound(k, True)
        return self._kwflag(k, strict=True)

def _handle_err(err: Exception) -> Exception:
    return err

def entry() -> Exception:
    return _handle_err(ValueError("eager"))
`,
	});
	const pairs = positive.ruleFindings.map(f => `${f.rule}:${f.severity ?? "error"}`).sort();
	assert.deepEqual(pairs, [
		"eager-error-arg:commit-hint",
		"mode-param:error",
		"mode-param:error",
		"type-lifetime:advisory",
		"type-lifetime:advisory",
	]);

	// Negative fixture: forwarded public bool + Protocol with 3 impls (above amber) + small class.
	const negative = runPycheck({
		"mod.py": `from typing import Protocol

class _Fetcher(Protocol):
    def fetch(self) -> int: ...

class _RealA:
    def fetch(self) -> int: return 1

class _RealB:
    def fetch(self) -> int: return 2

def _check(ignore_limits: bool) -> int:
    if ignore_limits:
        return 1
    return 0

def validate(ignore_limits: bool) -> int:
    return _check(ignore_limits)
`,
		"test_mod.py": `class _Fake:
    def fetch(self) -> int: return 3
`,
	});
	assert.deepEqual(negative.ruleFindings, []);
});

test("tscheck detects mode-param, eager-error-arg, 3-zone type-lifetime, and counts object-literal impls", () => {
	const positive = runTscheck({
		"mod.ts": `interface SingleIface {
	fetch(): number;
}
const onlyImpl = { fetch: () => 1 };
type AmberBag = {
	f1: number; f2: number; f3: number; f4: number; f5: number;
	f6: number; f7: number; f8: number; f9: number;
};
function checkMode(k: string, onlyId: boolean): number {
	if (onlyId) return 1;
	return 0;
}
function handleErr(err: Error): Error {
	return err;
}
export function run(kind: string): number {
	const flag = kind === "a";
	handleErr(new Error("eager"));
	return checkMode(kind, flag) + onlyImpl.fetch();
}
`,
	});
	const pairs = positive.ruleFindings.map(f => `${f.rule}:${f.severity ?? "error"}`).sort();
	assert.deepEqual(pairs, [
		"eager-error-arg:commit-hint",
		"mode-param:error",
		"type-lifetime:advisory",
		"type-lifetime:advisory",
	]);

	// Negative fixture: interface with 3 impls (1 class + 2 object literals across prod/test) + forwarded exported boolean.
	const negative = runTscheck({
		"mod.ts": `interface Fetcher {
	fetch(): number;
}
class RealA implements Fetcher { fetch(): number { return 1; } }
const realB = { fetch: () => 2 };
function checkItems(ignoreLimits: boolean): number {
	if (ignoreLimits) return 1;
	return 0;
}
export function validate(ignoreLimits: boolean): number {
	return checkItems(ignoreLimits) + realB.fetch() + new RealA().fetch();
}
`,
		"mod.test.ts": `const fake = { fetch() { return 3; } };`,
	});
	assert.deepEqual(negative.ruleFindings, []);
});

test("3-zone contract: advisory never blocks in refactor mode and improving legacy struct (20->18) never blocks", () => {
	assert.equal(
		shouldBlock("refactor", [{ pkg: "pkg/a", severity: "advisory", message: "near limit" }]),
		false,
	);
	const before = makeQualityReport({
		productionLines: 50,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [{ file: "a.go", line: 1, rule: "type-lifetime", message: "20 fields", severity: "error", symbol: "legacy", value: 20 }],
	});
	const afterImproved = makeQualityReport({
		productionLines: 48,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [{ file: "a.go", line: 1, rule: "type-lifetime", message: "18 fields", severity: "error", symbol: "legacy", value: 18 }],
	});
	assert.deepEqual(diffReports(before, afterImproved).added_rule_findings, []);

	// commit-hint rules stay silent at edit time (both guardViolations and guardAdvisories).
	const hintOnly = makeQualityReport({
		productionLines: 50,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [{ file: "a.go", line: 5, rule: "eager-error-arg", message: "hint", severity: "commit-hint" }],
	});
	assert.deepEqual(guardViolations(null, hintOnly, false), []);
	assert.deepEqual(guardAdvisories(null, hintOnly, false), []);
});
