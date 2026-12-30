import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import {
	stageRepoFile,
	makePi,
	initRepo,
	writeRepoFile,
} from "./quality-test-support.ts";
import qualityGate from "../omp/.omp/agent/hooks/post/quality-gate.ts";

const PASS_THROUGH_MODULE = `def _forward(value):
    return helper(value)


def helper(value):
    return value


def runner():
    return _forward(1)
`;

function hugeHotspot(): string {
	const conditions = Array.from({ length: 17 }, (_, index) => {
		const prefix = index === 0 ? "if" : "elif";
		return `    ${prefix} value == ${index}:\n        return ${index}`;
	});
	return `def huge(value):\n    if value is None:\n        return -1\n${conditions.join("\n")}\n    return -1\n`;
}

function makeContext(repo: string) {
	const { pi, handlers } = makePi({ exec: () => undefined });
	qualityGate(pi as never);
	return {
		ctx: { cwd: repo, ui: { notify() {} } },
		toolCall: handlers.get("tool_call")!,
	};
}

test("pilot-accepted complexity finding blocks in strict mode", async () => {
	const repo = initRepo({ "pkg/a/foo.py": "def huge(value):\n    return value\n" });
	try {
		stageRepoFile(repo, "pkg/a/foo.py", hugeHotspot());
		const { ctx, toolCall } = makeContext(repo);
		const result = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'x'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(result?.block, true);
		assert.match(result?.reason ?? "", /complexity hotspot/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("default config blocks Python wrapper findings", async () => {
	const repo = initRepo({ "pkg/a/foo.py": "def helper(value):\n    return value\n" });
	try {
		stageRepoFile(repo, "pkg/a/foo.py", PASS_THROUGH_MODULE);
		const { ctx, toolCall } = makeContext(repo);
		const result = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'x'" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(result?.block, true);
		assert.match(result?.reason ?? "", /pass-through wrapper/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("explicit advisory config in HEAD suppresses blocking findings while uncommitted working-tree downgrade does not", async () => {
	const repo = initRepo({
		"pkg/a/foo.py": "def helper(value):\n    return value\n",
		".omp-quality.json": JSON.stringify({ enforcement: "advisory", blockingCategories: [] }),
	});
	try {
		stageRepoFile(repo, "pkg/a/foo.py", PASS_THROUGH_MODULE);
		const { ctx, toolCall } = makeContext(repo);
		const result = await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'x'" } },
			ctx,
		);
		assert.equal(result, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}

	// Uncommitted working-tree .omp-quality.json cannot self-downgrade enforcement.
	const tamperRepo = initRepo({ "pkg/a/foo.py": "def helper(value):\n    return value\n" });
	try {
		writeRepoFile(tamperRepo, ".omp-quality.json", JSON.stringify({ enforcement: "advisory", blockingCategories: [] }));
		stageRepoFile(tamperRepo, "pkg/a/foo.py", PASS_THROUGH_MODULE);
		const { ctx, toolCall } = makeContext(tamperRepo);
		const blocked = (await toolCall(
			{ toolName: "bash", input: { command: "git commit -m 'x'" } },
			ctx,
		)) as { block?: boolean };
		assert.equal(blocked?.block, true);
	} finally {
		rmSync(tamperRepo, { recursive: true, force: true });
	}
});
