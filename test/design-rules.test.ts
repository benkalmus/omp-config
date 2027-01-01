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
	source?: string;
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
    base: int = 1
    def _bound(self, x: str, only_id: bool) -> int:
        if only_id:
            return self.base
        return 0
    def _kwflag(self, x: str, *, strict: bool) -> int:
        if strict:
            return self.base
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
	if (checkPresent(kind, new Error("eager"))) return -1;
	return checkMode(kind, true) + checkMode(kind, false) + onlyImpl.fetch();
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
	assert.deepEqual(guardAdvisories(null, hintOnly), []);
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
			`    def set_cfg(self, cfg: str) -> str:`,
			`        self.cfg = cfg`,
			`        return self._run(self.cfg)`,
			`    def check_cfg(self) -> str:`,
			`        return self._run(self.cfg)`,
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
			`  private setCfg(cfg: string): string { this.cfg = cfg; return this.run(this.cfg); }`,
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

test("dup-code ratchet: anchor deletion (3->2), file move, and cluster split never block; new pair or growth blocks", () => {
	const wrap = (ruleFindings: Finding[]) => makeQualityReport({
		productionLines: 50, functions: [], singleUse: [], spacedSubtests: [], suppressions: [], testSkips: [], deadPrivate: [], ruleFindings,
	});
	// 3->2 with anchor file deleted (a.go -> b.go) must not block.
	const baseCluster = wrap([{ file: "a.go", line: 10, rule: "dup-code", message: "guard repeated 3x", severity: "advisory", symbol: "guard:.Config()==nil", value: 3 }]);
	const shrunkMoved = wrap([{ file: "b.go", line: 22, rule: "dup-code", message: "guard repeated 2x", severity: "advisory", symbol: "guard:.Config()==nil", value: 2 }]);
	assert.deepEqual(diffReports(baseCluster, shrunkMoved).added_rule_findings, []);

	// Growing cluster 2->3 blocks/flags.
	const grown = wrap([{ file: "b.go", line: 22, rule: "dup-code", message: "guard repeated 3x", severity: "advisory", symbol: "guard:.Config()==nil", value: 4 }]);
	assert.equal(diffReports(baseCluster, grown).added_rule_findings.length, 1);

	// File move of a pair (pkg1/a.go -> pkg2/a.go) must not block; new cross-pkg pair blocks.
	const basePair = wrap([{ file: "pkg1/a.go", line: 5, rule: "dup-code", message: "dup", severity: "error", symbol: "pair:StoreA|StoreB", value: 2 }]);
	const movedPair = wrap([{ file: "pkg2/a.go", line: 9, rule: "dup-code", message: "dup", severity: "error", symbol: "pair:StoreA|StoreB", value: 2 }]);
	assert.deepEqual(diffReports(basePair, movedPair).added_rule_findings, []);
	const addedPair = wrap([
		{ file: "pkg2/a.go", line: 9, rule: "dup-code", message: "dup", severity: "error", symbol: "pair:StoreA|StoreB", value: 2 },
		{ file: "pkg3/c.go", line: 1, rule: "dup-code", message: "dup", severity: "error", symbol: "pair:StoreA|StoreC", value: 2 },
	]);
	assert.deepEqual(diffReports(basePair, addedPair).added_rule_findings.map(f => f.symbol), ["pair:StoreA|StoreC"]);
});

