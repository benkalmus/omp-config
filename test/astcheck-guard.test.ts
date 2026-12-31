import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import astcheckGuard from "../omp/.omp/agent/hooks/post/astcheck-guard.ts";
import { astReport, initRepo, makePi } from "./quality-test-support.ts";

test("redundant-receiver-param-emits-one-time-note-without-blocking-mid-edit", async () => {
	// Setup
	const repo = initRepo({ "pkg/a/svc.go": "package a\n" });
	try {
		const base = astReport();
		const current = astReport({
			rule_findings: [
				{
					file: "svc.go",
					line: 10,
					rule: "redundant-receiver-param",
					severity: "error",
					symbol: "(*Svc).run",
					message: 'method (*Svc).run takes param "cfg" always passed as receiver.cfg',
					value: 1,
				},
			],
		});
		const { pi, handlers } = makePi({
			astcheck(args) {
				const dir = args[1] ?? "";
				return {
					code: 0,
					stdout: JSON.stringify(dir.includes("quality-rev-") ? base : current),
					stderr: "",
				};
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;

		// Action
		const first = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string } | undefined;
		const second = (await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } },
			{ cwd: repo },
		)) as { additionalContext?: string } | undefined;

		// Assert
		const context = first?.additionalContext ?? "";
		assert.match(context, /^\[astcheck-guard\]/);
		assert.doesNotMatch(context, /FIX pkg\/a\/svc\.go/);
		assert.match(
			context,
			/NOTE pkg\/a\/svc\.go: redundant-receiver-param on \(\*Svc\)\.run — update signature and callers before commit/,
		);
		assert.equal(second, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("preexisting-redundant-receiver-param-stays-silent-mid-edit", async () => {
	// Setup
	const repo = initRepo({ "pkg/a/svc.go": "package a\n" });
	try {
		const finding = {
			file: "svc.go",
			line: 10,
			rule: "redundant-receiver-param",
			severity: "error",
			symbol: "(*Svc).run",
			message: 'method (*Svc).run takes param "cfg" always passed as receiver.cfg',
			value: 1,
		};
		const steady = astReport({ rule_findings: [finding] });
		const { pi, handlers } = makePi({
			astcheck() {
				return { code: 0, stdout: JSON.stringify(steady), stderr: "" };
			},
		});
		astcheckGuard(pi as never);
		const toolResult = handlers.get("tool_result")!;

		// Action
		const result = await toolResult(
			{ isError: false, toolName: "write", input: { path: "pkg/a/svc.go" } },
			{ cwd: repo },
		);

		// Assert
		assert.equal(result, undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
