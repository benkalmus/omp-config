import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { canonicalize, snapshotUnits, type UnitSnapshotSpec } from "../omp/.omp/agent/hooks/lib/snapshot.ts";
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

test("worktree snapshots exclude gitignored and deleted files", async () => {
	const repo = initRepo({
		".gitignore": "pkg/a/runs/\n",
		"pkg/a/keep.ts": "export const keep = 1;\n",
		"pkg/a/gone.ts": "export const gone = 2;\n",
	});
	try {
		writeFileSync(join(repo, "pkg/a/untracked.ts"), "export const extra = 3;\n");
		mkdirSync(join(repo, "pkg/a/runs"), { recursive: true });
		writeFileSync(join(repo, "pkg/a/runs/_omp_touch.cjs"), "module.exports = () => 1;\n");
		rmSync(join(repo, "pkg/a/gone.ts"));

		const { pi } = makePi();
		const tsSpec: UnitSnapshotSpec = {
			relDir: "pkg/a",
			extensions: [".ts", ".cjs"],
			shallow: false,
			ignoreSegments: ["node_modules"],
		};
		const snapshot = await snapshotUnits(pi as never, repo, { kind: "worktree" }, [tsSpec]);
		try {
			assert.notEqual(snapshot.root, repo);
			assert.equal(existsSync(join(snapshot.root, "pkg/a/keep.ts")), true);
			assert.equal(existsSync(join(snapshot.root, "pkg/a/untracked.ts")), true);
			assert.equal(existsSync(join(snapshot.root, "pkg/a/gone.ts")), false);
			assert.equal(existsSync(join(snapshot.root, "pkg/a/runs/_omp_touch.cjs")), false);
		} finally {
			snapshot.cleanup();
		}
		assert.equal(existsSync(snapshot.root), false);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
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

test("deduplicates overlapping specs and aborts when deadline is reached", async () => {
	const repo = initRepo({
		"pkg/a/one.go": "package a\n",
		"pkg/b/two.go": "package b\n",
	});
	try {
		const { pi, calls } = makePi();
		const snapshot = await snapshotUnits(
			pi as never,
			repo,
			{ kind: "rev", rev: "HEAD" },
			[
				{ ...GO_SPEC, shallow: false },
				{ ...GO_SPEC, relDir: ".", shallow: false },
			],
		);
		try {
			assert.equal(readFileSync(join(snapshot.root, "pkg/a/one.go"), "utf8"), "package a\n");
			assert.equal(readFileSync(join(snapshot.root, "pkg/b/two.go"), "utf8"), "package b\n");
			const showOneCalls = calls.filter(c => c.cmd === "git" && c.args[0] === "show" && c.args[1] === "HEAD:pkg/a/one.go");
			assert.equal(showOneCalls.length, 1);
		} finally {
			snapshot.cleanup();
		}

		await assert.rejects(
			() => snapshotUnits(pi as never, repo, { kind: "rev", rev: "HEAD" }, [GO_SPEC], Date.now() - 10),
			/snapshot timed out \(commit gate deadline reached\)/,
		);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("snapshots-files-containing-self-timeout-regex-literals-from-rev-and-index", async () => {
	// Setup
	const timeoutLiteralSrc = [
		"package a",
		"// panic: test timed out after 10s",
		"// exceeded analysisTimeoutMs 5000",
		"func Ok() int { return 1 }",
		"",
	].join("\n");
	const repo = initRepo({ "pkg/a/timeout_regex.go": timeoutLiteralSrc });
	try {
		stageRepoFile(repo, "pkg/a/timeout_regex.go", `${timeoutLiteralSrc}// staged\n`);
		const { pi } = makePi();

		// Action
		const revSnap = await snapshotUnits(pi as never, repo, { kind: "rev", rev: "HEAD" }, [GO_SPEC]);
		const idxSnap = await snapshotUnits(pi as never, repo, { kind: "index" }, [GO_SPEC]);
		try {
			// Assert
			assert.equal(readFileSync(join(revSnap.root, "pkg/a/timeout_regex.go"), "utf8"), timeoutLiteralSrc);
			assert.equal(
				readFileSync(join(idxSnap.root, "pkg/a/timeout_regex.go"), "utf8"),
				`${timeoutLiteralSrc}// staged\n`,
			);
		} finally {
			revSnap.cleanup();
			idxSnap.cleanup();
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