test("pycheck & tscheck dup-code parity: functions, interfaces/Protocols, enums, custom errors, and mocks", () => {
	const pyRep = runPycheck({
		"a.py": [
			"from typing import Protocol",
			"from enum import Enum",
			"class StoreA(Protocol):",
			"    def get(self, k: str) -> str: ...",
			"    def put(self, k: str) -> None: ...",
			"class StoreB(Protocol):",
			"    def get(self, k: str) -> str: ...",
			"    def put(self, k: str) -> None: ...",
			"class ModeA(Enum):",
			"    FAST = 'fast'",
			"    SAFE = 'safe'",
			"class ModeB(Enum):",
			"    FAST = 'fast'",
			"    SAFE = 'safe'",
			"class NotFoundError(Exception):",
			"    code: int",
			"    resource: str",
			"class MissingError(Exception):",
			"    code: int",
			"    resource: str",
		].join("\n"),
		"test_a.py": [
			"class MockStoreA:",
			"    def get(self, k: str) -> str: return k",
			"    def put(self, k: str) -> None: pass",
			"class FakeStoreB:",
			"    def get(self, k: str) -> str: return k",
			"    def put(self, k: str) -> None: pass",
		].join("\n"),
	});
	const pySigs = pyRep.ruleFindings.filter(f => f.rule === "dup-code").map(f => f.symbol).sort();
	assert.deepEqual(pySigs, [
		"pair:FakeStoreB|MockStoreA",
		"pair:MissingError|NotFoundError",
		"pair:ModeA|ModeB",
		"pair:StoreA|StoreB",
	]);

	const tsRep = runTscheck({
		"a.ts": [
			"export interface StoreA { get(k: string): string; put(k: string): void; }",
			"export interface StoreB { get(k: string): string; put(k: string): void; }",
			"export enum ModeA { Fast = 'fast', Safe = 'safe' }",
			"export enum ModeB { Fast = 'fast', Safe = 'safe' }",
			"export class NotFoundError extends Error { code = 404; resource = ''; }",
			"export class MissingError extends Error { code = 404; resource = ''; }",
		].join("\n"),
		"a.test.ts": [
			"class MockStoreA { get(k: string) { return k; } put(k: string) {} }",
			"class FakeStoreB { get(k: string) { return k; } put(k: string) {} }",
		].join("\n"),
	});
	const tsSigs = tsRep.ruleFindings.filter(f => f.rule === "dup-code").map(f => f.symbol).sort();
	assert.deepEqual(tsSigs, [
		"pair:FakeStoreB|MockStoreA",
		"pair:MissingError|NotFoundError",
		"pair:ModeA|ModeB",
		"pair:StoreA|StoreB",
	]);
});

test("dup-code severity ratchet: advisory->error blocks and error->advisory passes", () => {
	const wrap = (ruleFindings: Finding[]) => makeQualityReport({
		productionLines: 50, functions: [], singleUse: [], spacedSubtests: [], suppressions: [], testSkips: [], deadPrivate: [], ruleFindings,
	});
	const advisoryPair = wrap([{ file: "a.go", line: 5, rule: "dup-code", message: "dup", severity: "advisory", symbol: "pair:Alpha|Beta", value: 1 }]);
	const errorPair = wrap([{ file: "a.go", line: 5, rule: "dup-code", message: "dup", severity: "error", symbol: "pair:Alpha|Beta", value: 2 }]);

	assert.equal(diffReports(advisoryPair, errorPair).added_rule_findings.length, 1);
	assert.deepEqual(diffReports(errorPair, advisoryPair).added_rule_findings, []);
});

test("dup-code exact-body catches verbatim short helpers in Python and TS without flagging trivial getters", () => {
	const pyRep = runPycheck({
		"a.py": [
			"def normalize_path(p: str) -> str:",
			"    return p.strip().replace('\\\\', '/').rstrip('/')",
			"def get_nil() -> None:",
			"    return None",
		].join("\n"),
		"b.py": [
			"def clean_path(p: str) -> str:",
			"    # comment ignored by AST unparse",
			"    return p.strip().replace('\\\\', '/').rstrip('/')",
			"def other_nil() -> None:",
			"    return None",
		].join("\n"),
	});
	const pyExact = pyRep.ruleFindings.filter(f => f.rule === "dup-code");
	assert.deepEqual(
		pyExact.map(f => ({ source: f.source, severity: f.severity, symbol: f.symbol, value: f.value })),
		[{ source: "pycheck:dup-code:exact-body", severity: "error", symbol: "pair:clean_path|normalize_path", value: 1 }],
	);

	const tsRep = runTscheck({
		"a.ts": [
			"export function normalizePath(p: string): string {",
			"  return p.trim().replace(/\\\\/g, '/').replace(/\\/+$/, '');",
			"}",
			"export function getNull(): null { return null; }",
		].join("\n"),
		"b.ts": [
			"export function cleanPath(p: string): string {",
			"  // comment stripped by TS printer",
			"  return p.trim().replace(/\\\\/g, '/').replace(/\\/+$/, '');",
			"}",
			"export function otherNull(): null { return null; }",
		].join("\n"),
	});
	const tsExact = tsRep.ruleFindings.filter(f => f.rule === "dup-code");
	assert.deepEqual(
		tsExact.map(f => ({ source: f.source, severity: f.severity, symbol: f.symbol, value: f.value })),
		[{ source: "tscheck:dup-code:exact-body", severity: "error", symbol: "pair:cleanPath|normalizePath", value: 1 }],
	);
});
