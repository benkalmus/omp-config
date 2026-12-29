import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	stageRepoFile,
	makePi,
	initRepo,
} from "./quality-test-support.ts";
import qualityGate from "../omp/.omp/agent/hooks/post/quality-gate.ts";

test("blocks a new TypeScript diagnostic introduced in the commit", async () => {
	const repo = initRepo({
		"package.json": JSON.stringify({ private: true, devDependencies: { typescript: "5.6.3" } }),
		"tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
		".omp-quality.json": JSON.stringify({ enforcement: "block" }),
		"src/entry.ts": "export const value: number = 1;\n",
	});
	try {
		const compiler = join(repo, "node_modules", ".bin", "tsc");
		mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
		writeFileSync(
			compiler,
			[
				"#!/usr/bin/env node",
				'const fs = require("node:fs");',
				'const path = require("node:path");',
				'const args = process.argv.slice(2);',
				'let files = args.filter(arg => /\\.(ts|tsx|js|jsx)$/.test(arg));',
				'const projectIndex = args.indexOf("-p");',
				'if (projectIndex !== -1) {',
				'\tconst config = JSON.parse(fs.readFileSync(path.resolve(args[projectIndex + 1]), "utf8"));',
				'\tconst configDir = path.dirname(path.resolve(args[projectIndex + 1]));',
				'\tfiles = (config.files ?? []).map(file => path.resolve(configDir, file));',
				'}',
				'const matches = files.filter(file => fs.readFileSync(file, "utf8").includes("typeErrorSentinel"));',
				'for (const file of matches) {',
				'\tconsole.log(`${file}(1,25): error TS2322: Type \'string\' is not assignable to type \'number\'.`);',
				'}',
				'process.exit(matches.length === 0 ? 0 : 1);',
				'',
			].join("\n"),
			"utf8",
		);
		chmodSync(compiler, 0o755);

		stageRepoFile(repo, "src/entry.ts", "export const value: number = typeErrorSentinel;\n");

		const { pi, handlers } = makePi({ exec: () => undefined });
		qualityGate(pi as never);
		const result = (await handlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "git commit -m 'x'" } },
			{ cwd: repo, ui: { notify() {} } },
		)) as { block?: boolean; reason?: string };

		assert.equal(result?.block, true);
		assert.match(result?.reason ?? "", /ts:TS2322/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
