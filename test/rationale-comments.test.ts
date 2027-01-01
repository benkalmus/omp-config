import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseShellcheckFindings, shAdapter } from "../omp/.omp/agent/hooks/lib/adapters/sh.ts";
import { makeQualityReport } from "../omp/.omp/agent/hooks/lib/quality.ts";
import {
	extractAllCommentWordSets,
	extractRationaleComments,
	findDroppedRationaleComments,
	isRationaleCodeFile,
} from "../omp/.omp/agent/hooks/lib/rationale-comments.ts";
import {
	hasShellExtension,
	inspectShellFileShebang,
	isExtensionlessCandidate,
	isShellScriptPath,
	parseShellShebang,
} from "../omp/.omp/agent/hooks/lib/shebang.ts";
import { makePi } from "./quality-test-support.ts";

test("parses-shell-shebangs-and-excludes-zsh", () => {
	assert.deepEqual(parseShellShebang("#!/bin/bash"), {
		dialect: "bash",
		isZsh: false,
		interpreter: "bash",
	});
	assert.deepEqual(parseShellShebang("#!/bin/sh\r"), {
		dialect: "posix",
		isZsh: false,
		interpreter: "sh",
	});
	assert.deepEqual(parseShellShebang("#!/opt/homebrew/bin/bash"), {
		dialect: "bash",
		isZsh: false,
		interpreter: "bash",
	});
	assert.deepEqual(parseShellShebang("#!/usr/bin/env -S bash -euo pipefail"), {
		dialect: "bash",
		isZsh: false,
		interpreter: "bash",
	});
	assert.deepEqual(parseShellShebang("#!/usr/bin/env dash"), {
		dialect: "posix",
		isZsh: false,
		interpreter: "dash",
	});
	assert.deepEqual(parseShellShebang("#!/usr/bin/env ksh"), {
		dialect: "ksh",
		isZsh: false,
		interpreter: "ksh",
	});
	assert.deepEqual(parseShellShebang("#!/usr/bin/env bats"), {
		dialect: "bats",
		isZsh: false,
		interpreter: "bats",
	});
	assert.deepEqual(parseShellShebang("#!/bin/zsh"), {
		dialect: null,
		isZsh: true,
		interpreter: "zsh",
	});
	assert.deepEqual(parseShellShebang("#!/usr/bin/env -S zsh -f"), {
		dialect: null,
		isZsh: true,
		interpreter: "zsh",
	});
	assert.deepEqual(parseShellShebang("#!/usr/bin/env python3"), {
		dialect: null,
		isZsh: false,
		interpreter: null,
	});
});

