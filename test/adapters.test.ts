import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveExecutable } from "../omp/.omp/agent/hooks/lib/adapters.ts";

function restoreEnv(key: "PATH" | "GOBIN" | "GOPATH", value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

test("resolves analyzer executables from PATH with Go bin fallbacks", () => {
	// Setup
	const root = mkdtempSync(join(tmpdir(), "resolve-exec-"));
	const tool = "resolve-exec-fixture";
	const pathDir = join(root, "path-bin");
	const gobinDir = join(root, "gobin");
	const gopathDir = join(root, "gopath");
	for (const dir of [pathDir, gobinDir, join(gopathDir, "bin")]) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, tool), "");
	}
	const saved = { PATH: process.env.PATH, GOBIN: process.env.GOBIN, GOPATH: process.env.GOPATH };
	try {
		// Define testcases
		const cases = [
			{
				name: "finds-tool-on-path",
				env: { PATH: pathDir, GOBIN: "", GOPATH: "" },
				want: tool,
			},
			{
				name: "falls-back-to-gobin",
				env: { PATH: root, GOBIN: gobinDir, GOPATH: "" },
				want: join(gobinDir, tool),
			},
			{
				name: "falls-back-to-gopath-bin",
				env: { PATH: root, GOBIN: "", GOPATH: gopathDir },
				want: join(gopathDir, "bin", tool),
			},
			{
				name: "reports-missing-tool",
				env: { PATH: root, GOBIN: join(root, "missing"), GOPATH: "" },
				want: null,
			},
		];

		for (const item of cases) {
			// Action
			process.env.PATH = item.env.PATH;
			process.env.GOBIN = item.env.GOBIN;
			process.env.GOPATH = item.env.GOPATH;
			const found = resolveExecutable(tool);
			// Assert
			assert.equal(found, item.want, item.name);
		}
	} finally {
		restoreEnv("PATH", saved.PATH);
		restoreEnv("GOBIN", saved.GOBIN);
		restoreEnv("GOPATH", saved.GOPATH);
		rmSync(root, { recursive: true, force: true });
	}
});
