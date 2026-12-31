import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import astcheckInstall from "../omp/.omp/agent/hooks/post/astcheck-install.ts";

const REPO_ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}
interface FakePi {
	on(name: string, fn: Handler): void;
	exec(cmd: string, args: string[]): Promise<ExecResult>;
}

function setupHook(pi: FakePi) {
	const handlers = new Map<string, Handler>();
	astcheckInstall({
		on(name: string, fn: Handler) {
			handlers.set(name, fn);
		},
		exec: pi.exec,
	} as never);
	return {
		sessionStart: handlers.get("session_start")!,
		toolResult: handlers.get("tool_result")!,
	};
}

function withPath<T>(path: string, fn: () => Promise<T>): Promise<T> {
	const previous = process.env.PATH;
	process.env.PATH = path;
	return fn().finally(() => {
		process.env.PATH = previous;
	});
}

function makeBin(): { dir: string; binary: string } {
	const dir = mkdtempSync(join(tmpdir(), "astcheck-install-bin-"));
	const binary = join(dir, "astcheck");
	writeFileSync(binary, "");
	return { dir, binary };
}

async function withEmptyGoHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
	const home = mkdtempSync(join(tmpdir(), "astcheck-install-home-"));
	const saved = { HOME: process.env.HOME, GOBIN: process.env.GOBIN, GOPATH: process.env.GOPATH };
	process.env.HOME = home;
	delete process.env.GOBIN;
	delete process.env.GOPATH;
	try {
		return await fn(home);
	} finally {
		if (saved.HOME === undefined) delete process.env.HOME;
		else process.env.HOME = saved.HOME;
		if (saved.GOBIN === undefined) delete process.env.GOBIN;
		else process.env.GOBIN = saved.GOBIN;
		if (saved.GOPATH === undefined) delete process.env.GOPATH;
		else process.env.GOPATH = saved.GOPATH;
		rmSync(home, { recursive: true, force: true });
	}
}

test("skips rebuild when the installed binary is newer than source", async () => {
	const { dir, binary } = makeBin();
	utimesSync(binary, new Date("2030-01-01T00:00:00Z"), new Date("2030-01-01T00:00:00Z"));
	let calls = 0;
	const pi = { exec: async () => { calls++; return { code: 0, stdout: "", stderr: "" }; } };
	const { sessionStart } = setupHook(pi);
	const ctx = { hasUI: false, ui: { notify: () => {} } };

	try {
		await withPath(dir, async () => {
			await sessionStart({}, ctx);
		});
		assert.equal(calls, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("installs a missing binary during session start", async () => {
	const { dir, binary } = makeBin();
	rmSync(binary);
	const calls: string[][] = [];
	const pi = {
		exec: async (cmd: string, args: string[]) => {
			calls.push([cmd, ...args]);
			writeFileSync(binary, "");
			utimesSync(binary, new Date("2030-01-01T00:00:00Z"), new Date("2030-01-01T00:00:00Z"));
			return { code: 0, stdout: "", stderr: "" };
		},
	};
	const { sessionStart } = setupHook(pi);
	const ctx = { hasUI: false, ui: { notify: () => {} } };

	try {
		await withPath(dir, async () => {
			await withEmptyGoHome(async () => {
				await sessionStart({}, ctx);
			});
		});
		assert.deepEqual(calls, [["go", "-C", join(REPO_ROOT, "tools/astcheck"), "install", "."]]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("installs into the Go bin directory when PATH lacks astcheck", async () => {
	await withEmptyGoHome(async home => {
		const emptyBin = join(home, "empty-bin");
		const goBin = join(home, "go", "bin");
		mkdirSync(emptyBin, { recursive: true });
		const installed = join(goBin, "astcheck");
		const notes: string[] = [];
		const pi = {
			exec: async () => {
				mkdirSync(goBin, { recursive: true });
				writeFileSync(installed, "");
				utimesSync(installed, new Date("2030-01-01T00:00:00Z"), new Date("2030-01-01T00:00:00Z"));
				return { code: 0, stdout: "", stderr: "" };
			},
		};
		const { sessionStart } = setupHook(pi);
		const ctx = { hasUI: true, ui: { notify: (message: string) => notes.push(message) } };

		await withPath(emptyBin, async () => {
			await sessionStart({}, ctx);
		});
		assert.deepEqual(notes, []);
	});
});

test("reports install failure with the make command", async () => {
	const { dir, binary } = makeBin();
	utimesSync(binary, new Date("2000-01-01T00:00:00Z"), new Date("2000-01-01T00:00:00Z"));
	const notes: string[] = [];
	const pi = { exec: async () => ({ code: 1, stdout: "", stderr: "go install failed\nsecond line" }) };
	const { sessionStart } = setupHook(pi);
	const ctx = { hasUI: true, ui: { notify: (message: string) => notes.push(message) } };

	try {
		await withPath(dir, async () => {
			await sessionStart({}, ctx);
		});
		assert.equal(notes.length, 1);
		assert.match(notes[0], /failed to install astcheck: go install failed/);
		assert.match(notes[0], new RegExp(`make -C ${REPO_ROOT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} install-tools`));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("edit-triggered tool_result rechecks astcheck source changes", async () => {
	const { dir, binary } = makeBin();
	utimesSync(binary, new Date("2000-01-01T00:00:00Z"), new Date("2000-01-01T00:00:00Z"));
	const calls: string[][] = [];
	const pi = {
		exec: async (cmd: string, args: string[]) => {
			calls.push([cmd, ...args]);
			return { code: 1, stdout: "", stderr: "install failed" };
		},
	};
	const { toolResult } = setupHook(pi);

	try {
		await withPath(dir, async () => {
			const result = await toolResult(
				{
					isError: false,
					toolName: "edit",
					input: { path: "tools/astcheck/main.go" },
				},
				{},
			);
			assert.equal(calls.length, 1);
			if (!result || typeof result !== "object" || !("additionalContext" in result)) {
				assert.fail("expected additionalContext from failed install");
			}
			assert.equal(typeof result.additionalContext, "string");
			assert.match(result.additionalContext, /failed to install astcheck/);
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
