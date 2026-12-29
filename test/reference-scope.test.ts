import assert from "node:assert/strict";
import { chmodSync, rmSync } from "node:fs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	gitRun,
	initRepo,
	makePi,
	stageRepoFile,
	writeRepoFile,
} from "./quality-test-support.ts";
import { spawnSync } from "node:child_process";
import { pythonAdapter } from "../omp/.omp/agent/hooks/lib/adapters/python.ts";
import { tsAdapter } from "../omp/.omp/agent/hooks/lib/adapters/ts.ts";
import { runCommand } from "./quality-test-support.ts";
import { snapshotUnits } from "../omp/.omp/agent/hooks/lib/snapshot.ts";

function makePythonFixture() {
	const repo = initRepo({
		"pyproject.toml": "[project]\nname = 'reference-scope-fixture'\nversion = '0.0.0'\n",
		"pkg/__init__.py": "",
		"pkg/app.py": "def _helper():\n    return 1\n\n\ndef public_entry():\n    return 1\n",
		"tests/test_app.py": "from pkg.app import _helper\n\n\ndef test_helper():\n    assert _helper() == 1\n",
	});
	writeRepoFile(repo, ".omp-quality.json", JSON.stringify({ referenceCorpus: "package", enforcement: "block" }));
	gitRun(repo, ["add", ".omp-quality.json"]);
	gitRun(repo, ["commit", "-q", "-m", "quality config"]);
	return repo;
}

test("Python package reference corpus Includes tests in the HEAD snapshot", async () => {
	const repo = makePythonFixture();
	try {
		const specs = pythonAdapter.referenceSpecs!(repo, "src");
		const snapshot = await snapshotUnits(makePi().pi as never, repo, { kind: "rev", rev: "HEAD" }, specs);
		try {
			const { pi } = makePi({ exec: () => undefined });
			const report = await pythonAdapter.analyze(pi as never, {
			unitDir: join(snapshot.root, "pkg"),
			cwd: snapshot.root,
			repoRoot: snapshot.root,
			referenceRoot: snapshot.root,
			referenceCorpus: "package",
		});
			assert.deepEqual(report.deadPrivate, []);
			assert.equal(report.metadata?.referenceCorpus, "package");
			assert.ok(typeof report.metadata?.durationMs === "number");
			assert.ok(typeof report.metadata?.filesLoaded === "number");
		} finally {
			snapshot.cleanup();
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("default reference corpus cannot report tests as references", async () => {
	const repo = makePythonFixture();
	try {
		const { pi } = makePi({ exec: () => undefined });
		const report = await pythonAdapter.analyze(pi as never, {
			unitDir: join(repo, "pkg"),
			cwd: repo,
			repoRoot: repo,
			referenceCorpus: "unit",
		});
		assert.deepEqual(report.deadPrivate, [{ file: "app.py", line: 1, name: "_helper" }]);
		assert.equal(report.metadata?.referenceCorpus, "unit");
		assert.ok(typeof report.metadata?.durationMs === "number");
		assert.ok(typeof report.metadata?.filesLoaded === "number");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("TypeScript reference roots are copied into the package snapshot", async () => {
	const repo = initRepo({
		"package.json": JSON.stringify({ private: true, name: "ts-ref-scope", version: "0.0.0", devDependencies: { typescript: "5.6.3" } }),
		"tsconfig.json": JSON.stringify({ compilerOptions: { module: "commonjs", strict: true } }),
		"src/helper.ts": "export const _helper = () => 1;\n",
		"src/entry.ts": "const value = _helper();\nexport default value;\n",
		"tests/entry.spec.ts": "import { _helper } from '../src/helper';\ntest('helper', () => expect(typeof _helper).toBe('function'));\n",
		"node_modules/.bin/tsc": "#!/usr/bin/env node\nprocess.exit(0);\n",
	});
	chmodSync(join(repo, "node_modules", ".bin", "tsc"), 0o755);
	writeRepoFile(
		repo,
		".omp-quality.json",
		JSON.stringify({ referenceCorpus: "repo", referenceRoots: ["src", "tests"], enforcement: "block", privateUnderscore: true }),
	);
	gitRun(repo, ["add", ".omp-quality.json"]);
	gitRun(repo, ["commit", "-q", "-m", "quality config"]);
	try {
		const specs = tsAdapter.referenceSpecs!(repo, "src");
		const snapshot = await snapshotUnits(makePi().pi as never, repo, { kind: "rev", rev: "HEAD" }, specs);
		try {
			assert.ok(specs.length >= 2);
			const { pi } = makePi({ exec: () => undefined });
			const report = await tsAdapter.analyze(pi as never, {
				unitDir: join(snapshot.root, "src"),
				cwd: snapshot.root,
				repoRoot: snapshot.root,
				referenceRoot: snapshot.root,
				referenceCorpus: "repo",
			});
			assert.deepEqual(report.deadPrivate, []);
			assert.equal(report.metadata?.referenceCorpus, "repo");
			assert.ok(typeof report.metadata?.durationMs === "number");
			assert.ok(typeof report.metadata?.filesLoaded === "number");
		} finally {
			snapshot.cleanup();
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("configured analyzer timeout fails clearly with diagnostic output", () => {
	const dir = mkdtempSync(join(tmpdir(), "quality-timeout-"));
	try {
		for (let index = 0; index < 400; index += 1) {
			writeFileSync(join(dir, `file_${index}.py`), `def function_${index}(value: int) -> int:\n    return value + ${index}\n`, "utf8");
			writeFileSync(join(dir, `file_${index}.ts`), `export function function_${index}(value: number): number { return value + ${index}; }\n`, "utf8");
		}
		const python = runCommand(process.cwd(), "python3", ["tools/pycheck/pycheck.py", "-dir", dir, "-timeout-ms", "1"]);
		assert.notEqual(python.code, 0);
		assert.match(python.stderr, /analysisTimeoutMs/);

		const ts = spawnSync(process.execPath, ["tools/tscheck/tscheck.js", "-dir", dir, "-timeout-ms", "1"], {
			cwd: process.cwd(),
			encoding: "utf8",
		});
		assert.notEqual(ts.status, 0);
		assert.match(ts.stderr, /analysisTimeoutMs/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("missing TypeScript compiler is a universal gate error", async () => {
	const repo = initRepo({
		"package.json": JSON.stringify({ private: true, scripts: {} }),
		"tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
		"src/entry.ts": "export const value: number = 1;\n",
	});
	stageRepoFile(repo, "src/entry.ts", "export const value: string = 1;\n");
	try {
		const { pi } = makePi({ exec: () => undefined });
		await assert.rejects(
			() =>
				tsAdapter.analyze(pi as never, {
					unitDir: join(repo, "src"),
					cwd: repo,
					repoRoot: repo,
					referenceCorpus: "unit",
				}),
			/missing compiler for declared TypeScript project/,
		);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
