import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { goAdapter } from "../omp/.omp/agent/hooks/lib/adapters/go.ts";
import { pythonAdapter } from "../omp/.omp/agent/hooks/lib/adapters/python.ts";
import { shAdapter } from "../omp/.omp/agent/hooks/lib/adapters/sh.ts";
import { tsAdapter } from "../omp/.omp/agent/hooks/lib/adapters/ts.ts";
import {
	diffReports,
	emptyQualityReport,
	evaluateGateDelta,
	guardViolations,
	type QualityReport,
} from "../omp/.omp/agent/hooks/lib/quality.ts";
import { makePi, runCommand } from "./quality-test-support.ts";

const ADAPTERS = { go: goAdapter, python: pythonAdapter, typescript: tsAdapter } as const;

async function analyzeTempUnit(lang: keyof typeof ADAPTERS, files: Record<string, string>): Promise<QualityReport> {
	const dir = mkdtempSync(join(tmpdir(), `fallback-conf-${lang}-`));
	try {
		for (const [name, content] of Object.entries(files)) {
			writeFileSync(join(dir, name), content, "utf8");
		}
		const { pi } = makePi({
			astcheck: (args, cwd) => runCommand(cwd || dir, "astcheck", args),
			pycheck: (args, cwd) => runCommand(cwd || dir, "pycheck", args),
			tscheck: (args, cwd) => runCommand(cwd || dir, "tscheck", args),
		});
		return await ADAPTERS[lang].analyze(pi as ExtensionAPI, { unitDir: dir, cwd: dir, shallow: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("cross-language-conformance-test-pinned-dead-code-and-legacy-compat-shim", async () => {
	const cases: Array<{
		lang: keyof typeof ADAPTERS;
		beforeFiles: Record<string, string>;
		afterOrphanFiles: Record<string, string>;
		afterShimFiles: Record<string, string>;
	}> = [
		{
			lang: "go",
			beforeFiles: {
				"plan.go": [
					"package p",
					"func buildLegacy(x int) int {",
					"\tif x > 0 {",
					"\t\treturn x * 2",
					"\t}",
					"\treturn 1",
					"}",
					"func Exported(x int) int { return buildLegacy(x) }",
					"",
				].join("\n"),
				"plan_test.go": [
					"package p",
					'import "testing"',
					"func TestLegacy(t *testing.T) { _ = buildLegacy(2) }",
					"",
				].join("\n"),
			},
			afterOrphanFiles: {
				"plan.go": [
					"package p",
					"func buildLegacy(x int) int {",
					"\tif x > 0 {",
					"\t\treturn x * 2",
					"\t}",
					"\treturn 1",
					"}",
					"func buildV2(x int, scale int) int { return x * scale }",
					"func Exported(x int) int { return buildV2(x, 3) }",
					"",
				].join("\n"),
				"plan_test.go": [
					"package p",
					'import "testing"',
					"func TestLegacy(t *testing.T) { _ = buildLegacy(2) }",
					"",
				].join("\n"),
			},
			afterShimFiles: {
				"plan.go": [
					"package p",
					"func buildV2(x int, scale int) int {",
					"\tif x > 0 {",
					"\t\treturn x * scale",
					"\t}",
					"\treturn 1",
					"}",
					"func buildLegacy(x int) int { return buildV2(x, 2) }",
					"func Exported(x int) int { return buildLegacy(x) }",
					"",
				].join("\n"),
				"plan_test.go": [
					"package p",
					'import "testing"',
					"func TestLegacy(t *testing.T) { _ = buildLegacy(2) }",
					"",
				].join("\n"),
			},
		},
		{
			lang: "python",
			beforeFiles: {
				"plan.py": [
					"def _build_legacy(x: int) -> int:",
					"    if x > 0:",
					"        return x * 2",
					"    if x < 0:",
					"        return -x",
					"    return 1",
					"",
					"def exported(x: int) -> int:",
					"    return _build_legacy(x)",
					"",
				].join("\n"),
				"test_plan.py": [
					"from plan import _build_legacy",
					"def test_legacy() -> None:",
					"    assert _build_legacy(2) == 4",
					"",
				].join("\n"),
			},
			afterOrphanFiles: {
				"plan.py": [
					"def _build_legacy(x: int) -> int:",
					"    if x > 0:",
					"        return x * 2",
					"    if x < 0:",
					"        return -x",
					"    return 1",
					"",
					"def _build_v2(x: int, scale: int) -> int:",
					"    return x * scale",
					"",
					"def exported(x: int) -> int:",
					"    return _build_v2(x, 3)",
					"",
				].join("\n"),
				"test_plan.py": [
					"from plan import _build_legacy",
					"def test_legacy() -> None:",
					"    assert _build_legacy(2) == 4",
					"",
				].join("\n"),
			},
			afterShimFiles: {
				"plan.py": [
					"def _build_v2(x: int, scale: int) -> int:",
					"    if x > 0:",
					"        return x * scale",
					"    if x < 0:",
					"        return -x",
					"    return 1",
					"",
					"def _build_legacy(x: int) -> int:",
					"    return _build_v2(x, 2)",
					"",
					"def exported(x: int) -> int:",
					"    return _build_legacy(x)",
					"",
				].join("\n"),
				"test_plan.py": [
					"from plan import _build_legacy",
					"def test_legacy() -> None:",
					"    assert _build_legacy(2) == 4",
					"",
				].join("\n"),
			},
		},
		{
			lang: "typescript",
			beforeFiles: {
				"plan.ts": [
					"export function _buildLegacy(x: number): number {",
					"\tif (x > 0) {",
					"\t\treturn x * 2;",
					"\t}",
					"\tif (x < 0) {",
					"\t\treturn -x;",
					"\t}",
					"\treturn 1;",
					"}",
					"export function exported(x: number): number { return _buildLegacy(x); }",
					"",
				].join("\n"),
				"plan.test.ts": [
					'import { _buildLegacy } from "./plan.ts";',
					'test("legacy", () => { if (_buildLegacy(2) !== 4) throw new Error("bad"); });',
					"",
				].join("\n"),
			},
			afterOrphanFiles: {
				"plan.ts": [
					"export function _buildLegacy(x: number): number {",
					"\tif (x > 0) {",
					"\t\treturn x * 2;",
					"\t}",
					"\tif (x < 0) {",
					"\t\treturn -x;",
					"\t}",
					"\treturn 1;",
					"}",
					"function buildV2(x: number, scale: number): number { return x * scale; }",
					"export function exported(x: number): number { return buildV2(x, 3); }",
					"",
				].join("\n"),
				"plan.test.ts": [
					'import { _buildLegacy } from "./plan.ts";',
					'test("legacy", () => { if (_buildLegacy(2) !== 4) throw new Error("bad"); });',
					"",
				].join("\n"),
			},
			afterShimFiles: {
				"plan.ts": [
					"function buildV2(x: number, scale: number): number {",
					"\tif (x > 0) {",
					"\t\treturn x * scale;",
					"\t}",
					"\tif (x < 0) {",
					"\t\treturn -x;",
					"\t}",
					"\treturn 1;",
					"}",
					"export function _buildLegacy(x: number): number { return buildV2(x, 2); }",
					"export function exported(x: number): number { return _buildLegacy(x); }",
					"",
				].join("\n"),
				"plan.test.ts": [
					'import { _buildLegacy } from "./plan.ts";',
					'test("legacy", () => { if (_buildLegacy(2) !== 4) throw new Error("bad"); });',
					"",
				].join("\n"),
			},
		},
	];

	for (const tc of cases) {
		const before = await analyzeTempUnit(tc.lang, tc.beforeFiles);
		const afterOrphan = await analyzeTempUnit(tc.lang, tc.afterOrphanFiles);
		const orphanDiff = diffReports(before, afterOrphan);
		assert.ok(
			orphanDiff.added_rule_findings.some(f => f.rule === "test-pinned-dead-code"),
			`${tc.lang}: expected test-pinned-dead-code in ${JSON.stringify(orphanDiff.added_rule_findings)}`,
		);
		assert.doesNotMatch(
			guardViolations(before, afterOrphan, false).join("\n"),
			/test-pinned-dead-code/,
			`${tc.lang}: test-pinned-dead-code must defer mid-edit`,
		);

		const afterShim = await analyzeTempUnit(tc.lang, tc.afterShimFiles);
		const shimDiff = diffReports(before, afterShim);
		assert.ok(
			shimDiff.added_rule_findings.some(f => f.rule === "legacy-compat-shim"),
			`${tc.lang}: expected legacy-compat-shim in ${JSON.stringify(shimDiff.added_rule_findings)}`,
		);
		const gateText = evaluateGateDelta(tc.lang, shimDiff).flatMap(g => [g.message, ...(g.details ?? [])]).join("\n");
		assert.match(gateText, /legacy-compat-shim/, `${tc.lang}: expected legacy-compat-shim at commit gate`);
	}
});

test("cross-language-conformance-fallback-error-catch-dual-field-and-dead-param", async () => {
	const rows: Array<{
		lang: keyof typeof ADAPTERS;
		rule: "fallback-error-catch" | "fallback-dual-field" | "dead-param-fallback";
		files: Record<string, string>;
	}> = [
		{
			lang: "go",
			rule: "fallback-error-catch",
			files: {
				"a.go": `package p\nfunc parseV1(s string) int { return len(s) }\nfunc parseV2(s string) (int, error) { return len(s), nil }\nfunc Run(s string) int {\n\tv, err := parseV2(s)\n\tif err != nil {\n\t\treturn parseV1(s)\n\t}\n\treturn v\n}\n`,
			},
		},
		{
			lang: "go",
			rule: "fallback-dual-field",
			files: {
				"a.go": `package p\ntype Cfg struct { PrimaryURL string; LegacyURL string }\nfunc Endpoint(c Cfg) string {\n\tu := c.PrimaryURL\n\tif u == "" {\n\t\tu = c.LegacyURL\n\t}\n\treturn u\n}\n`,
			},
		},
		{
			lang: "go",
			rule: "dead-param-fallback",
			files: {
				"a.go": `package p\ntype Clock struct{ V int }\nfunc run(c *Clock) int {\n\tif c == nil {\n\t\tc = &Clock{V: 1}\n\t}\n\treturn c.V\n}\nfunc Exported() int { return run(&Clock{V: 2}) }\n`,
			},
		},
		{
			lang: "python",
			rule: "fallback-error-catch",
			files: {
				"a.py": `def _parse_v1(s: str) -> int:\n    return len(s)\ndef _parse_v2(s: str) -> int:\n    return int(s)\ndef run(s: str) -> int:\n    try:\n        return _parse_v2(s)\n    except ValueError:\n        return _parse_v1(s)\n`,
			},
		},
		{
			lang: "python",
			rule: "fallback-dual-field",
			files: {
				"a.py": `class Cfg:\n    primary_url: str = ""\n    legacy_url: str = ""\ndef endpoint(c: Cfg) -> str:\n    return c.primary_url or c.legacy_url\n`,
			},
		},
		{
			lang: "python",
			rule: "dead-param-fallback",
			files: {
				"a.py": `class Clock:\n    v: int = 1\ndef _run(c: Clock | None = None) -> int:\n    if c is None:\n        c = Clock()\n    return c.v\ndef exported() -> int:\n    return _run(Clock())\n`,
			},
		},
		{
			lang: "typescript",
			rule: "fallback-error-catch",
			files: {
				"a.ts": `function parseV1(s: string): number { return s.length; }\nfunction parseV2(s: string): number { return JSON.parse(s); }\nexport function run(s: string): number {\n\ttry {\n\t\treturn parseV2(s);\n\t} catch {\n\t\treturn parseV1(s);\n\t}\n}\n`,
			},
		},
		{
			lang: "typescript",
			rule: "fallback-dual-field",
			files: {
				"a.ts": `export interface Cfg { primaryUrl?: string; legacyUrl?: string; }\nexport function endpoint(c: Cfg): string {\n\treturn c.primaryUrl ?? c.legacyUrl ?? "";\n}\n`,
			},
		},
		{
			lang: "typescript",
			rule: "dead-param-fallback",
			files: {
				"a.ts": `class Clock { v = 1; }\nfunction run(c?: Clock): number {\n\tif (c === undefined) {\n\t\tc = new Clock();\n\t}\n\treturn c.v;\n}\nexport function exported(): number { return run(new Clock()); }\n`,
			},
		},
	];

	for (const row of rows) {
		const rep = await analyzeTempUnit(row.lang, row.files);
		const hit = rep.ruleFindings.find(f => f.rule === row.rule);
		assert.ok(hit, `${row.lang}:${row.rule} missing in ${JSON.stringify(rep.ruleFindings)}`);
		if (row.rule !== "dead-param-fallback") {
			assert.ok(hit.spanA, `${row.lang}:${row.rule} must populate spanA for ONNX fallback adjudication`);
		}
		const diff = diffReports(emptyQualityReport(), rep);
		assert.ok(diff.added_rule_findings.some(f => f.rule === row.rule), `${row.lang}:${row.rule} missing in diffReports`);
	}

	const promiseRejectRep = await analyzeTempUnit("typescript", {
		"promise.ts": "export function loadAsync(): Promise<number> {\n\treturn new Promise((resolve, reject) => {\n\t\ttry {\n\t\t\tresolve(JSON.parse('1'));\n\t\t} catch (err) {\n\t\t\treject(err);\n\t\t}\n\t});\n}\n",
	});
	assert.equal(
		promiseRejectRep.ruleFindings.filter(f => f.rule === "fallback-error-catch").length,
		0,
		"Promise catch { reject(err) } propagates error and must not emit fallback-error-catch",
	);

	const destructuredOmittedRep = await analyzeTempUnit("typescript", {
		"destr.ts": "function f({ a }: { a: number }, b?: number): number {\n\tif (!b) b = 1;\n\treturn a + b;\n}\nexport function run(): number { return f({ a: 1 }); }\n",
	});
	const omittedHit = destructuredOmittedRep.ruleFindings.find(f => f.rule === "dead-param-fallback");
	assert.equal(omittedHit?.severity, "advisory", "destructured first param must preserve arg index so omitted b stays advisory");

	const destructuredProvidedRep = await analyzeTempUnit("typescript", {
		"destr.ts": "function f({ a }: { a: number }, b?: number): number {\n\tif (!b) b = 1;\n\treturn a + b;\n}\nexport function run(): number { return f({ a: 1 }, 2); }\n",
	});
	const providedHit = destructuredProvidedRep.ruleFindings.find(f => f.rule === "dead-param-fallback");
	assert.equal(providedHit?.severity, "error", "destructured first param with explicit second arg must promote dead-param-fallback to error");
});

test("adapters-ignore-external-deps-and-keep-first-party-build-packages", () => {
	const cases = [
		{ name: "go", adapter: goAdapter, ext: "go", keepsBuild: true },
		{ name: "python", adapter: pythonAdapter, ext: "py", keepsBuild: true },
		{ name: "typescript", adapter: tsAdapter, ext: "ts", keepsBuild: false },
		{ name: "shell", adapter: shAdapter, ext: "sh", keepsBuild: true },
	];
	const depDirs = ["third_party", "site-packages", ".venv", "vendor"];

	for (const tc of cases) {
		const depPaths = depDirs.map(d => `${d}/lib/mod.${tc.ext}`);
		for (const p of depPaths) {
			assert.equal(tc.adapter.handlesFile(p), false, `${tc.name} adapter must ignore ${p}`);
		}
		assert.deepEqual(tc.adapter.collectUnits(depPaths, "/tmp/repo"), [], `${tc.name} collectUnits must skip dep paths`);
		assert.equal(
			tc.adapter.handlesFile(`internal/build/mod.${tc.ext}`),
			tc.keepsBuild,
			`${tc.name} adapter first-party internal/build handling`,
		);
	}
	assert.equal(shAdapter.handlesFile("dist/deploy.sh"), false, "shell adapter must ignore dist/");
	assert.equal(shAdapter.handlesFile("out/deploy.sh"), false, "shell adapter must ignore out/");
});

test("pycheck-and-tscheck-skip-external-deps-and-nested-git-repos", () => {
	const writeNested = (root: string, files: Record<string, string>) => {
		for (const [rel, content] of Object.entries(files)) {
			const full = join(root, rel);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content, "utf8");
		}
	};

	const pyDir = mkdtempSync(join(tmpdir(), "pycheck-skip-"));
	const tsDir = mkdtempSync(join(tmpdir(), "tscheck-skip-"));
	try {
		writeNested(pyDir, {
			"app.py": "def app_main() -> int:\n    return 1\n",
			"third_party/lib/ext.py": "def ext_fn() -> int:\n    return 2\n",
			"site-packages/pkg/pkg.py": "def sp_fn() -> int:\n    return 3\n",
			"deps/sub/.git/HEAD": "ref: refs/heads/main\n",
			"deps/sub/nested.py": "def nested_fn() -> int:\n    return 4\n",
		});
		const pyRes = runCommand(pyDir, "pycheck", ["-dir", pyDir]);
		assert.equal(pyRes.code, 0, pyRes.stderr);
		const pyFns = (JSON.parse(pyRes.stdout).functions as Array<{ name: string }>).map(f => f.name);
		assert.deepEqual(pyFns, ["app_main"]);

		writeNested(tsDir, {
			"app.ts": "export function appMain(): number { return 1; }\n",
			"third_party/lib/ext.ts": "export function extFn(): number { return 2; }\n",
			"site-packages/pkg/pkg.ts": "export function spFn(): number { return 3; }\n",
			"deps/sub/.git/HEAD": "ref: refs/heads/main\n",
			"deps/sub/nested.ts": "export function nestedFn(): number { return 4; }\n",
		});
		const tsRes = runCommand(tsDir, "tscheck", ["-dir", tsDir]);
		assert.equal(tsRes.code, 0, tsRes.stderr);
		const tsFns = (JSON.parse(tsRes.stdout).functions as Array<{ name: string }>).map(f => f.name);
		assert.deepEqual(tsFns, ["appMain"]);
	} finally {
		rmSync(pyDir, { recursive: true, force: true });
		rmSync(tsDir, { recursive: true, force: true });
	}
});

test("polyglot-struct-overlay-emits-no-dual-field-fallback", async () => {
	const cases: Array<{ lang: keyof typeof ADAPTERS; files: Record<string, string> }> = [
		{
			lang: "go",
			files: {
				"go.mod": "module example.com/ov\n\ngo 1.24\n",
				"a.go": "package ov\n\ntype Cfg struct{ Port string }\n\nfunc Merge(p, orig *Cfg) {\n\tif p.Port == \"\" {\n\t\tp.Port = orig.Port\n\t}\n}\n",
			},
		},
		{
			lang: "python",
			files: {
				"a.py": "def merge(p, orig):\n    if p.port is None:\n        p.port = orig.port\n",
			},
		},
		{
			lang: "typescript",
			files: {
				"a.ts": "export interface Cfg { port?: string; }\nexport function merge(p: Cfg, orig: Cfg): void {\n\tif (p.port == null) {\n\t\tp.port = orig.port;\n\t}\n}\n",
			},
		},
	];

	for (const tc of cases) {
		const rep = await analyzeTempUnit(tc.lang, tc.files);
		const dual = rep.ruleFindings.filter(f => f.rule === "fallback-dual-field");
		assert.equal(dual.length, 0, `${tc.lang}: struct-overlay must not emit fallback-dual-field, got ${JSON.stringify(dual)}`);
	}
});
