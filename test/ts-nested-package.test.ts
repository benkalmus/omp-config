import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
	initRepo,
	makePi,
	stageRepoFile,
	writeRepoFile,
} from "./quality-test-support.ts";
import qualityGate from "../omp/.omp/agent/hooks/post/quality-gate.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REAL_TSC = join(REPO_ROOT, "tools", "tscheck", "node_modules", ".bin", "tsc");

function gate(repo: string) {
	const { pi, handlers } = makePi({ exec: () => undefined });
	qualityGate(pi as never);
	return handlers.get("tool_call")!;
}

function makeNestedFixture(referenceCorpus: "unit" | "package"): string {
	const repo = initRepo({
		"ui/package.json": JSON.stringify({
			private: true,
			type: "module",
			devDependencies: { typescript: "5.6.3" },
		}),
		"ui/tsconfig.json": JSON.stringify({
			compilerOptions: {
				baseUrl: ".",
				paths: { "@lib/*": ["src/*"] },
				module: "esnext",
				target: "es2022",
				strict: true,
			},
		}),
		".omp-quality.json": JSON.stringify({ enforcement: "block", referenceCorpus }),
		"ui/src/value.ts": "export const value = 1;\n",
		"ui/src/entry.ts": "import { value } from '@lib/value';\nexport const entry: number = value;\n",
	});
	mkdirSync(join(repo, "ui", "node_modules", ".bin"), { recursive: true });
	symlinkSync(REAL_TSC, join(repo, "ui", "node_modules", ".bin", "tsc"));
	return repo;
}

async function assertNestedPackageGate(referenceCorpus: "unit" | "package"): Promise<void> {
	const repo = makeNestedFixture(referenceCorpus);
	try {
		stageRepoFile(
			repo,
			"ui/src/entry.ts",
			"import { value } from '@lib/value';\nexport const entry: number = value;\nexport const aliasImportPassed = true;\n",
		);
		const toolCall = gate(repo);
		const cleanResult = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'nested package'" } },
			{ cwd: repo, ui: { notify() {} } },
		);
		assert.equal(cleanResult, undefined, JSON.stringify(cleanResult));

		stageRepoFile(
			repo,
			"ui/src/entry.ts",
			"import { value } from '@lib/value';\nexport const entry: number = value;\nexport const aliasImportPassed: number = 'one';\n",
		);
		const failResult = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'nested package'" } },
			{ cwd: repo, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };
		assert.equal(failResult?.block, true);
		assert.match(failResult?.reason ?? "", /ts:TS2322/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
}

test("nested TypeScript package resolves aliases in unit reference mode", async () => {
	await assertNestedPackageGate("unit");
});

test("nested TypeScript package resolves aliases in package reference mode", async () => {
	await assertNestedPackageGate("package");
});
