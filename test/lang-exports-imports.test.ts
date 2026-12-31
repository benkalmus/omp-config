import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { tsAdapter } from "../omp/.omp/agent/hooks/lib/adapters/ts.ts";
import {
	diffInternalImportsForFile,
	extractNewExportsForFile,
	hasSymbolReferenceInFiles,
	isProdOverExportCandidate,
} from "../omp/.omp/agent/hooks/lib/lang-exports-imports.ts";
import { makePi, runCommand } from "./quality-test-support.ts";

const WORKTREE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeTempProject(files: Record<string, string>): { root: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "lang-parity-"));
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, ...rel.split("/"));
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
	return {
		root,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

test("over-export-candidate-filtering-across-languages", () => {
	const cases: Array<{ relPath: string; wantCandidate: boolean }> = [
		{ relPath: "pkg/auth/token.go", wantCandidate: true },
		{ relPath: "main.go", wantCandidate: false },
		{ relPath: "pkg/auth/token_test.go", wantCandidate: false },
		{ relPath: "src/lib/math.ts", wantCandidate: true },
		{ relPath: "src/lib/math.mjs", wantCandidate: true },
		{ relPath: "math.ts", wantCandidate: false },
		{ relPath: "src/lib/index.ts", wantCandidate: false },
		{ relPath: "src/lib/main.js", wantCandidate: false },
		{ relPath: "src/lib/math.test.ts", wantCandidate: false },
		{ relPath: "src/lib/math.spec.js", wantCandidate: false },
		{ relPath: "src/__tests__/math.ts", wantCandidate: false },
		{ relPath: "src/lib/types.d.ts", wantCandidate: false },
		{ relPath: "omp/.omp/agent/hooks/post/quality-gate.ts", wantCandidate: false },
		{ relPath: "bin/cli.js", wantCandidate: false },
		{ relPath: "scripts/build.mjs", wantCandidate: false },
		{ relPath: "pkg/core.py", wantCandidate: true },
		{ relPath: "core.py", wantCandidate: false },
		{ relPath: "pkg/test_core.py", wantCandidate: false },
		{ relPath: "pkg/core_test.py", wantCandidate: false },
		{ relPath: "pkg/conftest.py", wantCandidate: false },
		{ relPath: "pkg/__init__.py", wantCandidate: false },
		{ relPath: "pkg/__main__.py", wantCandidate: false },
		{ relPath: "scripts/run.sh", wantCandidate: false },
	];

	for (const tc of cases) {
		assert.equal(isProdOverExportCandidate(tc.relPath), tc.wantCandidate, tc.relPath);
	}
});

test("go-exports-and-unitdir-package-scope-boundary", () => {
	const baseSrc = [
		"package auth",
		"",
		"func Existing() {}",
		"type ExistingType struct{}",
	].join("\n");
	const curSrc = [
		"package auth",
		"",
		"func Existing() {}",
		"func NewHelper[T any](v T) T { return v }",
		"type ExistingType struct{}",
		"type TokenConfig struct{}",
		"const (",
		"\t// internal comment",
		"\tDefaultTTL = 60",
		")",
		"var ErrExpired = errors.New(\"expired\")",
	].join("\n");

	const syms = extractNewExportsForFile("pkg/auth/token.go", baseSrc, curSrc);
	assert.deepEqual(
		syms.map(s => ({ name: s.name, kind: s.kind, qualified: s.qualified, unitDir: s.unitDir })),
		[
			{ name: "NewHelper", kind: "func", qualified: "auth.NewHelper", unitDir: "pkg/auth" },
			{ name: "TokenConfig", kind: "type", qualified: "auth.TokenConfig", unitDir: "pkg/auth" },
			{ name: "ErrExpired", kind: "value", qualified: "auth.ErrExpired", unitDir: "pkg/auth" },
			{ name: "DefaultTTL", kind: "value", qualified: "auth.DefaultTTL", unitDir: "pkg/auth" },
		],
	);

	// Same-package callers do NOT justify exporting in Go.
	const helperSym = syms[0];
	assert.equal(
		hasSymbolReferenceInFiles(helperSym, [
			{ relPath: "pkg/auth/other.go", src: "func caller() { NewHelper(1) }" },
			{ relPath: "cmd/app/main.go", src: "// NewHelper is only mentioned in a comment" },
		]),
		false,
	);

	// External package callers DO justify exporting in Go.
	assert.equal(
		hasSymbolReferenceInFiles(helperSym, [
			{ relPath: "cmd/app/main.go", src: "func main() { auth.NewHelper(1) }" },
		]),
		true,
	);

	// package main is exempt even in a nested directory.
	assert.deepEqual(
		extractNewExportsForFile("cmd/tool/main.go", "", "package main\nfunc Run() {}\n"),
		[],
	);
});

test("ts-exports-module-file-scope-and-barrel-exemption", () => {
	const baseSrc = "export function existingFn() { return 1; }\n";
	const curSrc = [
		"export function existingFn() { return 1; }",
		"export async function computeScore(x: number) { return x * 2; }",
		"export interface ScoreCard { value: number }",
		"export type ScoreMode = 'fast' | 'full';",
		"export enum ScoreTier { Low, High }",
		"export const DEFAULT_SCORE = 42;",
		"export default function ignoredDefault() {}",
		"export { reExported } from './other.ts';",
		"export * from './all.ts';",
	].join("\n");

	const syms = extractNewExportsForFile("src/lib/score.ts", baseSrc, curSrc);
	assert.deepEqual(
		syms.map(s => ({ name: s.name, kind: s.kind, file: s.file })),
		[
			{ name: "computeScore", kind: "func", file: "src/lib/score.ts" },
			{ name: "ScoreCard", kind: "type", file: "src/lib/score.ts" },
			{ name: "ScoreMode", kind: "type", file: "src/lib/score.ts" },
			{ name: "ScoreTier", kind: "type", file: "src/lib/score.ts" },
			{ name: "DEFAULT_SCORE", kind: "value", file: "src/lib/score.ts" },
		],
	);

	// Unlike Go, another file in the SAME directory importing a TS export counts as external usage.
	const scoreSym = syms[0];
	assert.equal(
		hasSymbolReferenceInFiles(scoreSym, [
			{ relPath: "src/lib/score.ts", src: "export async function computeScore() {}" },
		]),
		false,
	);
	assert.equal(
		hasSymbolReferenceInFiles(scoreSym, [
			{ relPath: "src/lib/consumer.ts", src: "import { computeScore } from './score.ts';\ncomputeScore(3);" },
		]),
		true,
	);

	// index.ts is exempt from over-export checks.
	assert.deepEqual(
		extractNewExportsForFile("src/lib/index.ts", "", "export function barrelHelper() {}"),
		[],
	);
});

test("python-all-over-export-and-module-file-scope", () => {
	const baseSrc = [
		"__all__ = ['existing_fn']",
		"def existing_fn():",
		"    return 1",
	].join("\n");
	const curSrc = [
		"__all__ = ['existing_fn', 'parse_item', 'ItemModel', 'MAX_ITEMS']",
		"def existing_fn():",
		"    return 1",
		"def parse_item(raw):",
		"    return raw",
		"class ItemModel:",
		"    pass",
		"MAX_ITEMS = 10",
		"def unexported_helper():",
		"    return 0",
	].join("\n");

	const syms = extractNewExportsForFile("pkg/parser.py", baseSrc, curSrc);
	assert.deepEqual(
		syms.map(s => ({ name: s.name, kind: s.kind })),
		[
			{ name: "parse_item", kind: "func" },
			{ name: "ItemModel", kind: "type" },
			{ name: "MAX_ITEMS", kind: "value" },
		],
	);

	// Comment-only references do not count; sibling file references DO count in Python.
	assert.equal(
		hasSymbolReferenceInFiles(syms[0], [
			{ relPath: "pkg/consumer.py", src: "# parse_item is mentioned in a comment\n" },
		]),
		false,
	);
	assert.equal(
		hasSymbolReferenceInFiles(syms[0], [
			{ relPath: "pkg/consumer.py", src: "from .parser import parse_item\nparse_item('a')\n" },
		]),
		true,
	);
});

test("internal-import-fanout-across-go-ts-python-bash", () => {
	// Go
	const goAdded = diffInternalImportsForFile(
		"pkg/a/service.go",
		'package a\nimport "fmt"\nimport "example.com/app/pkg/old"\n',
		'package a\nimport (\n\t"fmt"\n\t"example.com/app/pkg/old"\n\t"example.com/app/pkg/newdep"\n)\n',
		{ goModPath: "example.com/app" },
	);
	assert.deepEqual(goAdded, ["pkg/a/service.go: example.com/app/pkg/newdep"]);

	// TS/JS
	const tsAdded = diffInternalImportsForFile(
		"src/a/handler.ts",
		'import { local } from "./local.ts";\nimport { kept } from "../shared/kept.ts";\n',
		[
			'import { local } from "./local.ts";',
			'import { sibling } from "./sibling.ts";',
			'import { kept } from "../shared/kept.ts";',
			'import { added } from "../shared/added.ts";',
			'export { re } from "../other/re.ts";',
			'const req = require("../cjs/mod.cjs");',
		].join("\n"),
	);
	assert.deepEqual(tsAdded, [
		"src/a/handler.ts: src/shared/added.ts",
		"src/a/handler.ts: src/other/re.ts",
		"src/a/handler.ts: src/cjs/mod.cjs",
	]);

	// Python
	const pyAdded = diffInternalImportsForFile(
		"pkg/sub/worker.py",
		"from .local import helper\nimport os\n",
		[
			"from .local import helper",
			"from ..shared import runner",
			"from core.utils import parse_cfg",
			"from urllib.parse import urlparse",
		].join("\n"),
		{ repoDirs: new Set(["pkg", "core"]) },
	);
	assert.deepEqual(pyAdded, [
		"pkg/sub/worker.py: ..shared",
		"pkg/sub/worker.py: core.utils",
	]);

	// Bash
	const shAdded = diffInternalImportsForFile(
		"scripts/deploy/run.sh",
		'#!/usr/bin/env bash\nsource "./local.sh"\n',
		[
			"#!/usr/bin/env bash",
			'source "./local.sh"',
			'source "../lib/common.sh"',
			'. "$SCRIPT_DIR/../lib/net.sh"',
			'source "/etc/profile"',
		].join("\n"),
	);
	assert.deepEqual(shAdded, [
		"scripts/deploy/run.sh: scripts/lib/common.sh",
		"scripts/deploy/run.sh: scripts/lib/net.sh",
	]);

	// zsh files are excluded even with .sh extension.
	const zshAdded = diffInternalImportsForFile(
		"scripts/deploy/zsh-only.sh",
		"",
		'#!/usr/bin/env zsh\nsource "../lib/common.sh"\n',
	);
	assert.deepEqual(zshAdded, []);
});

test("plain-js-syntax-errors-caught-by-node-check-without-tsc", async () => {
	const proj = makeTempProject({
		"plain/broken.js": "function broken( {\n  return 1;\n}\n",
		"plain/broken.mjs": "export function brokenMjs( {\n  return 2;\n}\n",
		"plain/valid.cjs": "module.exports = function ok(x) { return x + 1; };\n",
	});
	try {
		const fake = makePi();
		const report = await tsAdapter.analyze(fake.pi as ExtensionAPI, {
			cwd: proj.root,
			repoRoot: proj.root,
			unitDir: join(proj.root, "plain"),
		});
		const syntaxFindings = report.ruleFindings.filter(f => f.rule === "js:syntax");
		assert.equal(syntaxFindings.length, 2);
		assert.deepEqual(
			syntaxFindings.map(f => ({ file: f.file, source: f.source, severity: f.severity })),
			[
				{ file: "broken.js", source: "js:node-check", severity: "error" },
				{ file: "broken.mjs", source: "js:node-check", severity: "error" },
			],
		);
		assert.match(report.metadata?.diagnosticProfile ?? "", /tsc:not-declared;node-check:checked/);
	} finally {
		proj.cleanup();
	}
});

test("cross-dir-lca-dup-code-emits-dir-relative-spans-for-ts-and-python", () => {
	const dupTs = [
		"export function computeTotal(items: number[], tax: number): number {",
		"  let sum = 0;",
		"  for (const item of items) {",
		"    if (item > 0) sum += item;",
		"  }",
		"  const withTax = sum * (1 + tax);",
		"  return Math.round(withTax * 100) / 100;",
		"}",
	].join("\n");
	const dupPy = [
		"def compute_total(items: list[float], tax: float) -> float:",
		"    total = 0.0",
		"    for item in items:",
		"        if item > 0:",
		"            total += item",
		"    with_tax = total * (1.0 + tax)",
		"    return round(with_tax * 100.0) / 100.0",
	].join("\n");
	const proj = makeTempProject({
		"ts_lca/a/calc.ts": dupTs,
		"ts_lca/b/calc.ts": dupTs,
		"py_lca/a/calc.py": dupPy,
		"py_lca/b/calc.py": dupPy,
	});
	try {
		const tsRes = runCommand(WORKTREE_ROOT, "node", [
			join(WORKTREE_ROOT, "tools", "tscheck", "tscheck.js"),
			"-dir",
			join(proj.root, "ts_lca"),
			"-unit",
			".",
			"-reference",
			"repo",
		]);
		assert.equal(tsRes.code, 0, tsRes.stderr);
		const tsJson = JSON.parse(tsRes.stdout) as { ruleFindings: Array<{ rule: string; file: string; spanA?: { file: string }; spanB?: { file: string } }> };
		const tsDup = tsJson.ruleFindings.find(f => f.rule === "dup-code");
		assert.ok(tsDup, "expected cross-dir TS dup-code finding");
		assert.equal(tsDup.file, "a/calc.ts");
		assert.equal(tsDup.spanA?.file, "a/calc.ts");
		assert.equal(tsDup.spanB?.file, "b/calc.ts");

		const pyRes = runCommand(WORKTREE_ROOT, "python3", [
			join(WORKTREE_ROOT, "tools", "pycheck", "pycheck.py"),
			"-dir",
			join(proj.root, "py_lca"),
			"-unit",
			".",
			"-reference",
			"repo",
		]);
		assert.equal(pyRes.code, 0, pyRes.stderr);
		const pyJson = JSON.parse(pyRes.stdout) as { ruleFindings: Array<{ rule: string; file: string; spanA?: { file: string }; spanB?: { file: string } }> };
		const pyDup = pyJson.ruleFindings.find(f => f.rule === "dup-code");
		assert.ok(pyDup, "expected cross-dir Python dup-code finding");
		assert.equal(pyDup.file, "a/calc.py");
		assert.equal(pyDup.spanA?.file, "a/calc.py");
		assert.equal(pyDup.spanB?.file, "b/calc.py");
	} finally {
		proj.cleanup();
	}
});
