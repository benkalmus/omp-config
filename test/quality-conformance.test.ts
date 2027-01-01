/**
 * Cross-language conformance test for the quality harness.
 * Runs the real analyzer CLIs against the checked-in fixture corpus
 * under test/testdata/quality; nothing is mocked.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { goAdapter } from "../omp/.omp/agent/hooks/lib/adapters/go.ts";
import { pythonAdapter } from "../omp/.omp/agent/hooks/lib/adapters/python.ts";
import { shAdapter } from "../omp/.omp/agent/hooks/lib/adapters/sh.ts";
import { tsAdapter } from "../omp/.omp/agent/hooks/lib/adapters/ts.ts";
import {
	diffReports,
	emptyQualityReport,
	evaluateGateDelta,
	guardAdvisories,
	guardViolations,
} from "../omp/.omp/agent/hooks/lib/quality.ts";
import { parseReferenceConfig } from "../omp/.omp/agent/hooks/lib/reference.ts";
import qualityGate, { formatCommitHints } from "../omp/.omp/agent/hooks/post/quality-gate.ts";
import { initRepo, makePi, runCommand, stageRepoFile, writeRepoFile } from "./quality-test-support.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = (...parts: string[]) => join(repoRoot, "test", "testdata", "quality", ...parts);

interface FunctionMetric {
	name: string;
	cyclomatic: number;
	exported?: boolean;
	passThrough?: boolean;
	pass_through?: boolean;
}

interface NamedHit {
	name?: string;
	text?: string;
	source?: string;
}

interface SummaryCounts {
	passThroughCount: number;
	singleUseCount: number;
	spacedSubtestCount: number;
	suppressionCount: number;
	testSkipCount: number;
	deadPrivateCount: number;
}

interface QualityReport {
	functions: FunctionMetric[];
	summary?: SummaryCounts;
	// Go reports counts at the top level in snake_case.
	pass_through_count?: number;
	single_use_struct_count?: number;
	single_use_structs?: NamedHit[];
	dead_unexported?: NamedHit[];
	spaced_subtests?: NamedHit[];
	nolint_count?: number;
	nolints?: NamedHit[];
	test_skip_count?: number;
	// Python and TS report counts inside summary and hits at the top level.
	singleUse?: NamedHit[];
	deadPrivate?: NamedHit[];
	spacedSubtests?: NamedHit[];
	suppressions?: NamedHit[];
}

function runJson(cmd: string, args: string[]): QualityReport {
	const res = runCommand(repoRoot, cmd, args);
	assert.equal(res.code, 0, `${cmd} exited ${res.code}: ${res.stderr || res.stdout}`);
	try {
		return JSON.parse(res.stdout) as QualityReport;
	} catch (err) {
		assert.fail(`${cmd} did not emit valid JSON: ${(err as Error).message}`);
	}
}

const go = runJson("astcheck", ["-dir", fixtures("go"), "-shallow"]);
const py = runJson("python3", ["tools/pycheck/pycheck.py", "-dir", fixtures("python")]);
const ts = runJson("node", ["tools/tscheck/tscheck.js", "-dir", fixtures("ts")]);

const fn = (report: QualityReport, name: string): FunctionMetric => {
	const hit = report.functions.find((f) => f.name === name);
	assert.ok(hit, `function ${name} not found`);
	return hit;
};
const deadNames = (report: QualityReport): Array<string | undefined> =>
	(report.dead_unexported ?? report.deadPrivate ?? []).map((d) => d.name);
const bagNames = (report: QualityReport): Array<string | undefined> =>
	(report.single_use_structs ?? report.singleUse ?? []).map((s) => s.name);

test("all analyzers return valid JSON with functions", () => {
	for (const report of [go, py, ts]) {
		assert.ok(Array.isArray(report.functions));
		assert.ok(report.functions.length > 0);
	}
});

test("expanded conformance fixtures parse every shared category", () => {
	// Setup

	// Action
	const pyNames = py.functions.map((fn) => fn.name);
	const tsNames = ts.functions.map((fn) => fn.name);

	// Assert
	for (const name of [
		"TernaryGate",
		"TryBranchScore",
		"NestedClosureScore",
		"UseBoundaryBag",
		"UseProtocolBag",
		"UseNestedClass",
		"UseDecoratedBoundaries",
	]) {
		assert.ok(pyNames.includes(name), `missing Python fixture ${name}`);
	}
	for (const name of [
		"TernaryGate",
		"TryBranchScore",
		"NestedClosureScore",
		"UseFrameworkBag",
		"UseMergedDeclaration",
		"LoadReexports",
		"DeclarationEntry",
	]) {
		assert.ok(tsNames.includes(name), `missing TypeScript fixture ${name}`);
	}
});

test("all analyzers find a high-complexity function and a complexity-1 trivial function", () => {
	assert.ok(fn(go, "Classify").cyclomatic > 8, "go Classify");
	assert.ok(fn(py, "Classify").cyclomatic > 8, "py Classify");
	assert.ok(fn(ts, "Classify").cyclomatic > 8, "ts Classify");
	assert.equal(fn(go, "TrivialAdd").cyclomatic, 1);
	assert.equal(fn(py, "TrivialAdd").cyclomatic, 1);
	assert.equal(fn(ts, "TrivialAdd").cyclomatic, 1);
});

test("every fixture exposes at least one exported function", () => {
	assert.ok(go.functions.some((f) => f.exported));
	assert.ok(py.functions.some((f) => f.exported));
	assert.ok(ts.functions.some((f) => f.name === "TrivialAdd"));
});

test("one-call wrapper is a pass-through; two-call wrapper is not (Go and Python)", () => {
	assert.equal(fn(go, "wrapScore").pass_through, true);
	assert.equal(fn(go, "doubleWrapScore").pass_through, false);
	assert.ok((go.pass_through_count ?? 0) >= 1);
	assert.equal(fn(py, "_wrap_score").passThrough, true);
	assert.equal(fn(py, "_double_wrap_score").passThrough, false);
	assert.equal(fn(ts, "wrapScore").passThrough, true);
	assert.equal(fn(ts, "doubleWrapScore").passThrough, false);
	assert.equal(ts.summary?.passThroughCount, 1);
});

test("dead private helper is reported; callback-referenced helper is not", () => {
	assert.deepEqual(deadNames(go), ["deadUnreferenced"]);
	assert.deepEqual(deadNames(py), ["_dead_unreferenced"]);
	assert.deepEqual(deadNames(ts), ["deadUnreferenced"]);
	for (const report of [go, py, ts]) {
		const dead = deadNames(report);
		assert.ok(!dead.includes("callbackReferenced"));
		assert.ok(!dead.includes("_callback_referenced"));
	}
});

test("single-use field-only parameter bag is reported", () => {
	assert.deepEqual(bagNames(go), ["scoreBag"]);
	assert.deepEqual(bagNames(py), ["_Bag"]);
	assert.deepEqual(bagNames(ts), ["_Bag"]);
});

test("record with a method is not flagged as a parameter bag", () => {
	for (const report of [go, py, ts]) {
		assert.ok(!bagNames(report).includes("ScoreLedger"));
	}
});

test("suppression directives are reported with source tags", () => {
	assert.ok((go.nolint_count ?? 0) >= 1);
	assert.ok((go.nolints ?? []).some((n) => (n.text ?? "").includes("nolint")));
	assert.ok((py.summary?.suppressionCount ?? 0) >= 1);
	assert.ok((py.suppressions ?? []).some((s) => String(s.source).startsWith("pycheck:")));
	assert.ok((ts.summary?.suppressionCount ?? 0) >= 1);
	assert.ok((ts.suppressions ?? []).some((s) => String(s.source).startsWith("tscheck:")));
});

test("test skips are reported", () => {
	assert.ok((go.test_skip_count ?? 0) >= 1);
	assert.ok((py.summary?.testSkipCount ?? 0) >= 1);
	assert.ok((ts.summary?.testSkipCount ?? 0) >= 1);
});

test("Python and TypeScript reports include analyzer metadata", () => {
	// Setup

	// Action
	const pySummary = py.summary as unknown as Record<string, unknown>;
	const tsSummary = ts.summary as unknown as Record<string, unknown>;

	// Assert
	assert.equal(typeof pySummary.filesLoaded, "number");
	assert.equal(typeof pySummary.elapsedMs, "number");
	assert.equal(typeof tsSummary.filesLoaded, "number");
	assert.equal(typeof tsSummary.elapsedMs, "number");
});

test("Go spaced t.Run literal names are detected", () => {
	const names = (go.spaced_subtests ?? []).map((s) => s.name ?? "");
	assert.ok(names.some((n) => n.includes(" ")));
});

test("Python spaced parametrize ids are detected", () => {
	const names = (py.spacedSubtests ?? []).map((s) => s.name ?? "");
	assert.ok(names.some((n) => n.includes(" ")));
});


test("adapter.analyze() preserves every supported QualityReport field across Go, Python, and TypeScript", async () => {
	const cases = [
		{ id: "go", adapter: goAdapter, dir: fixtures("go"), expectSpacedSubtests: true },
		{ id: "python", adapter: pythonAdapter, dir: fixtures("python"), expectSpacedSubtests: true },
		// tscheck.js intentionally emits spacedSubtests: [] (JS/TS test runners allow spaces in test names).
		{ id: "typescript", adapter: tsAdapter, dir: fixtures("ts"), expectSpacedSubtests: false },
	];
	for (const tc of cases) {
		const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || tc.dir, "astcheck", args) });
		const report = await tc.adapter.analyze(pi as ExtensionAPI, { unitDir: tc.dir, cwd: tc.dir, shallow: true });
		assert.ok(report.functions.length > 0, `${tc.id}: functions`);
		assert.ok(report.singleUse.length > 0, `${tc.id}: singleUse`);
		assert.ok(report.suppressions.length > 0, `${tc.id}: suppressions`);
		assert.ok(report.testSkips.length > 0, `${tc.id}: testSkips`);
		assert.ok(report.deadPrivate.length > 0, `${tc.id}: deadPrivate`);
		assert.ok(report.ruleFindings.length > 0, `${tc.id}: ruleFindings`);
		if (tc.expectSpacedSubtests) {
			assert.ok(report.spacedSubtests.length > 0, `${tc.id}: spacedSubtests`);
		}
	}
});

test("adapter.analyze() forwards blocking design rules through guardViolations and evaluateGateDelta", async () => {
	const specs = [
		{
			id: "go",
			adapter: goAdapter,
			file: "rules.go",
			src: `package rules
func helper(x string, strict bool) string {
	if strict { return "strict:" + x }
	return "loose:" + x
}
func copyA(v string) string { a := "x:" + v; return a + "!" }
func copyB(v string) string { a := "x:" + v; return a + "!" }
func Exported(v string) string { return helper(v, true) + helper(v, false) + copyA(v) + copyB(v) }
`,
		},
		{
			id: "python",
			adapter: pythonAdapter,
			file: "rules.py",
			src: `def _helper(x: str, strict: bool) -> str:
    if strict:
        return "strict:" + x
    return "loose:" + x
def copy_a(v: str) -> str:
    a = "x:" + v
    return a + "!"
def copy_b(v: str) -> str:
    a = "x:" + v
    return a + "!"
def exported(v: str) -> str:
    return _helper(v, True) + _helper(v, False) + copy_a(v) + copy_b(v)
`,
		},
		{
			id: "typescript",
			adapter: tsAdapter,
			file: "rules.ts",
			src: `function helper(x: string, strict: boolean): string {
	if (strict) return "strict:" + x;
	return "loose:" + x;
}
function copyA(v: string): string { const a = "x:" + v; return a + "!"; }
function copyB(v: string): string { const a = "x:" + v; return a + "!"; }
export function exported(v: string): string {
	return helper(v, true) + helper(v, false) + copyA(v) + copyB(v);
}
`,
		},
	];
	for (const spec of specs) {
		const dir = mkdtempSync(join(tmpdir(), `conformance-${spec.id}-`));
		try {
			writeFileSync(join(dir, spec.file), spec.src, "utf8");
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args) });
			const report = await spec.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
			const rules = new Set(report.ruleFindings.filter(f => f.severity === "error").map(f => f.rule));
			assert.ok(rules.has("mode-param"), `${spec.id}: adapter.analyze missing mode-param`);
			assert.ok(rules.has("dup-code"), `${spec.id}: adapter.analyze missing dup-code`);

			const guard = guardViolations(null, report, false).join("\n");
			assert.match(guard, /mode-param/, `${spec.id}: guardViolations missing mode-param`);
			assert.match(guard, /dup-code/, `${spec.id}: guardViolations missing dup-code`);

			const gate = evaluateGateDelta(spec.id, diffReports(emptyQualityReport(), report));
			const gateText = gate.flatMap(g => [g.message, ...(g.details ?? [])]).join("\n");
			assert.match(gateText, /mode-param/, `${spec.id}: evaluateGateDelta missing mode-param`);
			assert.match(gateText, /dup-code/, `${spec.id}: evaluateGateDelta missing dup-code`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("adapter.analyze() -> diffReports -> evaluateGateDelta keeps single-caller-leaf as non-blocking commit-hint for plain and method callers", async () => {
	const specs = [
		{
			id: "go",
			adapter: goAdapter,
			file: "slice.go",
			plainLeaf: "formatTagged",
			plainCaller: "Process",
			methodLeaf: "formatWorkerTag",
			methodCaller: "Worker.Run",
			before: `package slice
type Worker struct{ Prefix string }
func Process(v string) string {
	if len(v) == 0 {
		return "empty"
	}
	if v[0] == 'x' {
		return "x:" + v
	}
	return "ok:" + v
}
func (w Worker) Run(v string) string {
	if len(v) == 0 {
		return w.Prefix + ":empty"
	}
	if v[0] == 'x' {
		return w.Prefix + ":x:" + v
	}
	return w.Prefix + ":ok:" + v
}
`,
			after: `package slice
type Worker struct{ Prefix string }
func formatTagged(v string) string {
	if v[0] == 'x' {
		return "x:" + v
	}
	return "ok:" + v
}
func Process(v string) string {
	if len(v) == 0 {
		return "empty"
	}
	return formatTagged(v)
}
func formatWorkerTag(prefix, v string) string {
	if v[0] == 'x' {
		return prefix + ":x:" + v
	}
	return prefix + ":ok:" + v
}
func (w Worker) Run(v string) string {
	if len(v) == 0 {
		return w.Prefix + ":empty"
	}
	return formatWorkerTag(w.Prefix, v)
}
`,
		},
		{
			id: "python",
			adapter: pythonAdapter,
			file: "slice_mod.py",
			plainLeaf: "_format_tagged",
			plainCaller: "process",
			methodLeaf: "_format_worker_tag",
			methodCaller: "Worker.run",
			before: `class Worker:
    def __init__(self, prefix: str) -> None:
        self.prefix = prefix

    def run(self, v: str) -> str:
        if not v:
            return self.prefix + ":empty"
        if v.startswith("x"):
            return self.prefix + ":x:" + v
        return self.prefix + ":ok:" + v

def process(v: str) -> str:
    if not v:
        return "empty"
    if v.startswith("x"):
        return "x:" + v
    return "ok:" + v
`,
			after: `def _format_tagged(v: str) -> str:
    if v.startswith("x"):
        return "x:" + v
    return "ok:" + v

def _format_worker_tag(prefix: str, v: str) -> str:
    if v.startswith("x"):
        return prefix + ":x:" + v
    return prefix + ":ok:" + v

class Worker:
    def __init__(self, prefix: str) -> None:
        self.prefix = prefix

    def run(self, v: str) -> str:
        if not v:
            return self.prefix + ":empty"
        return _format_worker_tag(self.prefix, v)

def process(v: str) -> str:
    if not v:
        return "empty"
    return _format_tagged(v)
`,
		},
		{
			id: "typescript",
			adapter: tsAdapter,
			file: "slice.ts",
			plainLeaf: "formatTagged",
			plainCaller: "process",
			methodLeaf: "formatWorkerTag",
			methodCaller: "Worker.run",
			before: `export class Worker {
	prefix: string;
	constructor(prefix: string) { this.prefix = prefix; }
	run(v: string): string {
		if (v.length === 0) {
			return this.prefix + ":empty";
		}
		if (v.startsWith("x")) {
			return this.prefix + ":x:" + v;
		}
		return this.prefix + ":ok:" + v;
	}
}
export function process(v: string): string {
	if (v.length === 0) {
		return "empty";
	}
	if (v.startsWith("x")) {
		return "x:" + v;
	}
	return "ok:" + v;
}
`,
			after: `function formatTagged(v: string): string {
	if (v.startsWith("x")) {
		return "x:" + v;
	}
	return "ok:" + v;
}
function formatWorkerTag(prefix: string, v: string): string {
	if (v.startsWith("x")) {
		return prefix + ":x:" + v;
	}
	return prefix + ":ok:" + v;
}
export class Worker {
	prefix: string;
	constructor(prefix: string) { this.prefix = prefix; }
	run(v: string): string {
		if (v.length === 0) {
			return this.prefix + ":empty";
		}
		return formatWorkerTag(this.prefix, v);
	}
}
export function process(v: string): string {
	if (v.length === 0) {
		return "empty";
	}
	return formatTagged(v);
}
`,
		},
	];

	for (const spec of specs) {
		const dir = mkdtempSync(join(tmpdir(), `conformance-slice-${spec.id}-`));
		try {
			const filePath = join(dir, spec.file);
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args) });
			writeFileSync(filePath, spec.before, "utf8");
			const beforeReport = await spec.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
			writeFileSync(filePath, spec.after, "utf8");
			const afterReport = await spec.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });

			const diff = diffReports(beforeReport, afterReport);
			const leaves = diff.added_rule_findings.filter(f => f.rule === "single-caller-leaf");
			assert.ok(
				leaves.some(f => f.symbol === spec.plainLeaf && f.caller === spec.plainCaller),
				`${spec.id}: missing plain-caller leaf ${spec.plainLeaf} -> ${spec.plainCaller}`,
			);
			assert.ok(
				leaves.some(f => f.symbol === spec.methodLeaf && f.caller === spec.methodCaller),
				`${spec.id}: missing method-caller leaf ${spec.methodLeaf} -> ${spec.methodCaller}`,
			);

			const gate = evaluateGateDelta(spec.id, diff);
			assert.equal(
				gate.some(g => g.severity === "universal" && g.category === "rule"),
				false,
				`${spec.id}: single-caller-leaf commit-hint must not promote to universal gate blocker`,
			);
			const hintText = formatCommitHints([{ pkg: spec.id, diff }]);
			assert.match(hintText, new RegExp(spec.plainLeaf), `${spec.id}: formatCommitHints missing plain-caller leaf`);
			assert.match(hintText, new RegExp(spec.methodLeaf), `${spec.id}: formatCommitHints missing method-caller leaf`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("adapter.analyze() routes advisory and commit-hint findings without leaking commit-hint into guardViolations", async () => {
	const specs = [
		{
			id: "go",
			adapter: goAdapter,
			file: "routing.go",
			src: `package routing
var onlyOnce = "banner"
func formatNote(v string) string {
	return onlyOnce + ":" + v
}
func Exported(v string) string {
	return formatNote(v)
}
`,
		},
		{
			id: "python",
			adapter: pythonAdapter,
			file: "routing.py",
			src: `_only_once = "banner"
def _format_note(v: str) -> str:
    return _only_once + ":" + v
def exported(v: str) -> str:
    return _format_note(v)
`,
		},
		{
			id: "typescript",
			adapter: tsAdapter,
			file: "routing.ts",
			src: `let onlyOnce = "banner";
function formatNote(v: string): string {
	return onlyOnce + ":" + v;
}
export function exported(v: string): string {
	return formatNote(v);
}
`,
		},
	];

	for (const spec of specs) {
		const dir = mkdtempSync(join(tmpdir(), `conformance-routing-${spec.id}-`));
		try {
			writeFileSync(join(dir, spec.file), spec.src, "utf8");
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args) });
			const report = await spec.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
			const diff = diffReports(emptyQualityReport(), report);

			const advisories = diff.added_rule_findings.filter(f => f.severity === "advisory");
			assert.ok(advisories.length > 0, `${spec.id}: expected advisory rule finding`);

			const commitHints = diff.added_rule_findings.filter(f => f.severity === "commit-hint");
			assert.ok(commitHints.length > 0, `${spec.id}: expected commit-hint rule finding`);

			const guardAdv = guardAdvisories(null, report);
			assert.ok(guardAdv.length > 0, `${spec.id}: guardAdvisories missing advisory finding`);

			const guardErr = guardViolations(null, report, false).join("\n");
			for (const hint of commitHints) {
				assert.doesNotMatch(guardErr, new RegExp(hint.rule), `${spec.id}: commit-hint ${hint.rule} leaked into guardViolations`);
			}

			const gate = evaluateGateDelta(spec.id, diff);
			const gateAdv = gate.find(g => g.severity === "advisory" && g.category === "rule-advisory");
			assert.ok(gateAdv, `${spec.id}: evaluateGateDelta missing rule-advisory`);
			assert.equal(
				gate.some(g => g.severity === "universal"),
				false,
				`${spec.id}: commit-hint/advisory should not produce universal gate blockers`,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("adapter.analyze() covers all 10 design rules across Go, Python, and TypeScript at their exact destinations", async () => {
	const canonicalRules = [
		"mode-param",
		"dup-code",
		"type-lifetime",
		"large-string-literal",
		"redundant-receiver-param",
		"eager-error-arg",
		"fragment-file",
		"premature-file-split",
		"redundant-layer-test",
		"duplicate-test-matrix",
	] as const;
	const longLines = Array.from({ length: 13 }, (_, i) => `line-${i}-${"x".repeat(45)}`).join("\n");
	type RuleRow = {
		lang: "go" | "python" | "typescript";
		rule: (typeof canonicalRules)[number];
		expectedSeverity: "error" | "advisory" | "commit-hint";
		files: Record<string, string>;
	};
	const rows: RuleRow[] = [
		// Go
		{ lang: "go", rule: "mode-param", expectedSeverity: "error", files: { "a.go": `package p\nfunc h(x string, m bool) string { if m { return "a"+x }; return x }\nfunc E(x string) string { return h(x, true) + h(x, false) }\n` } },
		{ lang: "go", rule: "dup-code", expectedSeverity: "error", files: { "a.go": `package p\nfunc A(v string) string { s := "k:" + v; return s + "!" }\nfunc B(v string) string { s := "k:" + v; return s + "!" }\n` } },
		{ lang: "go", rule: "type-lifetime", expectedSeverity: "error", files: { "a.go": `package p\ntype wide struct { f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11 int }\nfunc Use(w wide) int { return w.f1 }\n` } },
		{ lang: "go", rule: "large-string-literal", expectedSeverity: "error", files: { "a.go": `package p\nfunc Big() string { return \`${longLines}\` }\n` } },
		{ lang: "go", rule: "redundant-receiver-param", expectedSeverity: "error", files: { "a.go": `package p\ntype Cfg struct { V int }\ntype Svc struct { cfg *Cfg }\nfunc (s *Svc) run(cfg *Cfg) int { return cfg.V + s.cfg.V }\nfunc Call(s *Svc) int { return s.run(s.cfg) }\n` } },
		{ lang: "go", rule: "eager-error-arg", expectedSeverity: "commit-hint", files: { "a.go": `package p\nimport ("errors"; "fmt")\nfunc need(err error, msg string) error { if err != nil { return errors.New(msg) }; return nil }\nfunc E(xs []error) error { for i, e := range xs { if err := need(e, fmt.Sprintf("bad %d", i)); err != nil { return err } }; return nil }\n` } },
		{ lang: "go", rule: "fragment-file", expectedSeverity: "error", files: { "frag.go": `package p\nfunc fragHelper(x int) int { return x + 1 }\n`, "main.go": `package p\nfunc Exported(x int) int { return fragHelper(x) }\n` } },
		{ lang: "go", rule: "premature-file-split", expectedSeverity: "error", files: { "split.go": `package p\nfunc stepA(a, b, c int) int {\n\tif a > 0 { if b > 0 { if c > 0 { return a + b + c } } }\n\tif a < 0 { return -a }\n\treturn 0\n}\nfunc stepB(a, b, c int) int {\n\tif a > 1 { if b > 1 { if c > 1 { return a * b * c } } }\n\tif b < 0 { return -b }\n\treturn 1\n}\n`, "main.go": `package p\nfunc Exported(a, b, c int) int { return stepA(a, b, c) + stepB(a, b, c) }\n` } },
		{ lang: "go", rule: "redundant-layer-test", expectedSeverity: "advisory", files: { "a.go": `package p\nfunc helper(x int) int { if x > 0 { return x * 2 }; return 0 }\nfunc Exported(x int) int { return helper(x) + 1 }\n`, "a_test.go": `package p\nimport "testing"\nfunc TestExported(t *testing.T) { if Exported(2) != 5 { t.Fail() } }\nfunc TestHelper(t *testing.T) { if helper(2) != 4 { t.Fail() } }\n` } },
		{ lang: "go", rule: "duplicate-test-matrix", expectedSeverity: "advisory", files: { "a.go": `package p\nfunc Inner(x int) int { if x > 0 { return x + 1 }; return 0 }\nfunc Outer(x int) int { return Inner(x) * 2 }\n`, "outer_test.go": `package p\nimport "testing"\nfunc TestOuterMatrix(t *testing.T) {\n\tcases := []struct{ name string; in, want int }{{"pos", 1, 4}}\n\tfor _, tc := range cases {\n\t\tt.Run(tc.name, func(t *testing.T) {\n\t\t\tgot := Outer(tc.in)\n\t\t\tif got != tc.want { t.Errorf("got %d want %d", got, tc.want) }\n\t\t})\n\t}\n}\n`, "inner_test.go": `package p\nimport "testing"\nfunc TestInnerMatrix(t *testing.T) {\n\tcases := []struct{ name string; in, want int }{{"pos", 1, 2}}\n\tfor _, tc := range cases {\n\t\tt.Run(tc.name, func(t *testing.T) {\n\t\t\tgot := Inner(tc.in)\n\t\t\tif got != tc.want { t.Errorf("got %d want %d", got, tc.want) }\n\t\t})\n\t}\n}\n` } },
		// Python
		{ lang: "python", rule: "mode-param", expectedSeverity: "error", files: { "a.py": `def _h(x: str, m: bool) -> str:\n    if m:\n        return "a" + x\n    return x\ndef e(x: str) -> str:\n    return _h(x, True) + _h(x, False)\n` } },
		{ lang: "python", rule: "dup-code", expectedSeverity: "error", files: { "a.py": `def a(v: str) -> str:\n    s = "k:" + v\n    return s + "!"\ndef b(v: str) -> str:\n    s = "k:" + v\n    return s + "!"\n` } },
		{ lang: "python", rule: "type-lifetime", expectedSeverity: "error", files: { "a.py": `class _Wide:\n    f1: int; f2: int; f3: int; f4: int; f5: int; f6: int\n    f7: int; f8: int; f9: int; f10: int; f11: int\ndef use(w: _Wide) -> int:\n    return w.f1\n` } },
		{ lang: "python", rule: "large-string-literal", expectedSeverity: "error", files: { "a.py": `def big() -> str:\n    return """${longLines}"""\n` } },
		{ lang: "python", rule: "redundant-receiver-param", expectedSeverity: "error", files: { "a.py": `class Cfg:\n    v: int\nclass Svc:\n    cfg: Cfg\n    def _run(self, cfg: Cfg) -> int:\n        return cfg.v + self.cfg.v\ndef call(s: Svc) -> int:\n    return s._run(s.cfg)\n` } },
		{ lang: "python", rule: "eager-error-arg", expectedSeverity: "commit-hint", files: { "a.py": `def _need(val: object | None, err: Exception) -> Exception | None:\n    if val is not None:\n        return None\n    return err\ndef e(xs: list[object | None]) -> None:\n    for i, v in enumerate(xs):\n        _need(v, ValueError(f"bad {i}"))\n` } },
		{ lang: "python", rule: "fragment-file", expectedSeverity: "error", files: { "_frag.py": `def _frag_helper(x: int) -> int:\n    return x + 1\n`, "main.py": `from _frag import _frag_helper\ndef exported(x: int) -> int:\n    return _frag_helper(x)\n` } },
		{ lang: "python", rule: "premature-file-split", expectedSeverity: "error", files: { "_split.py": `def _step_a(a: int, b: int, c: int) -> int:\n    if a > 0:\n        if b > 0:\n            if c > 0:\n                return a + b + c\n    if a < 0:\n        return -a\n    return 0\ndef _step_b(a: int, b: int, c: int) -> int:\n    if a > 1:\n        if b > 1:\n            if c > 1:\n                return a * b * c\n    if b < 0:\n        return -b\n    return 1\n`, "main.py": `from _split import _step_a, _step_b\ndef exported(a: int, b: int, c: int) -> int:\n    return _step_a(a, b, c) + _step_b(a, b, c)\n` } },
		{ lang: "python", rule: "redundant-layer-test", expectedSeverity: "advisory", files: { "a.py": `def _helper(x: int) -> int:\n    if x > 0:\n        return x * 2\n    return 0\ndef exported(x: int) -> int:\n    return _helper(x) + 1\n`, "test_a.py": `from a import _helper, exported\ndef test_exported() -> None:\n    assert exported(2) == 5\ndef test_helper() -> None:\n    assert _helper(2) == 4\n` } },
		{ lang: "python", rule: "duplicate-test-matrix", expectedSeverity: "advisory", files: { "a.py": `def inner(x: int) -> int:\n    if x > 0:\n        return x + 1\n    return 0\ndef outer(x: int) -> int:\n    return inner(x) * 2\n`, "test_a.py": `from a import inner, outer\ndef test_outer_matrix() -> None:\n    cases = [(1, 4), (0, 0), (-1, 0)]\n    for x, want in cases:\n        got = outer(x)\n        if got != want:\n            raise AssertionError(f"{got} != {want}")\ndef test_inner_matrix() -> None:\n    cases = [(1, 2), (0, 0), (-1, 0)]\n    for x, want in cases:\n        got = inner(x)\n        if got != want:\n            raise AssertionError(f"{got} != {want}")\n` } },
		// TypeScript
		{ lang: "typescript", rule: "mode-param", expectedSeverity: "error", files: { "a.ts": `function h(x: string, m: boolean): string { if (m) return "a"+x; return x; }\nexport function e(x: string): string { return h(x, true) + h(x, false); }\n` } },
		{ lang: "typescript", rule: "dup-code", expectedSeverity: "error", files: { "a.ts": `export function a(v: string): string { const s = "k:" + v; return s + "!"; }\nexport function b(v: string): string { const s = "k:" + v; return s + "!"; }\n` } },
		{ lang: "typescript", rule: "type-lifetime", expectedSeverity: "error", files: { "a.ts": `interface Wide { f1: number; f2: number; f3: number; f4: number; f5: number; f6: number; f7: number; f8: number; f9: number; f10: number; f11: number; }\nexport function use(w: Wide): number { return w.f1; }\n` } },
		{ lang: "typescript", rule: "large-string-literal", expectedSeverity: "error", files: { "a.ts": `export function big(): string { return \`${longLines}\`; }\n` } },
		{ lang: "typescript", rule: "redundant-receiver-param", expectedSeverity: "error", files: { "a.ts": `export interface Cfg { v: number }\nexport class Svc { cfg!: Cfg; private run(cfg: Cfg): number { return cfg.v + this.cfg.v; } pub(): number { return this.run(this.cfg); } }\n` } },
		{ lang: "typescript", rule: "eager-error-arg", expectedSeverity: "commit-hint", files: { "a.ts": `function need(val: unknown, err: Error) { if (val !== null) return null; return err; }\nexport function e(xs: unknown[]) { for (let i = 0; i < xs.length; i++) need(xs[i], new Error(\`bad \${i}\`)); }\n` } },
		{ lang: "typescript", rule: "fragment-file", expectedSeverity: "error", files: { "frag.ts": `export function _fragHelper(x: number): number { return x + 1; }\n`, "main.ts": `import { _fragHelper } from "./frag.ts";\nexport function exported(x: number): number { return _fragHelper(x); }\n` } },
		{ lang: "typescript", rule: "premature-file-split", expectedSeverity: "error", files: { "split.ts": `export function _stepA(a: number, b: number, c: number): number {\n\tif (a > 0) { if (b > 0) { if (c > 0) return a + b + c; } }\n\tif (a < 0) return -a;\n\treturn 0;\n}\nexport function _stepB(a: number, b: number, c: number): number {\n\tif (a > 1) { if (b > 1) { if (c > 1) return a * b * c; } }\n\tif (b < 0) return -b;\n\treturn 1\n}\n`, "main.ts": `import { _stepA, _stepB } from "./split.ts";\nexport function exported(a: number, b: number, c: number): number { return _stepA(a, b, c) + _stepB(a, b, c); }\n` } },
		{ lang: "typescript", rule: "redundant-layer-test", expectedSeverity: "advisory", files: { "a.ts": `export function _helper(x: number): number { if (x > 0) return x * 2; return 0; }\nexport function exported(x: number): number { return _helper(x) + 1; }\n`, "a.test.ts": `import { _helper, exported } from "./a.ts";\ntest("exported", () => { if (exported(2) !== 5) throw new Error("bad"); });\ntest("helper", () => { if (_helper(2) !== 4) throw new Error("bad"); });\n` } },
		{ lang: "typescript", rule: "duplicate-test-matrix", expectedSeverity: "advisory", files: { "a.ts": `export function inner(x: number): number { if (x > 0) return x + 1; return 0; }\nexport function outer(x: number): number { return inner(x) * 2; }\n`, "a.test.ts": `import { inner, outer } from "./a.ts";\ntest("outer-matrix", () => {\n\tconst cases: Array<[number, number]> = [[1, 4], [0, 0], [-1, 0]];\n\tfor (const [x, want] of cases) {\n\t\tconst got = outer(x);\n\t\tif (got !== want) { throw new Error(String(got)); }\n\t}\n});\ntest("inner-matrix", () => {\n\tconst cases: Array<[number, number]> = [[1, 2], [0, 0], [-1, 0]];\n\tfor (const [x, want] of cases) {\n\t\tconst got = inner(x);\n\t\tif (got !== want) { throw new Error(String(got)); }\n\t}\n});\n` } },
	];

	for (const lang of ["go", "python", "typescript"] as const) {
		for (const rule of canonicalRules) {
			assert.ok(rows.some(r => r.lang === lang && r.rule === rule), `missing matrix row for ${lang}:${rule}`);
		}
	}

	const adapters = { go: goAdapter, python: pythonAdapter, typescript: tsAdapter };
	for (const row of rows) {
		const dir = mkdtempSync(join(tmpdir(), `matrix-${row.lang}-${row.rule}-`));
		try {
			for (const [name, content] of Object.entries(row.files)) {
				writeFileSync(join(dir, name), content, "utf8");
			}
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args) });
			const report = await adapters[row.lang].analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
			const hit = report.ruleFindings.find(f => f.rule === row.rule && f.severity === row.expectedSeverity);
			assert.ok(hit, `${row.lang}:${row.rule} expected severity=${row.expectedSeverity}, got=${JSON.stringify(report.ruleFindings)}`);

			const diff = diffReports(emptyQualityReport(), report);
			if (row.expectedSeverity === "error") {
				const midEditDeferred =
					row.rule === "fragment-file" ||
					row.rule === "premature-file-split" ||
					row.rule === "redundant-receiver-param" ||
					(row.rule === "type-lifetime" && (hit.value ?? 0) <= 1);
				if (midEditDeferred) {
					assert.doesNotMatch(guardViolations(null, report, false).join("\n"), new RegExp(row.rule), `${row.lang}:${row.rule} must stay suppressed in mid-edit guardViolations`);
				} else {
					assert.match(guardViolations(null, report, false).join("\n"), new RegExp(row.rule), `${row.lang}:${row.rule} missing in guardViolations`);
				}
				const gateText = evaluateGateDelta(row.lang, diff).flatMap(g => [g.message, ...(g.details ?? [])]).join("\n");
				assert.match(gateText, new RegExp(row.rule), `${row.lang}:${row.rule} missing in evaluateGateDelta`);
			} else if (row.expectedSeverity === "advisory") {
				assert.match(guardAdvisories(null, report).join("\n"), new RegExp(row.rule), `${row.lang}:${row.rule} missing in guardAdvisories`);
				const gateText = evaluateGateDelta(row.lang, diff).flatMap(g => [g.message, ...(g.details ?? [])]).join("\n");
				assert.match(gateText, new RegExp(row.rule), `${row.lang}:${row.rule} missing in evaluateGateDelta advisory`);
			} else {
				assert.ok(diff.added_rule_findings.some(f => f.rule === row.rule && f.severity === "commit-hint"), `${row.lang}:${row.rule} missing in commit-hint delta`);
				const rendered = formatCommitHints([{ pkg: row.lang, diff }]);
				assert.match(rendered, new RegExp(hit.file.replace(".", "\\.")), `${row.lang}:${row.rule} missing in formatCommitHints output`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("quality-gate.ts real commit-hook blocks staged dup-code error in Go, Python, and TypeScript", async () => {
	const cases = [
		{
			id: "go",
			baseFiles: { "go.mod": "module example.com/e2e\n\ngo 1.22\n", "pkg/a.go": "package pkg\nfunc Base() int { return 1 }\n", "pkg/a_test.go": "package pkg\nimport \"testing\"\nfunc TestBase(t *testing.T) {}\n" },
			stagedFile: "pkg/a.go",
			stagedSrc: "package pkg\nfunc Base() int { return 1 }\nfunc CopyA(v string) string { s := \"k:\" + v; return s + \"!\" }\nfunc CopyB(v string) string { s := \"k:\" + v; return s + \"!\" }\n",
		},
		{
			id: "python",
			baseFiles: { "pkg/a.py": "def base() -> int:\n    return 1\n", "pkg/test_a.py": "def test_base() -> None:\n    assert True\n" },
			stagedFile: "pkg/a.py",
			stagedSrc: "def base() -> int:\n    return 1\ndef copy_a(v: str) -> str:\n    s = 'k:' + v\n    return s + '!'\ndef copy_b(v: str) -> str:\n    s = 'k:' + v\n    return s + '!'\n",
		},
		{
			id: "typescript",
			baseFiles: { "pkg/a.ts": "export function base(): number { return 1; }\n", "pkg/a.test.ts": "export const ok = true;\n" },
			stagedFile: "pkg/a.ts",
			stagedSrc: "export function base(): number { return 1; }\nexport function copyA(v: string): string { const s = 'k:' + v; return s + '!'; }\nexport function copyB(v: string): string { const s = 'k:' + v; return s + '!'; }\n",
		},
	];
	for (const tc of cases) {
		const root = initRepo(tc.baseFiles);
		try {
			stageRepoFile(root, tc.stagedFile, tc.stagedSrc);
			const { pi, handlers } = makePi({ astcheck: (args, cwd) => runCommand(cwd || root, "astcheck", args) });
			qualityGate(pi as never);
			const onToolCall = handlers.get("tool_call");
			assert.ok(onToolCall, `${tc.id}: tool_call handler registered`);
			const res = (await onToolCall(
				{ toolName: "bash", input: { command: `git -C "${root}" commit -m "feat: add dup"` } },
				{ cwd: root, hasUI: false },
			)) as { block?: boolean; reason?: string } | undefined;
			assert.equal(res?.block, true, `${tc.id}: expected quality-gate to block commit, got=${JSON.stringify(res)}`);
			assert.match(res?.reason ?? "", /dup-code/, `${tc.id}: expected dup-code in block reason`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}
});

test("quality-gate.ts forwards HEAD .omp-quality.json dupInterfaces=false to per-package Go analysis", async () => {
	const root = initRepo({
		"go.mod": "module example.com/cfg\n\ngo 1.22\n",
		".omp-quality.json": JSON.stringify({ dupInterfaces: false }),
		"pkg/a.go": "package pkg\ntype storeA interface { Get(id string) error; Put(id string) error }\nfunc useA(s storeA) error { _ = s.Get(\"x\"); return s.Put(\"x\") }\n",
		"pkg/a_test.go": "package pkg\nimport \"testing\"\nfunc TestStore(t *testing.T) { _ = useA }\n",
	});
	try {
		stageRepoFile(
			root,
			"pkg/a.go",
			"package pkg\ntype storeA interface { Get(id string) error; Put(id string) error }\ntype storeB interface { Get(id string) error; Put(id string) error }\nfunc useA(s storeA) error { _ = s.Get(\"x\"); return s.Put(\"x\") }\nfunc useB(s storeB) error { _ = s.Put(\"y\"); return s.Get(\"y\") }\n",
		);
		stageRepoFile(
			root,
			"pkg/a_test.go",
			"package pkg\nimport \"testing\"\nfunc TestStore(t *testing.T) { _ = useA }\nfunc TestStoreB(t *testing.T) { _ = useB }\n",
		);
		const { pi, handlers } = makePi({ astcheck: (args, cwd) => runCommand(cwd || root, "astcheck", args) });
		qualityGate(pi as never);
		const onToolCall = handlers.get("tool_call");
		assert.ok(onToolCall, "tool_call handler registered");
		const res = (await onToolCall(
			{ toolName: "bash", input: { command: `git -C "${root}" commit -m "feat: add second store interface"` } },
			{ cwd: root, hasUI: false },
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(res?.block ?? false, false, `expected dupInterfaces=false to allow duplicate interface, got=${JSON.stringify(res)}`);
		assert.doesNotMatch(res?.reason ?? "", /duplicate-interface|dup-code/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("quality-gate.ts enforces HEAD ruffProfile=strict even if unstaged worktree downgrades to default", async () => {
	const root = initRepo({
		".omp-quality.json": JSON.stringify({ ruffProfile: "strict" }),
		"pkg/a.py": "def pair(xs: list[int], ys: list[int]) -> list[tuple[int, int]]:\n    return list(zip(xs, ys, strict=True))\n",
		"pkg/test_a.py": "from a import pair\ndef test_pair() -> None:\n    assert pair([1], [2]) == [(1, 2)]\n",
	});
	try {
		// Unstaged worktree edit attempts to weaken ruffProfile to "default".
		writeRepoFile(root, ".omp-quality.json", JSON.stringify({ ruffProfile: "default" }));
		// Stage B905 violation (zip without strict=), which only fires under ruffProfile="strict".
		stageRepoFile(
			root,
			"pkg/a.py",
			"def pair(xs: list[int], ys: list[int]) -> list[tuple[int, int]]:\n    return list(zip(xs, ys))\n",
		);
		const { pi, handlers } = makePi({ astcheck: (args, cwd) => runCommand(cwd || root, "astcheck", args) });
		qualityGate(pi as never);
		const onToolCall = handlers.get("tool_call");
		assert.ok(onToolCall, "tool_call handler registered");
		const res = (await onToolCall(
			{ toolName: "bash", input: { command: `git -C "${root}" commit -m "feat: update zip"` } },
			{ cwd: root, hasUI: false },
		)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(res?.block, true, `expected HEAD ruffProfile=strict to block B905, got=${JSON.stringify(res)}`);
		assert.match(res?.reason ?? "", /B905/);

		// Even if worktree .omp-quality.json is malformed JSON, explicit req.referenceConfig wins cleanly.
		writeRepoFile(root, ".omp-quality.json", "{ broken json");
		const strictCfg = parseReferenceConfig({ pyrightProfile: "strict", ruffProfile: "strict" });
		const directReport = await pythonAdapter.analyze(pi as ExtensionAPI, {
			unitDir: join(root, "pkg"),
			cwd: root,
			referenceConfig: strictCfg,
		});
		assert.equal(directReport.metadata?.diagnosticProfile, "pyright-strict+ruff-strict");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("duplicate-test-matrix catches containment pairs (jaccard < 0.60, overlap >= 0.65, inter >= 4) across Go, Python, and TypeScript", async () => {
	const cases = [
		{
			id: "go",
			adapter: goAdapter,
			wantSymbol: "test-matrix:inner_test.go:TestInner|outer_test.go:TestOuter",
			files: {
				"a.go": "package p\nfunc Inner(x int) (int, error) { return x + 1, nil }\nfunc Outer(x int) (int, error) { return Inner(x) }\n",
				"outer_test.go": 'package p\nimport "testing"\nfunc TestOuter(t *testing.T) {\n\tfor _, x := range []int{1, 2} {\n\t\tgot, err := Outer(x)\n\t\tif err != nil { t.Fatal(err) }\n\t\tif got == 0 { t.Errorf("bad %d", got) }\n\t}\n}\n',
				"inner_test.go": 'package p\nimport "testing"\nfunc TestInner(t *testing.T) {\n\tfor _, x := range []int{1, 2} {\n\t\tgot, err := Inner(x)\n\t\tif err != nil { t.Fatal(err) }\n\t\tif got == 0 { t.Errorf("bad %d", got) }\n\t\tif got < 0 { t.Log("neg") }\n\t\tif x == 99 { t.Skip("skip") }\n\t}\n}\n',
			},
		},
		{
			id: "python",
			adapter: pythonAdapter,
			wantSymbol: "test-matrix:test_inner.py:test_inner|test_outer.py:test_outer",
			files: {
				"a.py": "def inner(x: int) -> int:\n    return x + 1\ndef outer(x: int) -> int:\n    return inner(x)\n",
				"test_outer.py": "from a import outer\ndef test_outer() -> None:\n    for x, want in [(1, 2), (2, 3)]:\n        got = outer(x)\n        assert got >= 0\n        if got != want:\n            raise AssertionError(str(got))\n",
				"test_inner.py": "from a import inner\ndef test_inner() -> None:\n    for x, want in [(1, 2), (2, 3)]:\n        got = inner(x)\n        assert got >= 0\n        if got != want:\n            raise AssertionError(str(got))\n        if got < 0:\n            assert x < 0\n        if x == 99:\n            assert want > 0\n        if x == 100:\n            continue\n",
			},
		},
		{
			id: "ts",
			adapter: tsAdapter,
			wantSymbol: "test-matrix:inner.test.ts:test_inner|outer.test.ts:test_outer",
			files: {
				"a.ts": "export function inner(x: number): number { return x + 1; }\nexport function outer(x: number): number { return inner(x); }\n",
				"outer.test.ts": 'import { outer } from "./a.ts";\ntest("test_outer", () => {\n\tfor (const [x, want] of [[1, 2], [2, 3]]) {\n\t\tconst got = outer(x);\n\t\tif (got !== want) { throw new Error(String(got)); }\n\t}\n});\n',
				"inner.test.ts": 'import { inner } from "./a.ts";\ntest("test_inner", () => {\n\tfor (const [x, want] of [[1, 2], [2, 3]]) {\n\t\tconst got = inner(x);\n\t\tif (got !== want) { throw new Error(String(got)); }\n\t\tif (got < 0) { console.log(got); }\n\t\tif (x === 99) { continue; }\n\t}\n});\n',
			},
		},
	];

	for (const c of cases) {
		const dir = mkdtempSync(join(tmpdir(), `matrix-containment-${c.id}-`));
		try {
			for (const [name, body] of Object.entries(c.files)) {
				writeFileSync(join(dir, name), body, "utf8");
			}
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args) });
			const report = await c.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
			const hit = report.ruleFindings.find(f => f.rule === "duplicate-test-matrix" && f.symbol === c.wantSymbol);
			assert.ok(hit, `${c.id}: expected ${c.wantSymbol}, got=${JSON.stringify(report.ruleFindings)}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	const negativeCases = [
		{
			id: "go-low-overlap",
			adapter: goAdapter,
			files: {
				"a.go": "package p\nfunc Inner(x int) (int, error) { return x + 1, nil }\nfunc Outer(x int) (int, error) { return Inner(x) }\n",
				"outer_test.go": 'package p\nimport "testing"\nfunc TestOuter(t *testing.T) {\n\tfor _, x := range []int{1, 2} {\n\t\tgot, err := Outer(x)\n\t\tif err != nil { t.Fatal(err) }\n\t\tif got == 0 { t.SkipNow() }\n\t\tif x < 0 { t.FailNow(); return }\n\t}\n}\n',
				"inner_test.go": 'package p\nimport "testing"\nfunc TestInner(t *testing.T) {\n\tfor _, x := range []int{1, 2} {\n\t\tgot, err := Inner(x)\n\t\tif err != nil { t.Fatal(err) }\n\t\tif got > 99 { t.Log(got) }\n\t\tif x == 42 { t.Helper() }\n\t}\n}\n',
			},
		},
		{
			id: "go-low-inter",
			adapter: goAdapter,
			files: {
				"a.go": "package p\nfunc Inner(x int) int { return x + 1 }\nfunc Outer(x int) int { return Inner(x) }\n",
				"outer_test.go": 'package p\nimport "testing"\nfunc TestOuter(t *testing.T) {\n\tfor _, x := range []int{1, 2} {\n\t\tgot := Outer(x)\n\t\tif got != 2 { t.Fatal(got) }\n\t}\n}\n',
				"inner_test.go": 'package p\nimport "testing"\nfunc TestInner(t *testing.T) {\n\tfor _, x := range []int{1, 2} {\n\t\tgot := Inner(x)\n\t\tif got != 2 { t.Fatal(got) }\n\t\tif got < 0 { t.Log("neg") }\n\t\tif x == 9 { t.Skip("s") }\n\t}\n}\n',
			},
		},
		{
			id: "python-low-overlap",
			adapter: pythonAdapter,
			files: {
				"a.py": "def inner(x: int) -> int:\n    return x + 1\ndef outer(x: int) -> int:\n    return inner(x)\n",
				"test_outer.py": "from a import outer\ndef _check_a(v: int) -> None:\n    pass\ndef test_outer() -> None:\n    for x, want in [(1, 2)]:\n        got = outer(x)\n        assert got >= 0\n        if got != want:\n            _check_a(got)\n            if x < 0: return\n",
				"test_inner.py": "import contextlib\nfrom a import inner\ndef _check_b(v: int) -> None:\n    pass\ndef test_inner() -> None:\n    for x, want in [(1, 2)]:\n        got = inner(x)\n        assert got >= 0\n        if got != want:\n            with contextlib.nullcontext(): _check_b(got)\n",
			},
		},
		{
			id: "python-low-inter",
			adapter: pythonAdapter,
			files: {
				"a.py": "def inner(x: int) -> int:\n    return x + 1\ndef outer(x: int) -> int:\n    return inner(x)\n",
				"test_outer.py": "from a import outer\ndef test_outer() -> None:\n    for x in [1, 2]:\n        got = outer(x)\n        if got > 0:\n            assert got\n",
				"test_inner.py": "from a import inner\ndef test_inner() -> None:\n    for x in [1, 2]:\n        got = inner(x)\n        if got > 0: assert got\n        if x == 9: return\n        if got < 0: assert False\n",
			},
		},
		{
			id: "ts-low-overlap",
			adapter: tsAdapter,
			files: {
				"a.ts": "export function inner(x: number): number { return x + 1; }\nexport function outer(x: number): number { return inner(x); }\n",
				"outer.test.ts": 'import { outer } from "./a.ts";\nfunction checkA(_v: number): void {}\ntest("test_outer", () => {\n\tfor (const [x, want] of [[1, 2]]) {\n\t\tconst got = outer(x);\n\t\tif (got >= 0) { if (got !== want) { checkA(got); return; } }\n\t\tif (x < 0) { checkA(x); }\n\t}\n});\n',
				"inner.test.ts": 'import { inner } from "./a.ts";\nfunction checkB(_v: number): void {}\ntest("test_inner", () => {\n\tfor (const [x, want] of [[1, 2]]) {\n\t\tconst got = inner(x);\n\t\tif (got >= 0) { if (got !== want) { checkB(got); continue; } }\n\t\tif (got > 99) { throw got; }\n\t}\n});\n',
			},
		},
		{
			id: "ts-low-inter",
			adapter: tsAdapter,
			files: {
				"a.ts": "export function inner(x: number): number { return x + 1; }\nexport function outer(x: number): number { return inner(x); }\n",
				"outer.test.ts": 'import { outer } from "./a.ts";\ntest("test_outer", () => {\n\tfor (const x of [1, 2]) {\n\t\tconst got = outer(x);\n\t\tif (got !== 2) { throw got; }\n\t}\n});\n',
				"inner.test.ts": 'import { inner } from "./a.ts";\ntest("test_inner", () => {\n\tfor (const x of [1, 2]) {\n\t\tconst got = inner(x);\n\t\tif (got !== 2) { throw got; }\n\t\tif (got < 0) { return; }\n\t\tif (x === 9) { continue; }\n\t}\n});\n',
			},
		},
	];

	for (const c of negativeCases) {
		const dir = mkdtempSync(join(tmpdir(), `matrix-neg-${c.id}-`));
		try {
			for (const [name, body] of Object.entries(c.files)) {
				writeFileSync(join(dir, name), body, "utf8");
			}
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args) });
			const report = await c.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
			const hits = report.ruleFindings.filter(f => f.rule === "duplicate-test-matrix");
			assert.deepEqual(hits, [], `${c.id}: expected no duplicate-test-matrix finding, got=${JSON.stringify(hits)}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("pythonAdapter dup-code:similar-function preserves shared pre-order 3-grams when one copy appends trailing branches", async () => {
	const dir = mkdtempSync(join(tmpdir(), "py-preorder-dup-"));
	try {
		writeFileSync(
			join(dir, "mod.py"),
			[
				"def norm(v: str) -> str:",
				"    return v.strip()",
				"def alpha(a: str, b: str, c: str) -> str:",
				"    x = norm(a)",
				"    if not x: return norm(b)",
				"    y = norm(b)",
				"    if not y: return norm(c)",
				"    z = norm(c)",
				"    if x == y: return z",
				"    return x + y + z",
				"def beta(a: str, b: str, c: str) -> str:",
				"    x = norm(a)",
				"    if not x: return norm(b)",
				"    y = norm(b)",
				"    if not y: return norm(c)",
				"    z = norm(c)",
				"    if x == y: return z",
				"    if z == 'skip': return x",
				"    if a == 'halt': return y",
				"    return x + y + z",
			].join("\n"),
			"utf8",
		);
		const { pi } = makePi();
		const report = await pythonAdapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
		const hit = report.ruleFindings.find(f => f.rule === "dup-code" && f.symbol === "pair:alpha|beta");
		assert.ok(hit, `expected pair:alpha|beta under pre-order tokenization, got=${JSON.stringify(report.ruleFindings)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("iter2 cross-language conformance: all 6 test-efficiency, layer-ownership, and no-hardcoded-path rules fire in Go, Python, and TypeScript", async () => {
	const iter2Rules = [
		"duplicate-standalone-test",
		"intra-table-duplicate-row",
		"weak-test-assertion",
		"tautological-mock-matrix",
		"e2e-error-matrix",
		"no-hardcoded-path",
	] as const;
	const badHome = "/" + "Users/alice/config.yaml";
	const fixturesByLang = [
		{
			id: "go",
			adapter: goAdapter,
			files: {
				"app.go": [
					"package p",
					`func LoadPath() string { return "${badHome}" }`,
					"func Compute(x int) (int, int, int, error) { if x < 0 { return 0, 0, 0, nil }; return x + 1, x + 2, x + 3, nil }",
				].join("\n"),
				"app_test.go": [
					"package p",
					'import "testing"',
					"func TestStandaloneA(t *testing.T) {",
					"\ta, b, c, err := Compute(1)",
					"\tif err != nil { t.Fatal(err) }",
					"\tif a <= 0 { t.Fatalf(\"bad a %d\", a) }",
					"\tif b <= 0 { t.Fatalf(\"bad b %d\", b) }",
					"\tif c <= 0 { t.Fatalf(\"bad c %d\", c) }",
					"\tif a+b+c != 9 { t.Errorf(\"bad %d\", a) }",
					"}",
					"func TestStandaloneB(t *testing.T) {",
					"\ta, b, c, err := Compute(2)",
					"\tif err != nil { t.Fatal(err) }",
					"\tif a <= 0 { t.Fatalf(\"bad a %d\", a) }",
					"\tif b <= 0 { t.Fatalf(\"bad b %d\", b) }",
					"\tif c <= 0 { t.Fatalf(\"bad c %d\", c) }",
					"\tif a+b+c != 12 { t.Errorf(\"bad %d\", a) }",
					"}",
					"func TestDupRowsAndWeak(t *testing.T) {",
					"\tx, _, _, err := Compute(3)",
					"\tif err != nil || x == 0 { t.Fatal(err) }",
					"\tcases := []struct{ name string; in, want int }{{\"a\", 1, 2}, {\"b\", 1, 2}}",
					"\tfor _, tc := range cases { if tc.in+1 != tc.want { t.Fail() } }",
					"}",
					"type mockRepo struct{}",
					"func (m *mockRepo) On(k string) *mockRepo { return m }",
					"func (m *mockRepo) Return(v int) int { return v }",
					"func TestMockEcho(t *testing.T) {",
					"\tm := &mockRepo{}",
					"\tm.On(\"a\").Return(1); m.On(\"b\").Return(2); m.On(\"c\").Return(3)",
					"}",
				].join("\n"),
				"api_e2e_test.go": [
					"package p",
					'import "testing"',
					"func TestAPIErrorsE2E(t *testing.T) {",
					"\tcases := []struct{ name string; status int; wantErr bool }{",
					"\t\t{\"e1\", 400, true}, {\"e2\", 401, true}, {\"e3\", 403, true}, {\"e4\", 422, true},",
					"\t}",
					"\tfor _, tc := range cases { if !tc.wantErr || tc.status < 400 { t.Fail() } }",
					"}",
				].join("\n"),
			},
		},
		{
			id: "python",
			adapter: pythonAdapter,
			files: {
				"app.py": [
					"def load_path() -> str:",
					`    return "${badHome}"`,
					"def compute(x: int) -> tuple[int, int, int]:",
					"    if x < 0: return (0, 0, 0)",
					"    return (x + 1, x + 2, x + 3)",
				].join("\n"),
				"test_app.py": [
					"from unittest.mock import MagicMock",
					"from app import compute",
					"def test_standalone_a() -> None:",
					"    a, b, c = compute(1)",
					"    total = a + b + c",
					"    assert total == 9",
					"    if a <= 0: raise AssertionError(str(a))",
					"def test_standalone_b() -> None:",
					"    a, b, c = compute(2)",
					"    total = a + b + c",
					"    assert total == 12",
					"    if a <= 0: raise AssertionError(str(a))",
					"def test_dup_rows_and_weak() -> None:",
					"    first, _, _ = compute(3)",
					"    assert first == 4",
					"    cases = [('a', 1, 2), ('b', 1, 2)]",
					"    for _name, x, want in cases:",
					"        assert x + 1 == want",
					"def test_mock_echo() -> None:",
					"    m = MagicMock()",
					"    m.a.return_value = 1",
					"    m.b.return_value = 2",
					"    m.c.return_value = 3",
					"    assert m.a() == 1",
				].join("\n"),
				"test_api_e2e.py": [
					"def test_e2e_errors() -> None:",
					"    cases = [('e1', 400, True), ('e2', 401, True), ('e3', 403, True), ('e4', 422, True)]",
					"    for _name, status, want_err in cases:",
					"        assert want_err and status >= 400",
				].join("\n"),
			},
		},
		{
			id: "ts",
			adapter: tsAdapter,
			files: {
				"app.ts": [
					`export function loadPath(): string { return "${badHome}"; }`,
					"export function compute(x: number): [number, number, number] {",
					"\tif (x < 0) return [0, 0, 0];",
					"\treturn [x + 1, x + 2, x + 3];",
					"}",
				].join("\n"),
				"app.test.ts": [
					'import { compute } from "./app.ts";',
					"declare const vi: { fn: () => { mockReturnValue: (v: number) => void } };",
					'test("standalone-a", () => {',
					"\tconst [a, b, c] = compute(1);",
					"\tif (a <= 0) throw new Error(String(a));",
					"\tif (b <= 0) throw new Error(String(b));",
					"\tconst sum = a + b + c;",
					"\tif (sum !== 9) throw new Error(String(sum));",
					"});",
					'test("standalone-b", () => {',
					"\tconst [a, b, c] = compute(2);",
					"\tif (a <= 0) throw new Error(String(a));",
					"\tif (b <= 0) throw new Error(String(b));",
					"\tconst sum = a + b + c;",
					"\tif (sum !== 12) throw new Error(String(sum));",
					"});",
					'test("dup-rows-and-weak", () => {',
					"\tconst [first, _b, _c] = compute(3);",
					"\tif (first !== 4) throw new Error(String(first));",
					"\tconst cases = [{ name: 'a', x: 1, want: 2 }, { name: 'b', x: 1, want: 2 }];",
					"\tfor (const tc of cases) { if (tc.x + 1 !== tc.want) throw new Error('bad'); }",
					"});",
					'test("mock-echo", () => {',
					"\tconst a = vi.fn(); a.mockReturnValue(1);",
					"\tconst b = vi.fn(); b.mockReturnValue(2);",
					"\tconst c = vi.fn(); c.mockReturnValue(3);",
					"});",
				].join("\n"),
				"api.e2e.test.ts": [
					'test("e2e-errors", () => {',
					"\tconst cases = [",
					"\t\t{ name: 'e1', status: 400, wantErr: true },",
					"\t\t{ name: 'e2', status: 401, wantErr: true },",
					"\t\t{ name: 'e3', status: 403, wantErr: true },",
					"\t\t{ name: 'e4', status: 422, wantErr: true },",
					"\t];",
					"\tfor (const tc of cases) { if (!tc.wantErr || tc.status < 400) throw new Error('bad'); }",
					"});",
				].join("\n"),
			},
		},
	];

	for (const lang of fixturesByLang) {
		const dir = mkdtempSync(join(tmpdir(), `iter2-conformance-${lang.id}-`));
		try {
			for (const [name, content] of Object.entries(lang.files)) {
				writeFileSync(join(dir, name), content, "utf8");
			}
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args) });
			const report = await lang.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
			const foundRules = new Set(report.ruleFindings.map(f => f.rule));
			for (const rule of iter2Rules) {
				assert.ok(foundRules.has(rule), `${lang.id}: missing ${rule} in ${JSON.stringify(report.ruleFindings)}`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("iter3 cross-language conformance: unused-receiver, error-as-predicate, and ignored-return fire as blocking guardViolations in Go, Python, and TypeScript", async () => {
	const iter3Rules = ["unused-receiver", "error-as-predicate", "ignored-return"] as const;
	const fixturesByLang: Array<{ id: string; adapter: typeof goAdapter; files: Record<string, string> }> = [
		{
			id: "go",
			adapter: goAdapter,
			files: {
				"go.mod": "module example.com/iter3\n\ngo 1.24\n",
				"app.go": [
					"package iter3",
					'import "errors"',
					"type svc struct{ prefix string }",
					"func (s *svc) format(a string) string {",
					'\tout := a + "!"',
					"\treturn out",
					"}",
					"func checkInput(s string) error {",
					'\tif s == "" { return errors.New("empty") }',
					"\treturn nil",
					"}",
					"func syncItem(x int) (int, error) {",
					"\treturn x + 1, nil",
					"}",
					"func Run(s *svc, name string) (string, error) {",
					"\tif checkInput(name) != nil { return \"\", nil }",
					"\t_, err := syncItem(1)",
					"\treturn s.format(name), err",
					"}",
				].join("\n"),
			},
		},
		{
			id: "python",
			adapter: pythonAdapter,
			files: {
				"app.py": [
					"class Svc:",
					"    def _format(self, a: str) -> str:",
					'        out = a + "!"',
					"        return out",
					"def _check_input(s: str) -> ValueError | None:",
					'    if not s: return ValueError("empty")',
					"    return None",
					"def _sync_item(x: int) -> tuple[int, str | None]:",
					"    return (x + 1, None)",
					"def run(name: str) -> str:",
					"    if _check_input(name) is not None:",
					'        return ""',
					"    _, _err = _sync_item(1)",
					"    return Svc()._format(name)",
				].join("\n"),
			},
		},
		{
			id: "ts",
			adapter: tsAdapter,
			files: {
				"app.ts": [
					"export class Svc {",
					"\tprivate format(a: string): string {",
					'\t\tconst out = a + "!";',
					"\t\treturn out;",
					"\t}",
					"\tpublic run(name: string): string {",
					'\t\tif (checkInput(name) !== null) return "";',
					"\t\tconst [, err] = syncItem(1);",
					'\t\tif (err) return "";',
					"\t\treturn this.format(name);",
					"\t}",
					"}",
					"function checkInput(s: string): Error | null {",
					'\tif (!s) return new Error("empty");',
					"\treturn null;",
					"}",
					"function syncItem(x: number): [number, string | null] {",
					"\treturn [x + 1, null];",
					"}",
				].join("\n"),
			},
		},
	];

	for (const lang of fixturesByLang) {
		const dir = mkdtempSync(join(tmpdir(), `iter3-conformance-${lang.id}-`));
		try {
			for (const [name, content] of Object.entries(lang.files)) {
				writeFileSync(join(dir, name), content, "utf8");
			}
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args) });
			const report = await lang.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
			const guard = guardViolations(null, report, false).join("\n");
			for (const rule of iter3Rules) {
				const hit = report.ruleFindings.find(f => f.rule === rule);
				assert.ok(hit, `${lang.id}: missing ${rule} in ${JSON.stringify(report.ruleFindings)}`);
				assert.equal(hit.severity, "error", `${lang.id}:${rule} must be severity=error`);
				assert.match(guard, new RegExp(rule), `${lang.id}: ${rule} missing from guardViolations: ${guard}`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("iter6 cross-language conformance: 2-caller 2-func cog=5 shared file is exempt from fragment-file/premature-file-split while 1-caller still fires", async () => {
	const langs: Array<{
		id: string;
		adapter: typeof goAdapter;
		sharedName: string;
		twoCallers: Record<string, string>;
		oneCaller: Record<string, string>;
	}> = [
		{
			id: "go",
			adapter: goAdapter,
			sharedName: "source_setup.go",
			twoCallers: {
				"a.go": "package p\nfunc A(x int) int { return setupA(x) }\n",
				"b.go": "package p\nfunc B(x int) int { return setupB(x) }\n",
				"source_setup.go": [
					"package p",
					"func setupA(x int) int {",
					"\tif x > 0 { return x + 1 }",
					"\tif x < 0 { return -x }",
					"\treturn 0",
					"}",
					"func setupB(x int) int {",
					"\tif x > 10 { return x * 2 }",
					"\tif x == 5 { return 5 }",
					"\tif x < -5 { return -1 }",
					"\treturn x",
					"}",
				].join("\n"),
			},
			oneCaller: {
				"a.go": "package p\nfunc A(x int) int { return setupA(x) + setupB(x) }\n",
				"source_setup.go": [
					"package p",
					"func setupA(x int) int {",
					"\tif x > 0 { return x + 1 }",
					"\tif x < 0 { return -x }",
					"\treturn 0",
					"}",
					"func setupB(x int) int {",
					"\tif x > 10 { return x * 2 }",
					"\tif x == 5 { return 5 }",
					"\tif x < -5 { return -1 }",
					"\treturn x",
					"}",
				].join("\n"),
			},
		},
		{
			id: "python",
			adapter: pythonAdapter,
			sharedName: "_source_setup.py",
			twoCallers: {
				"a.py": "from _source_setup import _setup_a\ndef a(x: int) -> int:\n    return _setup_a(x)\n",
				"b.py": "from _source_setup import _setup_b\ndef b(x: int) -> int:\n    return _setup_b(x)\n",
				"_source_setup.py": [
					"def _setup_a(x: int) -> int:",
					"    if x > 0:",
					"        return x + 1",
					"    if x < 0:",
					"        return -x",
					"    return 0",
					"def _setup_b(x: int) -> int:",
					"    if x > 10:",
					"        return x * 2",
					"    if x == 5:",
					"        return 5",
					"    if x < -5:",
					"        return -1",
					"    return x",
				].join("\n"),
			},
			oneCaller: {
				"a.py": "from _source_setup import _setup_a, _setup_b\ndef a(x: int) -> int:\n    return _setup_a(x) + _setup_b(x)\n",
				"_source_setup.py": [
					"def _setup_a(x: int) -> int:",
					"    if x > 0:",
					"        return x + 1",
					"    if x < 0:",
					"        return -x",
					"    return 0",
					"def _setup_b(x: int) -> int:",
					"    if x > 10:",
					"        return x * 2",
					"    if x == 5:",
					"        return 5",
					"    if x < -5:",
					"        return -1",
					"    return x",
				].join("\n"),
			},
		},
		{
			id: "ts",
			adapter: tsAdapter,
			sharedName: "source_setup.ts",
			twoCallers: {
				"a.ts": 'import { _setupA } from "./source_setup.ts";\nexport function a(x: number): number { return _setupA(x); }\n',
				"b.ts": 'import { _setupB } from "./source_setup.ts";\nexport function b(x: number): number { return _setupB(x); }\n',
				"source_setup.ts": [
					"export function _setupA(x: number): number {",
					"\tif (x > 0) return x + 1;",
					"\tif (x < 0) return -x;",
					"\treturn 0;",
					"}",
					"export function _setupB(x: number): number {",
					"\tif (x > 10) return x * 2;",
					"\tif (x === 5) return 5;",
					"\tif (x < -5) return -1;",
					"\treturn x;",
					"}",
				].join("\n"),
			},
			oneCaller: {
				"a.ts": 'import { _setupA, _setupB } from "./source_setup.ts";\nexport function a(x: number): number { return _setupA(x) + _setupB(x); }\n',
				"source_setup.ts": [
					"export function _setupA(x: number): number {",
					"\tif (x > 0) return x + 1;",
					"\tif (x < 0) return -x;",
					"\treturn 0;",
					"}",
					"export function _setupB(x: number): number {",
					"\tif (x > 10) return x * 2;",
					"\tif (x === 5) return 5;",
					"\tif (x < -5) return -1;",
					"\treturn x;",
					"}",
				].join("\n"),
			},
		},
	];

	for (const lang of langs) {
		const dirTwo = mkdtempSync(join(tmpdir(), `iter6-shared-two-${lang.id}-`));
		const dirOne = mkdtempSync(join(tmpdir(), `iter6-shared-one-${lang.id}-`));
		try {
			for (const [name, content] of Object.entries(lang.twoCallers)) {
				writeFileSync(join(dirTwo, name), content, "utf8");
			}
			for (const [name, content] of Object.entries(lang.oneCaller)) {
				writeFileSync(join(dirOne, name), content, "utf8");
			}
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dirTwo, "astcheck", args) });
			const repTwo = await lang.adapter.analyze(pi as ExtensionAPI, { unitDir: dirTwo, cwd: dirTwo, shallow: true });
			const badTwo = repTwo.ruleFindings.filter(f => f.rule === "fragment-file" || f.rule === "premature-file-split");
			assert.deepEqual(badTwo, [], `${lang.id}: 2-caller shared file must be exempt, got ${JSON.stringify(badTwo)}`);

			const repOne = await lang.adapter.analyze(pi as ExtensionAPI, { unitDir: dirOne, cwd: dirOne, shallow: true });
			const hitOne = repOne.ruleFindings.find(f => f.rule === "fragment-file" && f.file === lang.sharedName);
			assert.ok(hitOne, `${lang.id}: 1-caller cog=5 file must still fire fragment-file, got ${JSON.stringify(repOne.ruleFindings)}`);
		} finally {
			rmSync(dirTwo, { recursive: true, force: true });
			rmSync(dirOne, { recursive: true, force: true });
		}
	}
});

test("iter8 conformance #27: 1-method >=4-field parameter-bag struct/class fires type-lifetime error while 3-method cohesive scope passes across Go, Python, and TypeScript", async () => {
	const langs = [
		{
			id: "go",
			adapter: goAdapter,
			badFiles: {
				"setup.go": [
					"package p",
					"type externalRetrievalState struct {",
					"\tf1, f2, f3, f4, f5 int",
					"}",
					"func (s *externalRetrievalState) objectIDs() int { return s.f1 + s.f2 }",
					"func (s *externalRetrievalState) processResult() int { return s.objectIDs() + s.f3 + s.f4 + s.f5 }",
					"func Entry() int { s := &externalRetrievalState{f1: 1}; return s.processResult() }",
				].join("\n"),
			},
			goodFiles: {
				"setup.go": [
					"package p",
					"type sourceBuilder struct {",
					"\tf1, f2, f3, f4, f5, f6, f7, f8, f9, f10 int",
					"}",
					"func (b sourceBuilder) buildPrimary() int { return b.f1 + b.f2 + b.f3 }",
					"func (b sourceBuilder) buildFallback() int { return b.f4 + b.f5 + b.f6 }",
					"func (b sourceBuilder) buildExtra() int { return b.f7 + b.f8 + b.f9 + b.f10 }",
					"func Entry() int {",
					"\tb := sourceBuilder{f1: 1}",
					"\treturn b.buildPrimary() + b.buildFallback() + b.buildExtra()",
					"}",
				].join("\n"),
			},
		},
		{
			id: "python",
			adapter: pythonAdapter,
			badFiles: {
				"setup.py": [
					"class _RetrievalOptions:",
					"    f1: int",
					"    f2: int",
					"    f3: int",
					"    f4: int",
					"    f5: int",
					"    def _object_ids(self) -> int:",
					"        return self.f1 + self.f2",
					"    def build(self) -> int:",
					"        return self._object_ids() + self.f3 + self.f4 + self.f5",
					"def entry() -> int:",
					"    return _RetrievalOptions().build()",
				].join("\n"),
			},
			goodFiles: {
				"setup.py": [
					"class _SourceBuilder:",
					"    f1: int",
					"    f2: int",
					"    f3: int",
					"    f4: int",
					"    f5: int",
					"    f6: int",
					"    f7: int",
					"    f8: int",
					"    f9: int",
					"    f10: int",
					"    def build_primary(self) -> int:",
					"        return self.f1 + self.f2 + self.f3",
					"    def build_fallback(self) -> int:",
					"        return self.f4 + self.f5 + self.f6",
					"    def build_extra(self) -> int:",
					"        return self.f7 + self.f8 + self.f9 + self.f10",
					"def entry() -> int:",
					"    b = _SourceBuilder()",
					"    return b.build_primary() + b.build_fallback() + b.build_extra()",
				].join("\n"),
			},
		},
		{
			id: "ts",
			adapter: tsAdapter,
			badFiles: {
				"setup.ts": [
					"class ExternalRetrievalState {",
					"\tf1 = 0; f2 = 0; f3 = 0; f4 = 0; f5 = 0;",
					"\tobjectIDs(): number { return this.f1 + this.f2; }",
					"\tprocessResult(): number { return this.objectIDs() + this.f3 + this.f4 + this.f5; }",
					"}",
					"export function entry(): number { return new ExternalRetrievalState().processResult(); }",
				].join("\n"),
			},
			goodFiles: {
				"setup.ts": [
					"class SourceBuilder {",
					"\tf1 = 0; f2 = 0; f3 = 0; f4 = 0; f5 = 0; f6 = 0; f7 = 0; f8 = 0; f9 = 0; f10 = 0;",
					"\tbuildPrimary(): number { return this.f1 + this.f2 + this.f3; }",
					"\tbuildFallback(): number { return this.f4 + this.f5 + this.f6; }",
					"\tbuildExtra(): number { return this.f7 + this.f8 + this.f9 + this.f10; }",
					"}",
					"export function entry(): number {",
					"\tconst b = new SourceBuilder();",
					"\treturn b.buildPrimary() + b.buildFallback() + b.buildExtra();",
					"}",
				].join("\n"),
			},
		},
	];

	for (const lang of langs) {
		const dirBad = mkdtempSync(join(tmpdir(), `iter7-parambag-bad-${lang.id}-`));
		const dirGood = mkdtempSync(join(tmpdir(), `iter7-parambag-good-${lang.id}-`));
		try {
			for (const [name, content] of Object.entries(lang.badFiles)) writeFileSync(join(dirBad, name), content, "utf8");
			for (const [name, content] of Object.entries(lang.goodFiles)) writeFileSync(join(dirGood, name), content, "utf8");
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dirBad, "astcheck", args) });
			const repBad = await lang.adapter.analyze(pi as ExtensionAPI, { unitDir: dirBad, cwd: dirBad, shallow: true });
			const hitBad = repBad.ruleFindings.find(f => f.rule === "type-lifetime" && f.severity === "error" && f.value === 1);
			assert.ok(hitBad, `${lang.id}: expected 1-method >=4-field param-bag type-lifetime error, got ${JSON.stringify(repBad.ruleFindings)}`);

			const repGood = await lang.adapter.analyze(pi as ExtensionAPI, { unitDir: dirGood, cwd: dirGood, shallow: true });
			const hitGood = repGood.ruleFindings.find(f => f.rule === "type-lifetime" && f.severity === "error");
			assert.equal(hitGood, undefined, `${lang.id}: 3-method cohesive scope struct must NOT fire type-lifetime error, got ${JSON.stringify(hitGood)}`);
		} finally {
			rmSync(dirBad, { recursive: true, force: true });
			rmSync(dirGood, { recursive: true, force: true });
		}
	}
});

test("iter14-cross-language-conformance-unpack-only-return-bag-and-sibling-shared-helper-matrix", async () => {
	const bagLangs = [
		{
			id: "go",
			adapter: goAdapter,
			badFiles: {
				"go.mod": "module example.com/iter14bag\n\ngo 1.24\n",
				"bag.go": [
					"package p",
					"type resolvedTarget struct {",
					"\ttenant string",
					"\tregion string",
					"\tbucket string",
					"\tprefix string",
					"}",
					"func resolveTarget(id string) resolvedTarget {",
					"\treturn resolvedTarget{tenant: id, region: \"us\", bucket: \"b\", prefix: \"p\"}",
					"}",
					"func ReadTarget(id string) string {",
					"\tt := resolveTarget(id)",
					"\treturn t.tenant + \"/\" + t.region + \"/\" + t.bucket + \"/\" + t.prefix",
					"}",
					"func WriteTarget(id string) string {",
					"\tt := resolveTarget(id)",
					"\treturn t.bucket + \":\" + t.prefix",
					"}",
				].join("\n"),
			},
			goodFiles: {
				"go.mod": "module example.com/iter14bagok\n\ngo 1.24\n",
				"bag.go": [
					"package p",
					"type item struct {",
					"\ttenant string",
					"\tregion string",
					"\tbucket string",
					"\tprefix string",
					"}",
					"func listItems(id string) []item {",
					"\treturn []item{{tenant: id, region: \"us\", bucket: \"b\", prefix: \"p\"}}",
					"}",
					"func CountItems(id string) int {",
					"\treturn len(listItems(id))",
					"}",
				].join("\n"),
			},
		},
		{
			id: "python",
			adapter: pythonAdapter,
			badFiles: {
				"bag.py": [
					"class _ResolvedTarget:",
					"    tenant: str",
					"    region: str",
					"    bucket: str",
					"    prefix: str",
					"    def __init__(self, tenant: str, region: str, bucket: str, prefix: str) -> None:",
					"        self.tenant = tenant",
					"        self.region = region",
					"        self.bucket = bucket",
					"        self.prefix = prefix",
					"def _resolve_target(item_id: str) -> _ResolvedTarget:",
					"    return _ResolvedTarget(item_id, 'us', 'b', 'p')",
					"def read_target(item_id: str) -> str:",
					"    t = _resolve_target(item_id)",
					"    return f'{t.tenant}/{t.region}/{t.bucket}/{t.prefix}'",
					"def write_target(item_id: str) -> str:",
					"    t = _resolve_target(item_id)",
					"    return f'{t.bucket}:{t.prefix}'",
				].join("\n"),
			},
			goodFiles: {
				"bag.py": [
					"class _Item:",
					"    tenant: str",
					"    region: str",
					"    bucket: str",
					"    prefix: str",
					"    def __init__(self, tenant: str, region: str, bucket: str, prefix: str) -> None:",
					"        self.tenant = tenant",
					"        self.region = region",
					"        self.bucket = bucket",
					"        self.prefix = prefix",
					"def _list_items(item_id: str) -> list[_Item]:",
					"    return [_Item(item_id, 'us', 'b', 'p')]",
					"def count_items(item_id: str) -> int:",
					"    return len(_list_items(item_id))",
				].join("\n"),
			},
		},
		{
			id: "ts",
			adapter: tsAdapter,
			badFiles: {
				"bag.ts": [
					"class ResolvedTarget {",
					"\ttenant: string;",
					"\tregion: string;",
					"\tbucket: string;",
					"\tprefix: string;",
					"\tconstructor(tenant: string, region: string, bucket: string, prefix: string) {",
					"\t\tthis.tenant = tenant;",
					"\t\tthis.region = region;",
					"\t\tthis.bucket = bucket;",
					"\t\tthis.prefix = prefix;",
					"\t}",
					"}",
					"function resolveTarget(id: string): ResolvedTarget {",
					"\treturn new ResolvedTarget(id, \"us\", \"b\", \"p\");",
					"}",
					"export function readTarget(id: string): string {",
					"\tconst t = resolveTarget(id);",
					"\treturn `${t.tenant}/${t.region}/${t.bucket}/${t.prefix}`;",
					"}",
					"export function writeTarget(id: string): string {",
					"\tconst t = resolveTarget(id);",
					"\treturn `${t.bucket}:${t.prefix}`;",
					"}",
				].join("\n"),
			},
			goodFiles: {
				"bag.ts": [
					"class Item {",
					"\ttenant: string;",
					"\tregion: string;",
					"\tbucket: string;",
					"\tprefix: string;",
					"\tconstructor(tenant: string, region: string, bucket: string, prefix: string) {",
					"\t\tthis.tenant = tenant;",
					"\t\tthis.region = region;",
					"\t\tthis.bucket = bucket;",
					"\t\tthis.prefix = prefix;",
					"\t}",
					"}",
					"function listItems(id: string): Item[] {",
					"\treturn [new Item(id, \"us\", \"b\", \"p\")];",
					"}",
					"interface ExecResult { code: number; stdout: string; stderr: string }",
					"function execCmd(id: string): ExecResult { return { code: 0, stdout: id, stderr: \"\" }; }",
					"export function countItems(id: string): number {",
					"\tconst r = execCmd(id);",
					"\treturn listItems(r.stdout).length + r.code;",
					"}",
				].join("\n"),
			},
		},
	];

	for (const lang of bagLangs) {
		const dirBad = mkdtempSync(join(tmpdir(), `iter14-bag-bad-${lang.id}-`));
		const dirGood = mkdtempSync(join(tmpdir(), `iter14-bag-good-${lang.id}-`));
		try {
			for (const [name, content] of Object.entries(lang.badFiles)) writeFileSync(join(dirBad, name), content, "utf8");
			for (const [name, content] of Object.entries(lang.goodFiles)) writeFileSync(join(dirGood, name), content, "utf8");
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dirBad, "astcheck", args) });
			const repBad = await lang.adapter.analyze(pi as ExtensionAPI, { unitDir: dirBad, cwd: dirBad, shallow: true });
			const hitBad = repBad.ruleFindings.find(f => f.rule === "type-lifetime" && f.severity === "error" && f.message.includes("unpacked by callers"));
			assert.ok(hitBad, `${lang.id}: expected unpack-only return-bag type-lifetime error, got ${JSON.stringify(repBad.ruleFindings)}`);

			const repGood = await lang.adapter.analyze(pi as ExtensionAPI, { unitDir: dirGood, cwd: dirGood, shallow: true });
			const hitGood = repGood.ruleFindings.find(f => f.rule === "type-lifetime" && f.message.includes("unpacked by callers"));
			assert.equal(hitGood, undefined, `${lang.id}: slice/list/array return must NOT fire unpack-only type-lifetime, got ${JSON.stringify(hitGood)}`);
		} finally {
			rmSync(dirBad, { recursive: true, force: true });
			rmSync(dirGood, { recursive: true, force: true });
		}
	}

	const matrixLangs = [
		{
			id: "go",
			adapter: goAdapter,
			siblingSubstr: "TestDeleteItem|store_test.go:TestGetItem",
			files: {
				"go.mod": "module example.com/iter14sib\n\ngo 1.24\n",
				"store.go": [
					"package p",
					"import \"errors\"",
					"func buildKey(ns, id string) (string, error) {",
					"\tif ns == \"\" { return \"\", errors.New(\"empty ns\") }",
					"\tif id == \"\" { return \"\", errors.New(\"empty id\") }",
					"\treturn ns + \":\" + id, nil",
					"}",
					"func GetItem(ns, id string) (string, error) {",
					"\tk, err := buildKey(ns, id)",
					"\tif err != nil { return \"\", err }",
					"\treturn \"get:\" + k, nil",
					"}",
					"func DeleteItem(ns, id string) (string, error) {",
					"\tk, err := buildKey(ns, id)",
					"\tif err != nil { return \"\", err }",
					"\treturn \"del:\" + k, nil",
					"}",
				].join("\n"),
				"store_test.go": [
					"package p",
					"import \"testing\"",
					"func TestBuildKey(t *testing.T) {",
					"\tcases := []struct{ name, ns, id string; wantErr bool }{",
					"\t\t{\"empty-ns\", \"\", \"1\", true},",
					"\t\t{\"empty-id\", \"a\", \"\", true},",
					"\t\t{\"valid\", \"a\", \"1\", false},",
					"\t}",
					"\tfor _, tc := range cases {",
					"\t\tt.Run(tc.name, func(t *testing.T) {",
					"\t\t\tgot, err := buildKey(tc.ns, tc.id)",
					"\t\t\tif (err != nil) != tc.wantErr { t.Fatalf(\"err=%v\", err) }",
					"\t\t\tif !tc.wantErr && got == \"\" { t.Fatalf(\"empty\") }",
					"\t\t})",
					"\t}",
					"}",
					"func TestGetItem(t *testing.T) {",
					"\tcases := []struct{ name, ns, id string; wantErr bool }{",
					"\t\t{\"empty-ns\", \"\", \"1\", true},",
					"\t\t{\"empty-id\", \"a\", \"\", true},",
					"\t\t{\"valid\", \"a\", \"1\", false},",
					"\t}",
					"\tfor _, tc := range cases {",
					"\t\tt.Run(tc.name, func(t *testing.T) {",
					"\t\t\tgot, err := GetItem(tc.ns, tc.id)",
					"\t\t\tif (err != nil) != tc.wantErr { t.Fatalf(\"err=%v\", err) }",
					"\t\t\tif !tc.wantErr && got == \"\" { t.Fatalf(\"empty\") }",
					"\t\t})",
					"\t}",
					"}",
					"func TestDeleteItem(t *testing.T) {",
					"\tcases := []struct{ name, ns, id string; wantErr bool }{",
					"\t\t{\"empty-ns\", \"\", \"1\", true},",
					"\t\t{\"empty-id\", \"a\", \"\", true},",
					"\t\t{\"valid\", \"a\", \"1\", false},",
					"\t}",
					"\tfor _, tc := range cases {",
					"\t\tt.Run(tc.name, func(t *testing.T) {",
					"\t\t\tgot, err := DeleteItem(tc.ns, tc.id)",
					"\t\t\tif (err != nil) != tc.wantErr { t.Fatalf(\"err=%v\", err) }",
					"\t\t\tif !tc.wantErr && got == \"\" { t.Fatalf(\"empty\") }",
					"\t\t})",
					"\t}",
					"}",
				].join("\n"),
			},
		},
		{
			id: "python",
			adapter: pythonAdapter,
			siblingSubstr: "test_delete_item|test_store.py:test_get_item",
			files: {
				"store.py": [
					"def _build_key(ns: str, item_id: str) -> str:",
					"    if not ns:",
					"        raise ValueError('empty ns')",
					"    if not item_id:",
					"        raise ValueError('empty id')",
					"    return f'{ns}:{item_id}'",
					"def get_item(ns: str, item_id: str) -> str:",
					"    k = _build_key(ns, item_id)",
					"    return f'get:{k}'",
					"def delete_item(ns: str, item_id: str) -> str:",
					"    k = _build_key(ns, item_id)",
					"    return f'del:{k}'",
				].join("\n"),
				"test_store.py": [
					"import pytest",
					"from store import _build_key, get_item, delete_item",
					"@pytest.mark.parametrize('ns,item_id,want_err', [('', '1', True), ('a', '', True), ('a', '1', False)])",
					"def test_build_key(ns: str, item_id: str, want_err: bool) -> None:",
					"    if want_err:",
					"        with pytest.raises(ValueError):",
					"            _build_key(ns, item_id)",
					"    else:",
					"        got = _build_key(ns, item_id)",
					"        assert got != ''",
					"@pytest.mark.parametrize('ns,item_id,want_err', [('', '1', True), ('a', '', True), ('a', '1', False)])",
					"def test_get_item(ns: str, item_id: str, want_err: bool) -> None:",
					"    if want_err:",
					"        with pytest.raises(ValueError):",
					"            get_item(ns, item_id)",
					"    else:",
					"        got = get_item(ns, item_id)",
					"        assert got != ''",
					"@pytest.mark.parametrize('ns,item_id,want_err', [('', '1', True), ('a', '', True), ('a', '1', False)])",
					"def test_delete_item(ns: str, item_id: str, want_err: bool) -> None:",
					"    if want_err:",
					"        with pytest.raises(ValueError):",
					"            delete_item(ns, item_id)",
					"    else:",
					"        got = delete_item(ns, item_id)",
					"        assert got != ''",
				].join("\n"),
			},
		},
		{
			id: "ts",
			adapter: tsAdapter,
			siblingSubstr: "TestDeleteItem|store.test.ts:TestGetItem",
			files: {
				"store.ts": [
					"export function _buildKey(ns: string, id: string): string {",
					"\tif (!ns) throw new Error(\"empty ns\");",
					"\tif (!id) throw new Error(\"empty id\");",
					"\treturn `${ns}:${id}`;",
					"}",
					"export function getItem(ns: string, id: string): string {",
					"\tconst k = _buildKey(ns, id);",
					"\treturn `get:${k}`;",
					"}",
					"export function deleteItem(ns: string, id: string): string {",
					"\tconst k = _buildKey(ns, id);",
					"\treturn `del:${k}`;",
					"}",
				].join("\n"),
				"store.test.ts": [
					"import { _buildKey, getItem, deleteItem } from \"./store\";",
					"function TestBuildKey(): void {",
					"\tconst cases = [{ ns: \"\", id: \"1\", wantErr: true }, { ns: \"a\", id: \"\", wantErr: true }, { ns: \"a\", id: \"1\", wantErr: false }];",
					"\tfor (const tc of cases) {",
					"\t\tif (tc.wantErr) {",
					"\t\t\ttry { _buildKey(tc.ns, tc.id); } catch (e) { if (!e) throw new Error(\"err\"); }",
					"\t\t} else {",
					"\t\t\tconst got = _buildKey(tc.ns, tc.id);",
					"\t\t\tif (!got) throw new Error(\"empty\");",
					"\t\t}",
					"\t}",
					"}",
					"function TestGetItem(): void {",
					"\tconst cases = [{ ns: \"\", id: \"1\", wantErr: true }, { ns: \"a\", id: \"\", wantErr: true }, { ns: \"a\", id: \"1\", wantErr: false }];",
					"\tfor (const tc of cases) {",
					"\t\tif (tc.wantErr) {",
					"\t\t\ttry { getItem(tc.ns, tc.id); } catch (e) { if (!e) throw new Error(\"err\"); }",
					"\t\t} else {",
					"\t\t\tconst got = getItem(tc.ns, tc.id);",
					"\t\t\tif (!got) throw new Error(\"empty\");",
					"\t\t}",
					"\t}",
					"}",
					"function TestDeleteItem(): void {",
					"\tconst cases = [{ ns: \"\", id: \"1\", wantErr: true }, { ns: \"a\", id: \"\", wantErr: true }, { ns: \"a\", id: \"1\", wantErr: false }];",
					"\tfor (const tc of cases) {",
					"\t\tif (tc.wantErr) {",
					"\t\t\ttry { deleteItem(tc.ns, tc.id); } catch (e) { if (!e) throw new Error(\"err\"); }",
					"\t\t} else {",
					"\t\t\tconst got = deleteItem(tc.ns, tc.id);",
					"\t\t\tif (!got) throw new Error(\"empty\");",
					"\t\t}",
					"\t}",
					"}",
				].join("\n"),
			},
		},
	];

	for (const lang of matrixLangs) {
		const dir = mkdtempSync(join(tmpdir(), `iter14-sib-${lang.id}-`));
		try {
			for (const [name, content] of Object.entries(lang.files)) writeFileSync(join(dir, name), content, "utf8");
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args) });
			const rep = await lang.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
			const hits = rep.ruleFindings.filter(f => f.rule === "duplicate-test-matrix" && f.severity === "advisory");
			assert.equal(hits.length, 3, `${lang.id}: expected 3 duplicate-test-matrix advisories (including sibling pair), got ${JSON.stringify(hits)}`);
			const sibling = hits.find(h => (h.symbol || "").includes(lang.siblingSubstr));
			assert.ok(sibling, `${lang.id}: expected sibling pair containing ${lang.siblingSubstr}, got ${JSON.stringify(hits.map(h => h.symbol))}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("iter15 cross-language conformance: no-hardcoded-path, unmerged-target-tests, and dup-code spanA/spanB", async () => {
	const badTilde = "~" + "/.omp/config.yml";
	const badMac = "/" + "Users/alice/work/app";
	const badPrivTmp = "/" + "private/var/folders/ab/cd/T/out.json";
	const okDevNull = "/dev/null";
	const okBareTilde = "~" + "/";
	const okTildeDoc = "~" + "/...";
	const okLinuxbrew = "/" + "home/linuxbrew/.linuxbrew/bin";

	const langs = [
		{
			id: "go",
			adapter: goAdapter,
			targetSym: "calc_test.go:Parse",
			files: {
				"paths.go": [
					"package p",
					`func BadPaths() []string { return []string{"${badTilde}", "${badMac}", "${badPrivTmp}"} }`,
					`func GoodPaths() []string { return []string{"${okDevNull}", "${okBareTilde}", "${okTildeDoc}", "${okLinuxbrew}"} }`,
				].join("\n"),
				"dup_a.go": [
					"package p",
					"func DupA(x int) int {",
					"\tif x < 0 {",
					"\t\treturn -x",
					"\t}",
					"\treturn x * 2",
					"}",
				].join("\n"),
				"dup_b.go": [
					"package p",
					"func DupB(x int) int {",
					"\tif x < 0 {",
					"\t\treturn -x",
					"\t}",
					"\treturn x * 2",
					"}",
				].join("\n"),
				"calc.go": [
					"package p",
					"func Parse(s string) int { return len(s) }",
					"func Format(n int) int { return n + 1 }",
				].join("\n"),
				"calc_test.go": [
					"package p",
					'import "testing"',
					'func TestParseEmpty(t *testing.T) { if Parse("") != 0 { t.Fail() } }',
					'func TestParseShort(t *testing.T) { if Parse("ab") != 2 { t.Fail() } }',
					'func TestParseLong(t *testing.T) { if Parse("abcd") != 4 { t.Fail() } }',
					"func TestFormatZero(t *testing.T) { if Format(0) != 1 { t.Fail() } }",
					"func TestFormatOne(t *testing.T) { if Format(1) != 2 { t.Fail() } }",
				].join("\n"),
			},
		},
		{
			id: "python",
			adapter: pythonAdapter,
			targetSym: "test_calc.py:parse",
			files: {
				"paths.py": [
					`def bad_paths() -> list[str]: return ["${badTilde}", "${badMac}", "${badPrivTmp}"]`,
					`def good_paths() -> list[str]: return ["${okDevNull}", "${okBareTilde}", "${okTildeDoc}", "${okLinuxbrew}"]`,
				].join("\n"),
				"dup_a.py": [
					"def dup_a(x: int) -> int:",
					"    if x < 0:",
					"        return -x",
					"    return x * 2",
				].join("\n"),
				"dup_b.py": [
					"def dup_b(x: int) -> int:",
					"    if x < 0:",
					"        return -x",
					"    return x * 2",
				].join("\n"),
				"calc.py": [
					"def parse(s: str) -> int: return len(s)",
					"def fmt(n: int) -> int: return n + 1",
				].join("\n"),
				"test_calc.py": [
					"from calc import parse, fmt",
					'def test_parse_empty() -> None: assert parse("") == 0',
					'def test_parse_short() -> None: assert parse("ab") == 2',
					'def test_parse_long() -> None: assert parse("abcd") == 4',
					"def test_fmt_zero() -> None: assert fmt(0) == 1",
					"def test_fmt_one() -> None: assert fmt(1) == 2",
				].join("\n"),
			},
		},
		{
			id: "ts",
			adapter: tsAdapter,
			targetSym: "calc.test.ts:parse",
			files: {
				"paths.ts": [
					`export function badPaths(): string[] { return ["${badTilde}", "${badMac}", "${badPrivTmp}"]; }`,
					`export function goodPaths(): string[] { return ["${okDevNull}", "${okBareTilde}", "${okTildeDoc}", "${okLinuxbrew}"]; }`,
				].join("\n"),
				"dup_a.ts": [
					"export function dupA(x: number): number {",
					"\tif (x < 0) {",
					"\t\treturn -x;",
					"\t}",
					"\treturn x * 2;",
					"}",
				].join("\n"),
				"dup_b.ts": [
					"export function dupB(x: number): number {",
					"\tif (x < 0) {",
					"\t\treturn -x;",
					"\t}",
					"\treturn x * 2;",
					"}",
				].join("\n"),
				"calc.ts": [
					"export function parse(s: string): number { return s.length; }",
					"export function fmt(n: number): number { return n + 1; }",
				].join("\n"),
				"calc.test.ts": [
					'import { parse, fmt } from "./calc";',
					'test("parse-empty", () => { if (parse("") !== 0) throw new Error("bad"); });',
					'test("parse-short", () => { if (parse("ab") !== 2) throw new Error("bad"); });',
					'test("parse-long", () => { if (parse("abcd") !== 4) throw new Error("bad"); });',
					'test("fmt-zero", () => { if (fmt(0) !== 1) throw new Error("bad"); });',
					'test("fmt-one", () => { if (fmt(1) !== 2) throw new Error("bad"); });',
				].join("\n"),
			},
		},
		{
			id: "sh",
			adapter: shAdapter,
			targetSym: "calc_test.bats:parse_val",
			files: {
				"paths.sh": [
					"#!/usr/bin/env bash",
					"set -euo pipefail",
					`bad_paths() { printf '%s\\n' "${badTilde}" "${badMac}" "${badPrivTmp}"; }`,
					`good_paths() { printf '%s\\n' "${okDevNull}" "${okBareTilde}" "${okTildeDoc}" "${okLinuxbrew}"; }`,
					"bad_paths",
					"good_paths",
				].join("\n"),
				"dup_a.sh": [
					"#!/usr/bin/env bash",
					"set -euo pipefail",
					"dup_a() {",
					"\tlocal x=\"$1\"",
					"\tif [[ \"$x\" -lt 0 ]]; then",
					"\t\techo \"$((-x))\"",
					"\t\treturn 0",
					"\tfi",
					"\techo \"$((x * 2))\"",
					"}",
					"dup_a 3",
				].join("\n"),
				"dup_b.sh": [
					"#!/usr/bin/env bash",
					"set -euo pipefail",
					"dup_b() {",
					"\tlocal x=\"$1\"",
					"\tif [[ \"$x\" -lt 0 ]]; then",
					"\t\techo \"$((-x))\"",
					"\t\treturn 0",
					"\tfi",
					"\techo \"$((x * 2))\"",
					"}",
					"dup_b 3",
				].join("\n"),
				"calc_test.bats": [
					"#!/usr/bin/env bats",
					'@test "parse-empty" { run parse_val ""; [ "$status" -eq 0 ]; }',
					'@test "parse-short" { run parse_val "ab"; [ "$status" -eq 0 ]; }',
					'@test "parse-long" { run parse_val "abcd"; [ "$status" -eq 0 ]; }',
					'@test "fmt-zero" { run fmt_val 0; [ "$status" -eq 0 ]; }',
					'@test "fmt-one" { run fmt_val 1; [ "$status" -eq 0 ]; }',
				].join("\n"),
			},
		},
	];

	for (const lang of langs) {
		const dir = mkdtempSync(join(tmpdir(), `iter15-conf-${lang.id}-`));
		try {
			for (const [name, content] of Object.entries(lang.files)) writeFileSync(join(dir, name), content, "utf8");
			const { pi } = makePi({ astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args) });
			const rep = await lang.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });

			const pathHits = rep.ruleFindings.filter(f => f.rule === "no-hardcoded-path" && f.severity === "error");
			assert.equal(pathHits.length, 3, `${lang.id}: expected 3 no-hardcoded-path errors, got ${JSON.stringify(pathHits)}`);

			const unmergedHits = rep.ruleFindings.filter(f => f.rule === "unmerged-target-tests" && f.severity === "advisory");
			assert.equal(unmergedHits.length, 1, `${lang.id}: expected 1 unmerged-target-tests advisory, got ${JSON.stringify(unmergedHits)}`);
			assert.equal(unmergedHits[0].symbol, lang.targetSym, `${lang.id}: unexpected symbol ${unmergedHits[0].symbol}`);
			assert.equal(unmergedHits[0].value, 3, `${lang.id}: unexpected value ${unmergedHits[0].value}`);

			const dupHit = rep.ruleFindings.find(f => f.rule === "dup-code" && (f.source || "").includes("exact-body"));
			assert.ok(dupHit, `${lang.id}: expected exact-body dup-code finding, got ${JSON.stringify(rep.ruleFindings)}`);
			assert.ok(dupHit.spanA && dupHit.spanB, `${lang.id}: expected spanA and spanB on dup-code finding, got ${JSON.stringify(dupHit)}`);
			assert.ok(dupHit.spanA.startLine > 0 && dupHit.spanA.endLine >= dupHit.spanA.startLine, `${lang.id}: invalid spanA ${JSON.stringify(dupHit.spanA)}`);
			assert.ok(dupHit.spanB.startLine > 0 && dupHit.spanB.endLine >= dupHit.spanB.startLine, `${lang.id}: invalid spanB ${JSON.stringify(dupHit.spanB)}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("iter18-four-language-wide-return-tuple-conformance", async () => {
	const tupleLangs = [
		{
			id: "go",
			adapter: goAdapter,
			files: {
				"go.mod": "module example.com/tuple4\n\ngo 1.24\n",
				"plan.go": [
					"package p",
					"func buildPlan(id string) (string, string, string, int) {",
					"\treturn id, \"us\", \"prod\", 8080",
					"}",
					"func Run(id string) int {",
					"\ta, b, c, port := buildPlan(id)",
					"\treturn len(a) + len(b) + len(c) + port",
					"}",
				].join("\n"),
			},
			wantSym: "buildPlan",
		},
		{
			id: "python",
			adapter: pythonAdapter,
			files: {
				"plan.py": [
					"def _build_plan(item_id: str) -> tuple[str, str, str, int]:",
					"    return item_id, 'us', 'prod', 8080",
					"",
					"def run_plan(item_id: str) -> int:",
					"    a, b, c, port = _build_plan(item_id)",
					"    return len(a) + len(b) + len(c) + port",
				].join("\n"),
			},
			wantSym: "_build_plan",
		},
		{
			id: "ts",
			adapter: tsAdapter,
			files: {
				"plan.ts": [
					"function buildPlan(id: string): [string, string, string, number] {",
					"\treturn [id, 'us', 'prod', 8080];",
					"}",
					"export function runPlan(id: string): number {",
					"\tconst [a, b, c, port] = buildPlan(id);",
					"\treturn a.length + b.length + c.length + port;",
					"}",
				].join("\n"),
			},
			wantSym: "buildPlan",
		},
		{
			id: "sh",
			adapter: shAdapter,
			files: {
				"plan.sh": [
					"#!/usr/bin/env bash",
					"set -euo pipefail",
					"_build_plan() {",
					"\tprintf '%s %s %s %s\\n' \"$1\" us prod 8080",
					"}",
					"run_plan() {",
					"\tlocal a b c port",
					"\tread -r a b c port <<< \"$(_build_plan api)\"",
					"\tprintf '%s:%s:%s:%s\\n' \"$a\" \"$b\" \"$c\" \"$port\"",
					"}",
					"run_plan",
				].join("\n"),
			},
			wantSym: "_build_plan",
		},
	];

	for (const lang of tupleLangs) {
		const dir = mkdtempSync(join(tmpdir(), `iter18-tuple-${lang.id}-`));
		try {
			for (const [name, content] of Object.entries(lang.files)) writeFileSync(join(dir, name), content, "utf8");
			const { pi } = makePi({
				astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args),
				shcheck: (args, cwd) => runCommand(cwd || dir, "shcheck", args),
			});
			const rep = await lang.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
			const hit = rep.ruleFindings.find(f => f.rule === "wide-return-tuple" && f.severity === "advisory");
			assert.ok(hit, `${lang.id}: expected wide-return-tuple advisory, got ${JSON.stringify(rep.ruleFindings)}`);
			assert.equal(hit.symbol, lang.wantSym, `${lang.id}: unexpected symbol ${hit.symbol}`);
			assert.equal(hit.value, 4, `${lang.id}: expected tuple width 4, got ${hit.value}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("cross-language-prod-types-and-unpack-return-bag-conformance", async () => {
	const cases = [
		{
			id: "go",
			adapter: goAdapter,
			files: {
				"a.go": [
					"package p",
					"type matchBag struct { a, b, c int; Found bool }",
					"type sharedScope struct { x int }",
					"func (s *sharedScope) stepOne() int { return s.x }",
					"func (s *sharedScope) stepTwo() int { return s.x + 1 }",
					"func buildBag(v int) matchBag { return matchBag{a: v, b: v + 1, c: v + 2, Found: v > 0} }",
					"func Run(v int) int {",
					"\tbag := buildBag(v)",
					"\ts := &sharedScope{x: bag.a}",
					"\tif bag.Found { return s.stepOne() + bag.b + bag.c }",
					"\treturn s.stepTwo()",
					"}",
				].join("\n"),
			},
			bagName: "matchBag",
			scopeName: "sharedScope",
			expectedMethods: ["stepOne", "stepTwo"],
			expectedStatus: ["Found"],
		},
		{
			id: "python",
			adapter: pythonAdapter,
			files: {
				"a.py": [
					"class _MatchBag:",
					"    a: int",
					"    b: int",
					"    c: int",
					"    found: bool",
					"    def __init__(self, a: int, b: int, c: int, found: bool) -> None:",
					"        self.a = a",
					"        self.b = b",
					"        self.c = c",
					"        self.found = found",
					"",
					"class _SharedScope:",
					"    x: int",
					"    def __init__(self, x: int) -> None:",
					"        self.x = x",
					"    def step_one(self) -> int:",
					"        return self.x",
					"    def step_two(self) -> int:",
					"        return self.x + 1",
					"",
					"def _build_bag(v: int) -> _MatchBag:",
					"    return _MatchBag(v, v + 1, v + 2, v > 0)",
					"",
					"def run(v: int) -> int:",
					"    bag = _build_bag(v)",
					"    scope = _SharedScope(bag.a)",
					"    if bag.found:",
					"        return scope.step_one() + bag.b + bag.c",
					"    return scope.step_two()",
				].join("\n"),
			},
			bagName: "_MatchBag",
			scopeName: "_SharedScope",
			expectedMethods: ["step_one", "step_two"],
			expectedStatus: ["found"],
		},
		{
			id: "ts",
			adapter: tsAdapter,
			files: {
				"a.ts": [
					"class MatchBag {",
					"\ta = 0;",
					"\tb = 0;",
					"\tc = 0;",
					"\tfound: boolean = false;",
					"}",
					"class SharedScope {",
					"\tx = 0;",
					"\tstepOne(): number { return this.x; }",
					"\tstepTwo(): number { return this.x + 1; }",
					"}",
					"function buildBag(v: number): MatchBag {",
					"\tconst bag = new MatchBag();",
					"\tbag.a = v; bag.b = v + 1; bag.c = v + 2; bag.found = v > 0;",
					"\treturn bag;",
					"}",
					"export function run(v: number): number {",
					"\tconst bag = buildBag(v);",
					"\tconst scope = new SharedScope();",
					"\tscope.x = bag.a;",
					"\treturn bag.found ? scope.stepOne() + bag.b + bag.c : scope.stepTwo();",
					"}",
				].join("\n"),
			},
			bagName: "MatchBag",
			scopeName: "SharedScope",
			expectedMethods: ["stepOne", "stepTwo"],
			expectedStatus: ["found"],
		},
	];

	for (const tc of cases) {
		const dir = mkdtempSync(join(tmpdir(), `iter29-prodtypes-${tc.id}-`));
		try {
			for (const [name, content] of Object.entries(tc.files)) writeFileSync(join(dir, name), content, "utf8");
			const { pi } = makePi({
				astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args),
				shcheck: (args, cwd) => runCommand(cwd || dir, "shcheck", args),
			});
			const rep = await tc.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir });
			assert.ok(Array.isArray(rep.prodTypes), `${tc.id}: expected prodTypes array`);
			const bagType = rep.prodTypes!.find(t => t.name === tc.bagName);
			const scopeType = rep.prodTypes!.find(t => t.name === tc.scopeName);
			assert.ok(bagType, `${tc.id}: missing ${tc.bagName} in ${JSON.stringify(rep.prodTypes)}`);
			assert.deepEqual(bagType!.statusFields, tc.expectedStatus);
			assert.ok(scopeType, `${tc.id}: missing ${tc.scopeName} in ${JSON.stringify(rep.prodTypes)}`);
			assert.deepEqual(scopeType!.methods, tc.expectedMethods);

			const unpackHit = rep.ruleFindings.find(f => f.rule === "type-lifetime" && f.symbol === tc.bagName);
			assert.ok(unpackHit, `${tc.id}: expected unpack-return-bag finding on ${tc.bagName}`);
			assert.match(unpackHit!.source ?? "", /:type-lifetime:unpack-return-bag$/);
			const guardHits = guardViolations(null, rep, false);
			assert.ok(
				guardHits.some(v => v.includes(tc.bagName) && v.includes("[84%] type-lifetime")),
				`${tc.id}: expected unpack-return-bag to surface immediately in guardViolations, got ${JSON.stringify(guardHits)}`,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("polymorphic-interfaces-protocols-inheritance-and-sorters-never-trigger-parallel-method-structs", async () => {
	const cases = [
		{
			id: "go",
			adapter: goAdapter,
			files: {
				"store.go": [
					"package p",
					"type store interface { get() int; put(v int) }",
					"type memStore struct { v int }",
					"func (m *memStore) get() int { return m.v }",
					"func (m *memStore) put(v int) { m.v = v }",
					"type diskStore struct { path string; cached int }",
					"func (d *diskStore) get() int { return len(d.path) + d.cached }",
					"func (d *diskStore) put(v int) { d.cached = v }",
					"type byScore []int",
					"func (s byScore) Len() int { return len(s) }",
					"func (s byScore) Less(i, j int) bool { return s[i] < s[j] }",
					"func (s byScore) Swap(i, j int) { s[i], s[j] = s[j], s[i] }",
					"type byRank []int",
					"func (r byRank) Len() int { return len(r) }",
					"func (r byRank) Less(i, j int) bool { return r[i] > r[j] }",
					"func (r byRank) Swap(i, j int) { r[i], r[j] = r[j], r[i] }",
					"func Use(v int) int {",
					"\tvar a store = &memStore{}",
					"\tvar b store = &diskStore{path: \"x\"}",
					"\ta.put(v); b.put(v)",
					"\treturn a.get() + b.get()",
					"}",
				].join("\n"),
			},
		},
		{
			id: "python",
			adapter: pythonAdapter,
			files: {
				"store.py": [
					"from typing import Protocol",
					"",
					"class _Store(Protocol):",
					"    def fetch(self) -> int: ...",
					"    def save(self, v: int) -> None: ...",
					"",
					"class _MemStore:",
					"    v: int",
					"    def __init__(self) -> None: self.v = 0",
					"    def fetch(self) -> int: return self.v",
					"    def save(self, v: int) -> None: self.v = v",
					"",
					"class _DiskStore:",
					"    path: str",
					"    cached: int",
					"    def __init__(self, path: str) -> None:",
					"        self.path = path",
					"        self.cached = 0",
					"    def fetch(self) -> int: return len(self.path) + self.cached",
					"    def save(self, v: int) -> None: self.cached = v",
					"",
					"class _BaseRunner:",
					"    def step_a(self) -> int: return 1",
					"    def step_b(self) -> int: return 2",
					"",
					"class _FastRunner(_BaseRunner):",
					"    def step_a(self) -> int: return 10",
					"    def step_b(self) -> int: return 20",
					"",
					"def use_all(v: int) -> int:",
					"    a: _Store = _MemStore()",
					"    b: _Store = _DiskStore('p')",
					"    a.save(v); b.save(v)",
					"    r = _FastRunner()",
					"    return a.fetch() + b.fetch() + r.step_a() + r.step_b()",
				].join("\n"),
			},
		},
		{
			id: "ts",
			adapter: tsAdapter,
			files: {
				"store.ts": [
					"interface Store { fetch(): number; save(v: number): void; }",
					"class MemStore implements Store {",
					"\tv = 0;",
					"\tfetch(): number { return this.v; }",
					"\tsave(v: number): void { this.v = v; }",
					"}",
					"class DiskStore implements Store {",
					"\tpath = 'x';",
					"\tcached = 0;",
					"\tfetch(): number { return this.path.length + this.cached; }",
					"\tsave(v: number): void { this.cached = v; }",
					"}",
					"class BaseRunner {",
					"\tstepA(): number { return 1; }",
					"\tstepB(): number { return 2; }",
					"}",
					"class FastRunner extends BaseRunner {",
					"\tstepA(): number { return 10; }",
					"\tstepB(): number { return 20; }",
					"}",
					"export function useAll(v: number): number {",
					"\tconst a: Store = new MemStore();",
					"\tconst b: Store = new DiskStore();",
					"\ta.save(v); b.save(v);",
					"\tconst r = new FastRunner();",
					"\treturn a.fetch() + b.fetch() + r.stepA() + r.stepB();",
					"}",
				].join("\n"),
			},
		},
	];

	for (const tc of cases) {
		const dir = mkdtempSync(join(tmpdir(), `iter30-poly-${tc.id}-`));
		try {
			for (const [name, content] of Object.entries(tc.files)) writeFileSync(join(dir, name), content, "utf8");
			const { pi } = makePi({
				astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args),
				shcheck: (args, cwd) => runCommand(cwd || dir, "shcheck", args),
			});
			const base = emptyQualityReport();
			const rep = await tc.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir });
			const delta = diffReports(base, rep);
			const parHits = delta.added_rule_findings.filter(f => f.rule === "parallel-method-structs");
			assert.deepEqual(
				parHits,
				[],
				`${tc.id}: polymorphic types must not trigger parallel-method-structs, got ${JSON.stringify(parHits)}`,
			);
			const errParallelMethod = delta.added_rule_findings.filter(
				f => f.source?.endsWith(":parallel-method") && f.severity === "error",
			);
			assert.deepEqual(errParallelMethod, [], `${tc.id}: polymorphic types must not trigger error-severity :parallel-method`);
			const guardHits = guardViolations(base, rep, false).filter(
				v => v.includes("parallel-method-structs") || v.includes(":parallel-method"),
			);
			assert.deepEqual(guardHits, [], `${tc.id}: guardViolations must not flag polymorphic types`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("four-language conformance: no-hardcoded-endpoint, no-hardcoded-path, no-hardcoded-credential, no-hardcoded-port, and no-test-sleep", async () => {
	const cases = [
		{
			id: "go",
			adapter: goAdapter,
			files: {
				"go.mod": "module example.com/epconf\n\ngo 1.24\n",
				"app.go": [
					"package ep",
					'import "flag"',
					'const DefaultDataDir = "/var/lib/app"',
					'const logDir = "/var/log/app"',
					"func stub(x int) int",
					"func Allowed() []string {",
					'\tdir := flag.String("data", "/var/lib/app", "data dir")',
					'\treturn []string{*dir, "/tmp/work", "/etc/os-release", "127.0.0.1:8080", "192.0.2.10", "v1.2.3.4", "http://www.w3.org/2000/svg", "[12:30]", "[:]", "10.0.0.0/8"}',
					"}",
					"func Violations() []string {",
					"\treturn []string{",
					'\t\tlogDir,',
					'\t\t"/var/lib/app/db",',
					'\t\t"192.168.1.50:8080",',
					'\t\t"https://api.internal:8443/v1",',
					'\t\t"https://api.acme-prod.com/v1",',
					'\t\t"error.internal",',
					'\t\t"postgres://admin:s3cr3t@db.prod/app",',
					'\t\t"arn:aws:s3::987654321098:bucket",',
					'\t\t":8080",',
					"\t}",
					"}",
				].join("\n"),
				"app_test.go": [
					"package ep",
					'import ("testing"; "time")',
					"func TestAllowedZeroSleep(t *testing.T) { time.Sleep(0); if len(Allowed()) == 0 { t.Fail() } }",
					"func TestBadSleep(t *testing.T) { time.Sleep(100 * time.Millisecond); if len(Violations()) == 0 { t.Fail() } }",
				].join("\n"),
			},
		},
		{
			id: "python",
			adapter: pythonAdapter,
			files: {
				"app.py": [
					"import os",
					'DEFAULT_DATA_DIR = "/var/lib/app"',
					'LOG_DIR = "/var/log/app"',
					"def allowed() -> list[str]:",
					'    data_dir = os.environ.get("DATA_DIR", "/var/lib/app")',
					'    return [data_dir, "/tmp/work", "/etc/os-release", "127.0.0.1:8080", "192.0.2.10", "v1.2.3.4", "http://www.w3.org/2000/svg", "[12:30]", "[:]", "10.0.0.0/8"]',
					"def violations() -> list[str]:",
					"    return [",
					"        LOG_DIR,",
					'        "/var/lib/app/db",',
					'        "192.168.1.50:8080",',
					'        "https://api.internal:8443/v1",',
					'        "https://api.acme-prod.com/v1",',
					'        "error.internal",',
					'        "postgres://admin:s3cr3t@db.prod/app",',
					'        "arn:aws:s3::987654321098:bucket",',
					'        ":8080",',
					"    ]",
				].join("\n"),
				"test_app.py": [
					"import asyncio",
					"import time",
					"from app import allowed, violations",
					"async def test_zero_sleep() -> None:",
					"    await asyncio.sleep(0)",
					"    assert allowed()",
					"def test_bad_sleep() -> None:",
					"    time.sleep(0.1)",
					"    assert violations()",
				].join("\n"),
			},
		},
		{
			id: "ts",
			adapter: tsAdapter,
			files: {
				"app.ts": [
					'export const DefaultDataDir = "/var/lib/app";',
					'const logDir = "/var/log/app";',
					"export function allowed(): string[] {",
					'\tconst dataDir = process.env.DATA_DIR ?? "/var/lib/app";',
					'\treturn [dataDir, "/tmp/work", "/etc/os-release", "127.0.0.1:8080", "192.0.2.10", "v1.2.3.4", "http://www.w3.org/2000/svg", "[12:30]", "[:]", "10.0.0.0/8"];',
					"}",
					"export function violations(): string[] {",
					"\treturn [",
					"\t\tlogDir,",
					'\t\t"/var/lib/app/db",',
					'\t\t"192.168.1.50:8080",',
					'\t\t"https://api.internal:8443/v1",',
					'\t\t"https://api.acme-prod.com/v1",',
					'\t\t"error.internal",',
					'\t\t"postgres://admin:s3cr3t@db.prod/app",',
					'\t\t"arn:aws:s3::987654321098:bucket",',
					'\t\t":8080",',
					"\t];",
					"}",
				].join("\n"),
				"app.test.ts": [
					'import { allowed, violations } from "./app";',
					'test("zero-sleep", async () => { await Bun.sleep(0); if (allowed().length === 0) throw new Error("empty"); });',
					'test("bad-sleep", async () => { await new Promise((r) => setTimeout(r, 100)); if (violations().length === 0) throw new Error("empty"); });',
				].join("\n"),
			},
		},
		{
			id: "sh",
			adapter: shAdapter,
			files: {
				"app.sh": [
					"#!/usr/bin/env bash",
					"set -euo pipefail",
					'DEFAULT_DATA_DIR="/var/lib/app"',
					'LOG_DIR="/var/log/app"',
					"allowed() {",
					'\tlocal dir="${DATA_DIR:-/var/lib/app}"',
					'\tprintf "%s\\n" "$dir" "$DEFAULT_DATA_DIR" "/tmp/work" "/etc/os-release" "127.0.0.1:8080" "192.0.2.10" "v1.2.3.4" "http://www.w3.org/2000/svg" "[12:30]" "[:]" "10.0.0.0/8"',
					"}",
					"violations() {",
					'\tprintf "%s\\n" "$LOG_DIR" "/var/lib/app/db" "192.168.1.50:8080" "https://api.internal:8443/v1" "https://api.acme-prod.com/v1" "error.internal" "postgres://admin:s3cr3t@db.prod/app" "arn:aws:s3::987654321098:bucket" ":8080"',
					"}",
					"allowed",
					"violations",
				].join("\n"),
				"app_test.bats": [
					"#!/usr/bin/env bats",
					'@test "zero-sleep" { sleep 0; run true; [ "$status" -eq 0 ]; }',
					'@test "bad-sleep" { sleep 1; run true; [ "$status" -eq 0 ]; }',
				].join("\n"),
			},
		},
	];

	for (const tc of cases) {
		const dir = mkdtempSync(join(tmpdir(), `ep-conf-${tc.id}-`));
		try {
			for (const [name, content] of Object.entries(tc.files)) writeFileSync(join(dir, name), content, "utf8");
			const { pi } = makePi({
				astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args),
				shcheck: (args, cwd) => runCommand(cwd || dir, "shcheck", args),
			});
			const rep = await tc.adapter.analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
			const byRule = (rule: string, sev: string) =>
				rep.ruleFindings.filter(f => f.rule === rule && f.severity === sev);

			assert.equal(byRule("no-hardcoded-path", "error").length, 2, `${tc.id}: expected 2 no-hardcoded-path errors, got ${JSON.stringify(byRule("no-hardcoded-path", "error"))}`);
			assert.equal(byRule("no-hardcoded-endpoint", "error").length, 2, `${tc.id}: expected 2 no-hardcoded-endpoint errors, got ${JSON.stringify(byRule("no-hardcoded-endpoint", "error"))}`);
			assert.equal(byRule("no-hardcoded-endpoint", "advisory").length, 2, `${tc.id}: expected 2 no-hardcoded-endpoint advisories, got ${JSON.stringify(byRule("no-hardcoded-endpoint", "advisory"))}`);
			assert.equal(byRule("no-hardcoded-credential", "error").length, 2, `${tc.id}: expected 2 no-hardcoded-credential errors, got ${JSON.stringify(byRule("no-hardcoded-credential", "error"))}`);
			assert.equal(byRule("no-hardcoded-port", "advisory").length, 1, `${tc.id}: expected 1 no-hardcoded-port advisory, got ${JSON.stringify(byRule("no-hardcoded-port", "advisory"))}`);
			assert.equal(byRule("no-test-sleep", "advisory").length, 1, `${tc.id}: expected 1 no-test-sleep advisory, got ${JSON.stringify(byRule("no-test-sleep", "advisory"))}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});