test("inspects-shell-files-on-disk-and-skips-zsh-and-binaries", () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "shebang-test-")));
	try {
		const zshSh = join(dir, "legacy.sh");
		const bashBin = join(dir, "deploy");
		const makefile = join(dir, "Makefile");
		const binFile = join(dir, "blob");
		writeFileSync(zshSh, "#!/bin/zsh\necho hi\n", "utf8");
		writeFileSync(bashBin, "#!/usr/bin/env bash\necho ok\n", "utf8");
		writeFileSync(makefile, "#!/bin/sh\nall:\n\techo hi\n", "utf8");
		writeFileSync(binFile, Buffer.from("#!/bin/bash\0binary\n"));

		assert.equal(hasShellExtension("script.SH"), true);
		assert.equal(hasShellExtension("script.bats"), true);
		assert.equal(isExtensionlessCandidate("bin/deploy"), true);
		assert.equal(isExtensionlessCandidate("Makefile"), false);
		assert.equal(isExtensionlessCandidate(".git/hooks/pre-commit"), false);

		assert.equal(isShellScriptPath(zshSh), false);
		assert.equal(isShellScriptPath(bashBin), true);
		assert.equal(isShellScriptPath(makefile), false);
		assert.equal(inspectShellFileShebang(binFile).dialect, null);
		assert.equal(isShellScriptPath(binFile), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("extracts-shell-rationale-comments-skipping-shebang-and-directives", () => {
	const src = [
		"#!/usr/bin/env bash",
		"# NOTE: Keep lock acquisition before rotating logs to avoid losing buffered writes.",
		"",
		"# NOTE: shellcheck disable=SC2086 because directive blocks must not count as rationale.",
		"run() {",
		"  # NOTE: Flush descriptors explicitly because subshell pipelines buffer until EOF.",
		"  echo ok",
		"}",
	].join("\n");

	assert.equal(isRationaleCodeFile("scripts/rotate.sh", src), true);
	assert.equal(isRationaleCodeFile("scripts/rotate", src), true);
	assert.equal(isRationaleCodeFile("scripts/esm.mjs"), true);
	assert.equal(isRationaleCodeFile("scripts/mod.mts"), true);
	assert.equal(isRationaleCodeFile("scripts/test_rotate.sh", src), false);
	assert.equal(isRationaleCodeFile("scripts/rotate_test.bash", src), false);
	assert.equal(isRationaleCodeFile("scripts/rotate.bats", src), false);
	assert.equal(isRationaleCodeFile("scripts/zsh_only.sh", "#!/bin/zsh\n# NOTE: zsh specific comment for testing\n"), false);

	const comments = extractRationaleComments("scripts/rotate.sh", src);
	assert.equal(comments.length, 2);
	assert.equal(comments[0].line, 2);
	assert.equal(comments[0].preview.startsWith("NOTE: Keep lock acquisition"), true);
	assert.equal(comments[1].line, 6);

	const dropped = findDroppedRationaleComments(
		"scripts/rotate.sh",
		src,
		extractAllCommentWordSets("scripts/rotate.sh", "#!/usr/bin/env bash\nrun() {\n  echo ok\n}\n"),
	);
	assert.equal(dropped.length, 2);
});

test("maps-shellcheck-severities-and-deduplicates-owned-codes", () => {
	const unitDir = "/tmp/sh-unit";
	const stdout = JSON.stringify({
		comments: [
			{
				file: "/tmp/sh-unit/deploy.sh",
				line: 10,
				level: "info",
				code: 2086,
				message: "Double quote to prevent globbing and word splitting.",
			},
			{
				file: "/tmp/sh-unit/deploy.sh",
				line: 12,
				level: "warning",
				code: 2115,
				message: "Use ${var:?} to ensure this never expands to / .",
			},
			{
				file: "/tmp/sh-unit/deploy.sh",
				line: 14,
				level: "error",
				code: 1071,
				message: "ShellCheck only supports sh/bash/dash/ksh scripts.",
			},
			{
				file: "/tmp/sh-unit/deploy.sh",
				line: 15,
				level: "error",
				code: 1072,
				message: "Unexpected eof.",
			},
			{
				file: "/tmp/sh-unit/deploy.sh",
				line: 16,
				level: "warning",
				code: 2034,
				message: "unused appears unused.",
			},
			{
				file: "/tmp/sh-unit/deploy.sh",
				line: 18,
				level: "style",
				code: 2006,
				message: "Use $(...) notation instead of legacy backticks.",
			},
			{
				file: "/tmp/sh-unit/deploy.sh",
				line: 20,
				level: "info",
				code: 2059,
				message: "Uncurated info item should be dropped.",
			},
		],
	});

	// When shcheck already flagged deploy.sh:12, SC2115 on line 12 is deduplicated; otherwise SC2115 blocks.
	const deduped = parseShellcheckFindings(stdout, unitDir, "/tmp", new Set(["deploy.sh:12"]));
	assert.deepEqual(deduped, [
		{
			rule: "shellcheck:SC2086",
			file: "deploy.sh",
			line: 10,
			severity: "error",
			message: "Double quote to prevent globbing and word splitting.",
			source: "sh:shellcheck",
		},
		{
			rule: "shellcheck:SC2034",
			file: "deploy.sh",
			line: 16,
			severity: "advisory",
			message: "unused appears unused.",
			source: "sh:shellcheck",
		},
	]);
	const unowned = parseShellcheckFindings(stdout, unitDir, "/tmp");
	assert.equal(unowned.some(f => f.rule === "shellcheck:SC2115" && f.severity === "error"), true);
});

test("sh-adapter-merges-shcheck-and-skips-missing-shellcheck-gracefully", async () => {
	const unitDir = realpathSync(mkdtempSync(join(tmpdir(), "sh-adapter-")));
	try {
		writeFileSync(join(unitDir, "deploy.sh"), "#!/usr/bin/env bash\nrun() {\n  echo \"$1\"\n}\n", "utf8");
		writeFileSync(join(unitDir, "skip.sh"), "#!/bin/zsh\necho zsh\n", "utf8");
		const shReport = makeQualityReport({
			productionLines: 4,
			functions: [
				{
					file: "deploy.sh",
					name: "run",
					line: 2,
					cyclomatic: 1,
					cognitive: 0,
					paramCount: 1,
					maxDepth: 0,
					exported: true,
					passThrough: false,
				},
			],
			singleUse: [],
			spacedSubtests: [],
			suppressions: [],
			testSkips: [],
			deadPrivate: [],
			ruleFindings: [],
		});
		const { pi } = makePi({
			exec(cmd) {
				if (cmd.endsWith("shcheck")) {
					return { code: 0, stdout: JSON.stringify(shReport), stderr: "" };
				}
				if (cmd.endsWith("shellcheck")) {
					throw new Error("spawn shellcheck ENOENT");
				}
				return undefined;
			},
		});

		const report = await shAdapter.analyze(pi as never, {
			unitDir,
			cwd: unitDir,
			repoRoot: unitDir,
			referenceCorpus: "unit",
		});
		assert.equal(report.summary.funcCount, 1);
		assert.deepEqual(Object.keys(report.fileStats ?? {}), ["deploy.sh"]);
		assert.deepEqual(report.metadata?.skippedChecks, ["sh:shellcheck"]);
	} finally {
		rmSync(unitDir, { recursive: true, force: true });
	}
});
