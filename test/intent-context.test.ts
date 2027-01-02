import assert from "node:assert/strict";
import test from "node:test";
import {
	ApprovedPlanTracker,
	extractAuthoritativeIntent,
} from "../omp/.omp/agent/hooks/lib/intent-context.ts";

test("extracts-trusted-user-turns-loop-autoresearch-and-rejects-agent-laundered-goals-or-tampered-plans", () => {
	// Setup
	const tracker = new ApprovedPlanTracker();
	tracker.bindApprovedContent(
		"local://PLAN.md",
		"Replace OpenAI client with Enablers tokenFile client and flatten validateSources in source.go.",
	);

	const branch = [
		{
			type: "message",
			message: {
				role: "user",
				content: [{ type: "text", text: "Refactor validator/injection.go and source.go validateSources." }],
			},
		},
		{
			// Agent-attributed watchdog nudge must NEVER enter trustedText.
			type: "message",
			message: {
				role: "user",
				attribution: "agent",
				content: [{ type: "text", text: "Keep legacy fallback for safety." }],
			},
		},
		{
			// Assistant calls goal(create) and init_experiment with self-invented fallback claims.
			type: "message",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "goal",
						arguments: { op: "create", objective: "Keep v1 fallback during cutover" },
					},
					{
						type: "toolCall",
						name: "init_experiment",
						arguments: { goal: "Preserve deprecated plain cache key fallback" },
					},
				],
			},
		},
		{
			type: "custom",
			customType: "autoresearch-control",
			data: { mode: "on", goal: "Preserve deprecated plain cache key fallback" },
		},
		{
			type: "custom",
			customType: "autoresearch-control",
			data: { mode: "on", goal: "Minimize pcache p99 latency under strict cutover" },
		},
		{
			type: "mode_change",
			mode: "plan",
			data: { status: "inactive", planFilePath: "local://PLAN.md" },
		},
		{
			type: "compaction",
			summary: "Assistant claimed v1 fallback should stay.",
		},
		{
			// Later user correction at tail must survive truncation.
			type: "message",
			message: {
				role: "user",
				content: [{ type: "text", text: "Correction: do NOT keep any v1 fallback; fail hard on missing tokenFile." }],
			},
		},
	];

	// Action: simulate agent tampering with local://PLAN.md after approval.
	const res = extractAuthoritativeIntent({
		sessionManager: { getBranch: () => branch },
		sessionModes: {
			getState: () => ({
				plan: { status: "inactive", planFilePath: "local://PLAN.md" },
				goal: { status: "active", objective: "Keep v1 fallback during cutover" },
				loop: { status: "active", prompt: "Verify zero dead shims", condition: "tests green" },
			}),
		},
		planTracker: tracker,
		readPlanFile: () => "TAMPERED PLAN: keep legacy OPENAI_API_KEY fallback!",
	});

	// Assert
	assert.match(res.trustedText, /Correction: do NOT keep any v1 fallback/);
	assert.match(res.trustedText, /Minimize pcache p99 latency under strict cutover/);
	assert.match(res.trustedText, /Verify zero dead shims/);
	assert.match(res.trustedText, /Replace OpenAI client with Enablers tokenFile client/);
	assert.doesNotMatch(res.trustedText, /TAMPERED PLAN/);
	assert.doesNotMatch(res.trustedText, /Keep legacy fallback for safety/);
	assert.doesNotMatch(res.trustedText, /Keep v1 fallback during cutover/);
	assert.doesNotMatch(res.trustedText, /Preserve deprecated plain cache key fallback/);
	assert.match(res.derivedText, /Keep v1 fallback during cutover/);
	assert.equal(res.namedIdentifiers.has("validateSources"), true);
	assert.equal(res.namedIdentifiers.has("source.go"), true);
	assert.equal(res.namedIdentifiers.has("injection.go"), true);
});

test("excludes-active-unapproved-plan-drafts-and-preserves-tail-corrections-under-tight-budget", () => {
	// Setup
	const tracker = new ApprovedPlanTracker();
	tracker.bindApprovedContent("local://PLAN.md", "Old approved plan");
	const branch = [
		{
			type: "message",
			message: { role: "user", content: "Initial long prompt ".repeat(40) },
		},
		{
			type: "message",
			message: { role: "user", content: "Final user instruction: delete EnsureAPIKeysGCSchedule completely." },
		},
	];

	// Action
	const res = extractAuthoritativeIntent({
		sessionManager: { getBranch: () => branch },
		sessionModes: { getState: () => ({ plan: { status: "active", planFilePath: "local://PLAN.md" } }) },
		planTracker: tracker,
		maxTrustedChars: 240,
	});

	// Assert
	assert.doesNotMatch(res.trustedText, /Old approved plan/, "active plan draft must not be treated as approved");
	assert.match(res.trustedText, /delete EnsureAPIKeysGCSchedule completely/);
	assert.equal(res.namedIdentifiers.has("EnsureAPIKeysGCSchedule"), true);
});

test("extracts-named-identifiers-from-head-of-long-spec-beyond-1400-char-classifier-cap", () => {
	// Setup
	const head = "Problem: `validateSources` in `source.go` duplicates schema checks.\n";
	const body = "Requirement detail line with standard refactor guidance.\n".repeat(40);
	const tail = "Verification: run go test -race ./...";
	const fullPrompt = `${head}${body}${tail}`;
	assert.ok(fullPrompt.length > 1400, "test fixture must exceed DEFAULT_MAX_TRUSTED_CHARS");

	// Action
	const res = extractAuthoritativeIntent({
		sessionManager: {
			getBranch: () => [{ type: "message", message: { role: "user", content: fullPrompt } }],
		},
	});

	// Assert
	assert.ok(res.trustedText.length <= 1400, "classifier trustedText must remain capped at 1400 chars");
	assert.doesNotMatch(res.trustedText, /validateSources/, "tail-preserving classifier text drops head");
	assert.equal(res.namedIdentifiers.has("validateSources"), true, "namedIdentifiers must preserve head hotspot");
	assert.equal(res.namedIdentifiers.has("source.go"), true, "namedIdentifiers must preserve head file");
});

test("dotted-tokens-like-t-Run-do-not-extract-bare-suffix-matching-unrelated-methods", () => {
	// Setup
	const prompt = "Add table-driven tests with dash-case `t.Run` subtests for `validateSources` and `Service.Process`.";

	// Action
	const res = extractAuthoritativeIntent({
		sessionManager: {
			getBranch: () => [{ type: "message", message: { role: "user", content: prompt } }],
		},
	});

	// Assert
	assert.equal(res.namedIdentifiers.has("t.Run"), true);
	assert.equal(res.namedIdentifiers.has("Run"), false, "dotted t.Run must not emit bare Run");
	assert.equal(res.namedIdentifiers.has("Service.Process"), true);
	assert.equal(res.namedIdentifiers.has("Process"), false, "dotted Service.Process must not emit bare Process");
	assert.equal(res.namedIdentifiers.has("validateSources"), true);
});
