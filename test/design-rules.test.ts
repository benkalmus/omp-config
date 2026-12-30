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
	severity?: "error" | "advisory" | "commit-hint";
	message: string;
	symbol?: string;
	value?: number;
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

def _check_present(val: object | None, err: Exception) -> Exception | None:
    if val is not None:
        return None
    return err

def entry(val: object | None) -> Exception | None:
    return _check_present(val, ValueError("eager"))
`,
	});
	const pairs = positive.ruleFindings.filter(f => f.rule !== "single-caller-leaf").map(f => `${f.rule}:${f.severity ?? "error"}`).sort();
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

def validate_alt(ignore_limits: bool) -> int:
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
function checkPresent(val: unknown, err: Error): Error | null {
	if (val) return null;
	return err;
}
export function run(kind: string): number {
	const flag = kind === "a";
	checkPresent(kind, new Error("eager"));
	return checkMode(kind, flag) + onlyImpl.fetch();
}
`,
	});
	const pairs = positive.ruleFindings.filter(f => f.rule !== "single-caller-leaf").map(f => `${f.rule}:${f.severity ?? "error"}`).sort();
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
export function validateAlt(ignoreLimits: boolean): number {
	return checkItems(ignoreLimits);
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

	// large-string-literal: shifted => none, shrunk (800->650) => none, grown (800->950) => flagged.
	const strBefore = makeQualityReport({
		productionLines: 50,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [{ file: "a.go", line: 10, rule: "large-string-literal", message: "20 lines / 800 chars", severity: "error", symbol: "Bad#1", value: 800 }],
	});
	const strShiftedOrShrunk = makeQualityReport({
		productionLines: 55,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [{ file: "a.go", line: 18, rule: "large-string-literal", message: "15 lines / 650 chars", severity: "error", symbol: "Bad#1", value: 650 }],
	});
	const strGrown = makeQualityReport({
		productionLines: 55,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [{ file: "a.go", line: 18, rule: "large-string-literal", message: "25 lines / 950 chars", severity: "error", symbol: "Bad#1", value: 950 }],
	});
	assert.deepEqual(diffReports(strBefore, strShiftedOrShrunk).added_rule_findings, []);
	assert.equal(diffReports(strBefore, strGrown).added_rule_findings.length, 1);

	// Multi-literal under same owner: deleting smaller [700, 900] -> [900] must not read as growth.
	const multiBefore = makeQualityReport({
		productionLines: 50,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [
			{ file: "a.go", line: 10, rule: "large-string-literal", message: "700c", severity: "error", symbol: "Run", value: 700 },
			{ file: "a.go", line: 30, rule: "large-string-literal", message: "900c", severity: "error", symbol: "Run", value: 900 },
		],
	});
	const multiAfter = makeQualityReport({
		productionLines: 40,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [
			{ file: "a.go", line: 10, rule: "large-string-literal", message: "900c", severity: "error", symbol: "Run", value: 900 },
		],
	});
	assert.deepEqual(diffReports(multiBefore, multiAfter).added_rule_findings, []);

	// Adding a larger literal under the same owner must flag only the new 1000c literal, not untouched 900c/700c.
	const multiAdded = makeQualityReport({
		productionLines: 60,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings: [
			{ file: "a.go", line: 10, rule: "large-string-literal", message: "700c", severity: "error", symbol: "Run", value: 700 },
			{ file: "a.go", line: 30, rule: "large-string-literal", message: "900c", severity: "error", symbol: "Run", value: 900 },
			{ file: "a.go", line: 50, rule: "large-string-literal", message: "1000c", severity: "error", symbol: "Run", value: 1000 },
		],
	});
	assert.deepEqual(
		diffReports(multiBefore, multiAdded).added_rule_findings.map(f => f.value),
		[1000],
	);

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

test("pycheck parity: large-string-literal (+25% test limits, docstring exempt), redundant-receiver-param, single-caller-leaf, single-use-global", () => {
	const row = `${"x".repeat(55)}\n`;
	const elevenLines = row.repeat(10) + "end";
	const thirteenLines = row.repeat(12) + "end";
	const shortMulti = "k: v\n".repeat(12) + "end";
	const rep = runPycheck({
		"mod.py": [
			`"""${thirteenLines}"""`,
			`_single = 42`,
			`def _tiny(x: int) -> int:`,
			`    return x + 1`,
			`def public_caller(x: int) -> int:`,
			`    return _tiny(x) + _single`,
			`class Service:`,
			`    cfg: str`,
			`    def _set_cfg(self, cfg: str) -> None:`,
			`        self.cfg = cfg`,
			`    def _run(self, cfg: str) -> str:`,
			`        return cfg`,
			`BAD_STR = """${elevenLines}"""`,
			`NAME = "v"`,
			`BAD_FSTR = f"""${`${"y".repeat(55)}{NAME}\n`.repeat(10)}end"""`,
			`OK_SHORT = """${shortMulti}"""`,
		].join("\n"),
		"test_mod.py": [
			`WARN_TEST = """${elevenLines}"""`,
			`BAD_TEST = """${thirteenLines}"""`,
		].join("\n"),
		"gen.py": `# Code generated by tool. DO NOT EDIT.\nGEN = """${thirteenLines}"""\n`,
	});
	const rules = rep.ruleFindings.map((f) => `${f.file}:${f.rule}:${f.severity}`).sort();
	assert.deepEqual(rules, [
		"mod.py:large-string-literal:error",
		"mod.py:large-string-literal:error",
		"mod.py:redundant-receiver-param:error",
		"mod.py:single-caller-leaf:commit-hint",
		"mod.py:single-use-global:advisory",
		"test_mod.py:large-string-literal:advisory",
		"test_mod.py:large-string-literal:error",
	]);
});

test("tscheck parity: large-string-literal (+25% test limits, generated exempt), redundant-receiver-param, single-caller-leaf, single-use-global", () => {
	const row = `${"x".repeat(55)}\\n`;
	const elevenLines = row.repeat(10) + "end";
	const thirteenLines = row.repeat(12) + "end";
	const shortMulti = "k: v\\n".repeat(12) + "end";
	const rep = runTscheck({
		"mod.ts": [
			`let single = 42;`,
			`function tiny(x: number): number { return x + 1; }`,
			`export function pub(x: number): number { return tiny(x) + single; }`,
			`export class Svc {`,
			`  cfg: string = "";`,
			`  private setCfg(cfg: string): void { this.cfg = cfg; }`,
			`  private run(cfg: string): string { return cfg; }`,
			`}`,
			`export const BAD = "${elevenLines}";`,
			`export const OK_SHORT = "${shortMulti}";`,
		].join("\n"),
		"mod.test.ts": [
			`const WARN_T = "${elevenLines}";`,
			`const BAD_T = "${thirteenLines}";`,
		].join("\n"),
		"gen.ts": `// Code generated by tool. DO NOT EDIT.\nexport const G = "${thirteenLines}";\n`,
	});
	const rules = rep.ruleFindings.map((f) => `${f.file}:${f.rule}:${f.severity}`).sort();
	assert.deepEqual(rules, [
		"mod.test.ts:large-string-literal:advisory",
		"mod.test.ts:large-string-literal:error",
		"mod.ts:large-string-literal:error",
		"mod.ts:redundant-receiver-param:error",
		"mod.ts:single-caller-leaf:commit-hint",
		"mod.ts:single-use-global:advisory",
	]);
});

test("large-string-literal symbol is edit-stable when inserting a short string ahead of a legacy oversized literal", () => {
	const pyRow = `${"x".repeat(55)}\n`;
	const pyBig = pyRow.repeat(11) + "end";
	const pyBefore = runPycheck({
		"mod.py": `def render() -> str:\n    return """${pyBig}"""\n`,
	});
	const pyAfter = runPycheck({
		"mod.py": `def render() -> str:\n    tag = "new-short"\n    return tag + """${pyBig}"""\n`,
	});
	assert.equal(pyBefore.ruleFindings[0]?.symbol, "render");
	assert.equal(pyBefore.ruleFindings[0]?.value, pyBig.length);
	const wrap = (ruleFindings: Finding[]) => makeQualityReport({
		productionLines: 20, functions: [], singleUse: [], spacedSubtests: [], suppressions: [], testSkips: [], deadPrivate: [], ruleFindings,
	});
	assert.deepEqual(diffReports(wrap(pyBefore.ruleFindings), wrap(pyAfter.ruleFindings)).added_rule_findings, []);

	const tsRow = `${"x".repeat(55)}\\n`;
	const tsBig = tsRow.repeat(11) + "end";
	const tsBefore = runTscheck({
		"mod.ts": `export function render(): string {\n  return "${tsBig}";\n}\n`,
	});
	const tsAfter = runTscheck({
		"mod.ts": `export function render(): string {\n  const tag = "new-short";\n  return tag + "${tsBig}";\n}\n`,
	});
	assert.equal(tsBefore.ruleFindings[0]?.symbol, "render");
	assert.ok((tsBefore.ruleFindings[0]?.value ?? 0) > 500);
	assert.deepEqual(diffReports(wrap(tsBefore.ruleFindings), wrap(tsAfter.ruleFindings)).added_rule_findings, []);
});
