import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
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

function installFakeTsc(repo: string): void {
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
			"",
		].join("\n"),
		"utf8",
	);
	chmodSync(compiler, 0o755);
}

test("clean-ts-commit-skips-base-tsc-while-preexisting-error-runs-both", async () => {
	const cases = [
		{
			name: "clean-ts-commit-runs-tsc-once",
			baseEntry: "export const value: number = 1;\n",
			stagedEntry: "export const value: number = 2;\n",
			wantTscCalls: 1,
		},
		{
			name: "preexisting-tsc-error-runs-both-and-does-not-block",
			baseEntry: "export const value: number = typeErrorSentinel;\n",
			stagedEntry: "export const value: number = typeErrorSentinel;\nexport const extra: number = 2;\n",
			wantTscCalls: 2,
		},
	];

	for (const tc of cases) {
		const repo = initRepo({
			"package.json": JSON.stringify({ private: true, devDependencies: { typescript: "5.6.3" } }),
			"tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
			".omp-quality.json": JSON.stringify({ enforcement: "block" }),
			"src/entry.ts": tc.baseEntry,
		});
		try {
			installFakeTsc(repo);
			stageRepoFile(repo, "src/entry.ts", tc.stagedEntry);

			const { pi, handlers, calls } = makePi();
			qualityGate(pi as never);
			const result = (await handlers.get("tool_call")!(
				{ toolName: "bash", input: { command: "git commit -m 'ts change'" } },
				{ cwd: repo, ui: { notify() {} } },
			)) as { block?: boolean; reason?: string } | undefined;

			const tscCalls = calls.filter(c => basename(c.cmd) === "tsc").length;
			assert.notEqual(result?.block, true, `${tc.name}: unexpected block=${JSON.stringify(result)}`);
			assert.equal(tscCalls, tc.wantTscCalls, tc.name);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	}
});

test("tsc-timeout-or-tight-deadline-allows-commit-with-skipped-advisory", async () => {
	const repo = initRepo({
		"package.json": JSON.stringify({ private: true, devDependencies: { typescript: "5.6.3" } }),
		"tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
		".omp-quality.json": JSON.stringify({ enforcement: "block" }),
		"src/entry.ts": "export const value: number = 1;\n",
	});
	const prevTimeout = process.env.OMP_COMMIT_GATE_TIMEOUT_MS;
	try {
		installFakeTsc(repo);
		stageRepoFile(repo, "src/entry.ts", "export const value: number = 2;\n");
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };
		const event = { toolName: "bash", input: { command: "git commit -m 'ts timeout test'" } };

		// ETIMEDOUT from tsc does not block and surfaces skipped ts:tsc advisory.
		const timeoutPi = makePi({
			exec(cmd) {
				if (basename(cmd) === "tsc") return { code: -1, stdout: "", stderr: "ETIMEDOUT" };
				return undefined;
			},
		});
		qualityGate(timeoutPi.pi as never);
		const preTimeout = (await timeoutPi.handlers.get("tool_call")!(event, ctx)) as { block?: boolean; reason?: string } | undefined;
		const postTimeout = (await timeoutPi.handlers.get("tool_result")!(event, ctx)) as { additionalContext?: string } | undefined;
		assert.notEqual(preTimeout?.block, true, `ETIMEDOUT should not block: ${JSON.stringify(preTimeout)}`);
		assert.match(postTimeout?.additionalContext ?? "", /skipped ts:tsc \(commit gate deadline reached\)/);

		// Tight OMP_COMMIT_GATE_TIMEOUT_MS does not block and emits deadline-skipped advisory.
		process.env.OMP_COMMIT_GATE_TIMEOUT_MS = "1";
		const tightPi = makePi();
		qualityGate(tightPi.pi as never);
		const preTight = (await tightPi.handlers.get("tool_call")!(event, ctx)) as { block?: boolean; reason?: string } | undefined;
		const postTight = (await tightPi.handlers.get("tool_result")!(event, ctx)) as { additionalContext?: string } | undefined;
		assert.notEqual(preTight?.block, true, `tight deadline should not block: ${JSON.stringify(preTight)}`);
		assert.match(postTight?.additionalContext ?? "", /skipped .+ \(commit gate deadline reached\)/);
	} finally {
		if (prevTimeout === undefined) delete process.env.OMP_COMMIT_GATE_TIMEOUT_MS;
		else process.env.OMP_COMMIT_GATE_TIMEOUT_MS = prevTimeout;
		rmSync(repo, { recursive: true, force: true });
	}
});

test("base-tsc-timeout-with-preexisting-error-does-not-false-block-and-emits-skipped-advisory", async () => {
	const repo = initRepo({
		"package.json": JSON.stringify({ private: true, devDependencies: { typescript: "5.6.3" } }),
		"tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
		".omp-quality.json": JSON.stringify({ enforcement: "block" }),
		"src/entry.ts": "export const value: number = typeErrorSentinel;\n",
	});
	try {
		installFakeTsc(repo);
		stageRepoFile(repo, "src/entry.ts", "export const value: number = typeErrorSentinel;\nexport const extra: number = 2;\n");
		const ctx = { cwd: repo, hasUI: false, ui: { notify() {} } };
		const event = { toolName: "bash", input: { command: "git commit -m 'base tsc timeout'" } };

		let tscCallCount = 0;
		const { pi, handlers } = makePi({
			exec(cmd) {
				if (basename(cmd) === "tsc") {
					tscCallCount += 1;
					if (tscCallCount === 2) return { code: -1, stdout: "", stderr: "ETIMEDOUT" };
				}
				return undefined;
			},
		});
		qualityGate(pi as never);
		const pre = (await handlers.get("tool_call")!(event, ctx)) as { block?: boolean; reason?: string } | undefined;
		const post = (await handlers.get("tool_result")!(event, ctx)) as { additionalContext?: string } | undefined;

		assert.equal(tscCallCount, 2, "expected current tsc (1st) then base tsc (2nd)");
		assert.notEqual(pre?.block, true, `base tsc timeout must not false-block pre-existing TS2322: ${JSON.stringify(pre)}`);
		assert.match(post?.additionalContext ?? "", /skipped ts:tsc \(commit gate deadline reached\)/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
