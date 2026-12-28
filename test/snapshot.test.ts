import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { canonicalize, snapshotUnits } from "../omp/.omp/agent/hooks/lib/snapshot.ts";
import { initRepo, makePi, stageRepoFile, writeRepoFile } from "./quality-test-support.ts";

const GO_SPEC = {
	relDir: "pkg/a",
	extensions: [".go"],
	shallow: true,
	ignoreSegments: ["testdata"],
};

test("snapshots HEAD files for a unit shallowly and ignores filtered paths", async () => {
	const repo = initRepo({
		"pkg/a/one.go": "package a\n",
		"pkg/a/two.py": "print('x')\n",
		"pkg/a/sub/nested.go": "package sub\n",
		"pkg/a/testdata/skip.go": "package testdata\n",
		"other/file.go": "package other\n",
	});
	try {
		const { pi } = makePi();
		const snapshot = await snapshotUnits(pi as never, repo, { kind: "rev", rev: "HEAD" }, [GO_SPEC]);
		try {
			assert.equal(readFileSync(join(snapshot.root, "pkg/a/one.go"), "utf8"), "package a\n");
			assert.equal(existsSync(join(snapshot.root, "pkg/a/two.py")), false);
			assert.equal(existsSync(join(snapshot.root, "pkg/a/sub/nested.go")), false);
			assert.equal(existsSync(join(snapshot.root, "pkg/a/testdata/skip.go")), false);
			assert.equal(existsSync(join(snapshot.root, "other/file.go")), false);
		} finally {
			snapshot.cleanup();
		}
		assert.equal(existsSync(snapshot.root), false);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("snapshots nested files when the spec is recursive and creates missing units", async () => {
	const repo = initRepo({
		"pkg/a/one.go": "package a\n",
		"pkg/a/sub/nested.go": "package sub\n",
	});
	try {
		const { pi } = makePi();
		const snapshot = await snapshotUnits(pi as never, repo, { kind: "rev", rev: "HEAD" }, [
			{ ...GO_SPEC, shallow: false },
			{ ...GO_SPEC, relDir: "pkg/new" },
		]);
		try {
			assert.equal(readFileSync(join(snapshot.root, "pkg/a/sub/nested.go"), "utf8"), "package sub\n");
			assert.equal(existsSync(join(snapshot.root, "pkg/new")), true);
		} finally {
			snapshot.cleanup();
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("snapshots the staged index instead of worktree edits", async () => {
	const repo = initRepo({ "pkg/a/one.go": "package a\n// head\n" });
	try {
		stageRepoFile(repo, "pkg/a/one.go", "package a\n// staged\n");
		writeRepoFile(repo, "pkg/a/one.go", "package a\n// worktree\n");
		writeRepoFile(repo, "pkg/a/untracked.go", "package a\n// untracked\n");

		const { pi } = makePi();
		const snapshot = await snapshotUnits(pi as never, repo, { kind: "index" }, [GO_SPEC]);
		try {
			assert.equal(
				readFileSync(join(snapshot.root, "pkg/a/one.go"), "utf8"),
				"package a\n// staged\n",
			);
			assert.equal(existsSync(join(snapshot.root, "pkg/a/untracked.go")), false);
		} finally {
			snapshot.cleanup();
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("worktree snapshots use the repository root without cleanup", async () => {
	const { pi } = makePi();
	const snapshot = await snapshotUnits(pi as never, "/repo", { kind: "worktree" }, [GO_SPEC]);
	assert.equal(snapshot.root, "/repo");
	snapshot.cleanup();
	assert.equal(snapshot.root, "/repo");
});

test("rejects an invalid base revision", async () => {
	const repo = initRepo({ "pkg/a/one.go": "package a\n" });
	try {
		const { pi } = makePi();
		await assert.rejects(
			() => snapshotUnits(pi as never, repo, { kind: "rev", rev: "missing-rev" }, [GO_SPEC]),
			/invalid base revision "missing-rev"/,
		);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("canonicalize resolves symlinked directories", () => {
	const repo = initRepo({ "pkg/a/one.go": "package a\n" });
	try {
		const ghost = `${repo}-link`;
		symlinkSync(repo, ghost);
		try {
			assert.equal(canonicalize(ghost), repo);
		} finally {
			rmSync(ghost, { force: true });
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("fails loudly when git cannot list the index", async () => {
	const { pi } = makePi({
		astcheck: () => ({ code: 0, stdout: "{}", stderr: "" }),
	});
	await assert.rejects(
		() => snapshotUnits(pi as never, "/definitely-not-a-repo", { kind: "index" }, [GO_SPEC]),
		/git ls-files failed/,
	);
});
