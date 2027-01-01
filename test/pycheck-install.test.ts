import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensurePycheck } from "../omp/.omp/agent/hooks/lib/pycheck.ts";

test("installs pycheck into the Go bin directory when PATH lacks it", async () => {
	// Setup
	const home = mkdtempSync(join(tmpdir(), "pycheck-install-home-"));
	const emptyBin = join(home, "empty-bin");
	mkdirSync(emptyBin, { recursive: true });
	const installed = join(home, "go", "bin", "pycheck");
	const saved = { HOME: process.env.HOME, PATH: process.env.PATH, GOBIN: process.env.GOBIN, GOPATH: process.env.GOPATH };
	process.env.HOME = home;
	process.env.PATH = emptyBin;
	delete process.env.GOBIN;
	delete process.env.GOPATH;

	try {
		// Action
		const result = await ensurePycheck({} as never);
		// Assert
		assert.equal(result, null);
		assert.equal(existsSync(installed), true);
	} finally {
		if (saved.HOME === undefined) delete process.env.HOME;
		else process.env.HOME = saved.HOME;
		if (saved.PATH === undefined) delete process.env.PATH;
		else process.env.PATH = saved.PATH;
		if (saved.GOBIN === undefined) delete process.env.GOBIN;
		else process.env.GOBIN = saved.GOBIN;
		if (saved.GOPATH === undefined) delete process.env.GOPATH;
		else process.env.GOPATH = saved.GOPATH;
		rmSync(home, { recursive: true, force: true });
	}
});
