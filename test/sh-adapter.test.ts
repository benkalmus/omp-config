import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import astcheckGuard from "../omp/.omp/agent/hooks/post/astcheck-guard.ts";
import qualityGate from "../omp/.omp/agent/hooks/post/quality-gate.ts";
import { gitRun, initRepo, makePi, stageRepoFile, writeRepoFile } from "./quality-test-support.ts";

test("astcheck-guard-checks-sh-and-extensionless-bash-while-skipping-zsh", async () => {
	const root = initRepo({
		"scripts/deploy": [
			"#!/usr/bin/env bash",
			"set -euo pipefail",
			"run_ok() {",
			'\tlocal msg="$1"',
			'\techo "$msg"',
			"}",
			'run_ok "ready"',
		].join("\n") + "\n",
		"scripts/prompt.sh": [
			"#!/bin/zsh",
			"autoload -Uz compinit",
			"echo $unquoted_zsh_var",
		].join("\n") + "\n",
	});
	try {
		const { pi, handlers } = makePi();
		astcheckGuard(pi as ExtensionAPI);
		const onResult = handlers.get("tool_result");
		assert.ok(onResult, "expected tool_result handler");

		// Mutate extensionless bash script with unscoped-func-var + missing local
		const badDeploy = [
			"#!/usr/bin/env bash",
			"set -euo pipefail",
			"run_bad() {",
			'\tleaked_var="$1"',
			'\techo "$leaked_var"',
			"}",
			'run_bad "oops"',
		].join("\n") + "\n";
		writeRepoFile(root, "scripts/deploy", badDeploy);
		const bashRes = (await onResult!(
			{
				toolName: "write",
				isError: false,
				input: { path: join(root, "scripts", "deploy") },
			},
			{ cwd: root, hasUI: false },
		)) as { additionalContext?: string } | undefined;
		assert.ok(bashRes?.additionalContext, "expected guard feedback on extensionless bash script");
		assert.match(bashRes!.additionalContext!, /unscoped-func-var/);

		// Mutate .sh file with #!/bin/zsh shebang -> must be skipped cleanly without errors
		writeRepoFile(root, "scripts/prompt.sh", "#!/bin/zsh\nsetopt extended_glob\necho $foo\n");
		const zshRes = (await onResult!(
			{
				toolName: "write",
				isError: false,
				input: { path: join(root, "scripts", "prompt.sh") },
			},
			{ cwd: root, hasUI: false },
		)) as { additionalContext?: string } | undefined;
		assert.equal(zshRes, undefined, "zsh script must be skipped by astcheck-guard");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("quality-gate-enforces-single-owner-bash-rules-and-staged-extensionless-shebang", async () => {
	const badHome = ["", "Users", "alice", "secret.txt"].join("/");
	const root = initRepo({
		"bin/release": [
			"#!/usr/bin/env bash",
			"set -euo pipefail",
			'echo "clean"',
		].join("\n") + "\n",
	});
	try {
		// Stage extensionless script with hardcoded path + unguarded rm -rf "$DIR/"
		stageRepoFile(
			root,
			"bin/release",
			[
				"#!/usr/bin/env bash",
				"set -euo pipefail",
				'clean_dir() {',
				'\tlocal target="$1"',
				'\trm -rf "$target/"',
				`\tcat "${badHome}"`,
				"}",
				'clean_dir "$1"',
			].join("\n") + "\n",
		);
		const prevMode = process.env.OMP_GATE_MODE;
		process.env.OMP_GATE_MODE = "strict";
		try {
			const { pi, handlers } = makePi();
			qualityGate(pi as ExtensionAPI);
			const onCall = handlers.get("tool_call")!;
			const res = (await onCall(
				{ toolName: "bash", input: { command: 'git commit -m "update release" -m "No-Tests: script"' } },
				{ cwd: root, hasUI: false },
			)) as { block?: boolean; reason?: string } | undefined;
			assert.equal(res?.block, true);
			const reason = res?.reason ?? "";
			assert.match(reason, /unsafe-rm-or-eval/);
			assert.match(reason, /no-hardcoded-path/);
			// Single-owner checks: SC2115 must not double-fire alongside unsafe-rm-or-eval,
			// and hardcoded-paths.ts must not emit a duplicate second no-hardcoded-path GateFinding.
			assert.doesNotMatch(reason, /SC2115/);
			const universalBullets = reason.match(/^- \[universal\].*no-hardcoded-path/gm) ?? [];
			assert.equal(universalBullets.length, 1, `expected single-owner no-hardcoded-path finding, got:\n${reason}`);
		} finally {
			if (prevMode === undefined) delete process.env.OMP_GATE_MODE;
			else process.env.OMP_GATE_MODE = prevMode;
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("quality-gate-detects-cross-directory-dup-code-in-bash-python-and-ts", async () => {
	const root = initRepo({
		"scripts/a/deploy.sh": "#!/usr/bin/env bash\nset -euo pipefail\necho a\n",
		"scripts/b/deploy.sh": "#!/usr/bin/env bash\nset -euo pipefail\necho b\n",
		"py/a/mod.py": "def init_a() -> int:\n    return 1\n",
		"py/b/mod.py": "def init_b() -> int:\n    return 2\n",
	});
	try {
		const dupBash = (fnName: string) =>
			[
				"#!/usr/bin/env bash",
				"set -euo pipefail",
				`${fnName}() {`,
				'\tlocal mode="$1"',
				'\tlocal count="$2"',
				'\tif [[ "$mode" == "fast" ]]; then',
				'\t\techo "$((count * 2))"',
				"\t\treturn 0",
				"\tfi",
				'\techo "$((count + 10))"',
				"}",
				`${fnName} "fast" 3`,
			].join("\n") + "\n";
		stageRepoFile(root, "scripts/a/deploy.sh", dupBash("run_alpha"));
		stageRepoFile(root, "scripts/b/deploy.sh", dupBash("run_beta"));

		const dupPy = (fnName: string) =>
			[
				`def ${fnName}(mode: str, count: int) -> int:`,
				"    total = count + 1",
				'    if mode == "fast":',
				"        total = total * 2",
				"        return total + 3",
				'    if mode == "slow":',
				"        total = total + 10",
				"        return total - 4",
				"    return total - 1",
			].join("\n") + "\n";
		stageRepoFile(root, "py/a/mod.py", dupPy("compute_alpha"));
		stageRepoFile(root, "py/b/mod.py", dupPy("compute_beta"));

		const prevMode = process.env.OMP_GATE_MODE;
		process.env.OMP_GATE_MODE = "strict";
		try {
			const { pi, handlers } = makePi();
			qualityGate(pi as ExtensionAPI);
			const onCall = handlers.get("tool_call")!;
			const res = (await onCall(
				{ toolName: "bash", input: { command: 'git commit -m "cross dup" -m "No-Tests: fixture"' } },
				{ cwd: root, hasUI: false },
			)) as { block?: boolean; reason?: string } | undefined;
			assert.equal(res?.block, true);
			const reason = res?.reason ?? "";
			assert.match(reason, /cross-package duplicate\(s\) under scripts/);
			assert.match(reason, /cross-package duplicate\(s\) under py/);
		} finally {
			if (prevMode === undefined) delete process.env.OMP_GATE_MODE;
			else process.env.OMP_GATE_MODE = prevMode;
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("quality-gate-pauses-on-over-exported-ts-and-python-symbols-and-honors-allow-export", async () => {
	const root = initRepo({
		"pkg/util.ts": "export function usedHelper(x: number): number { return x + 1; }\n",
		"pkg/caller.ts": 'import { usedHelper } from "./util.ts";\nexport function run(): number { return usedHelper(2); }\n',
		"pymod/calc.py": '__all__ = ["used_fn"]\ndef used_fn(x: int) -> int:\n    return x + 1\n',
		"pymod/consumer.py": "from pymod.calc import used_fn\ndef run() -> int:\n    return used_fn(2)\n",
	});
	try {
		stageRepoFile(
			root,
			"pkg/util.ts",
			[
				"export function usedHelper(x: number): number { return x + 1; }",
				"export function leakedInternalTs(x: number): number { return x * 3; }",
			].join("\n") + "\n",
		);
		stageRepoFile(
			root,
			"pymod/calc.py",
			[
				'__all__ = ["used_fn", "leaked_internal_py"]',
				"def used_fn(x: int) -> int:",
				"    return x + 1",
				"def leaked_internal_py(x: int) -> int:",
				"    return x * 3",
			].join("\n") + "\n",
		);
		gitRun(root, ["status", "--short"]);

		const prevMode = process.env.OMP_GATE_MODE;
		process.env.OMP_GATE_MODE = "strict";
		try {
			const { pi, handlers } = makePi();
			qualityGate(pi as ExtensionAPI);
			const onCall = handlers.get("tool_call")!;

			const blocked = (await onCall(
				{ toolName: "bash", input: { command: 'git commit -m "add helpers" -m "No-Tests: small"' } },
				{ cwd: root, hasUI: false },
			)) as { block?: boolean; reason?: string } | undefined;
			assert.equal(blocked?.block, true);
			assert.match(blocked?.reason ?? "", /Over-exported symbol check:/);
			assert.match(blocked?.reason ?? "", /leakedInternalTs/);
			assert.match(blocked?.reason ?? "", /leaked_internal_py/);

			const allowed = (await onCall(
				{
					toolName: "bash",
					input: { command: 'git commit -m "add helpers" -m "No-Tests: small" -m "Allow-Export: public SDK"' },
				},
				{ cwd: root, hasUI: false },
			)) as { block?: boolean; reason?: string } | undefined;
			assert.equal(allowed?.block ?? false, false, `expected Allow-Export to clear pause, got: ${allowed?.reason}`);
		} finally {
			if (prevMode === undefined) delete process.env.OMP_GATE_MODE;
			else process.env.OMP_GATE_MODE = prevMode;
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("quality-gate-guards-scripts-under-build-directory-and-reports-cross-dup-tool-errors", async () => {
	const root = initRepo({
		"build/ci/a.sh": "#!/usr/bin/env bash\nset -euo pipefail\necho a\n",
		"build/release/b.sh": "#!/usr/bin/env bash\nset -euo pipefail\necho b\n",
	});
	try {
		stageRepoFile(
			root,
			"build/ci/a.sh",
			Array.from({ length: 12 }, (_, i) => (i === 0 ? "#!/usr/bin/env bash" : `echo "step ${i}"`)).join("\n") + "\n",
		);
		const prevMode = process.env.OMP_GATE_MODE;
		process.env.OMP_GATE_MODE = "strict";
		try {
			const { pi, handlers } = makePi();
			qualityGate(pi as ExtensionAPI);
			const res = (await handlers.get("tool_call")!(
				{ toolName: "bash", input: { command: 'git commit -m "build script" -m "No-Tests: build"' } },
				{ cwd: root, hasUI: false },
			)) as { block?: boolean; reason?: string } | undefined;
			assert.equal(res?.block, true);
			assert.match(res?.reason ?? "", /missing-strict-shell/);

			stageRepoFile(root, "build/ci/a.sh", "#!/usr/bin/env bash\nset -euo pipefail\necho ok1\n");
			stageRepoFile(root, "build/release/b.sh", "#!/usr/bin/env bash\nset -euo pipefail\necho ok2\n");
			let shcheckCalls = 0;
			const { pi: failPi, handlers: failHandlers } = makePi({
				exec(cmd) {
					if (cmd.endsWith("shcheck")) {
						shcheckCalls += 1;
						if (shcheckCalls >= 5) return { code: 2, stdout: "", stderr: "simulated cross-dup crash" };
					}
					return undefined;
				},
			});
			qualityGate(failPi as ExtensionAPI);
			const failRes = (await failHandlers.get("tool_call")!(
				{ toolName: "bash", input: { command: 'git commit -m "cross dup crash" -m "No-Tests: build"' } },
				{ cwd: root, hasUI: false },
			)) as { block?: boolean; reason?: string } | undefined;
			assert.equal(failRes?.block, true);
			assert.match(failRes?.reason ?? "", /cross-package sh dup scan failed/);
		} finally {
			if (prevMode === undefined) delete process.env.OMP_GATE_MODE;
			else process.env.OMP_GATE_MODE = prevMode;
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
