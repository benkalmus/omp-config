import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const WRAPUP_TAG = "[budget-wrapup]";
const CHECKPOINTS = [25, 50, 75, 90] as const;
const TIME_CHECKPOINTS = [40, 62, 76] as const;
export const LATE_COMMIT_FREEZE_PCT = 82;
export const MAX_PREMATURE_STOP_CONTINUATIONS = 6;
export const STOP_CONTINUE_MAX_PCT = 88;

export interface WrapupState {
	sessionId: string;
	budgetTokens: number;
	budgetTimeSec?: number;
	usedTokens: number;
	startedAtMs: number;
	fired: Set<number>;
	firedTime?: Set<number>;
	pendingNotice: string | null;
	baseHeadSha?: string | null;
	stopContinuations?: number;
}

function parsePositiveSec(raw: string | undefined): number {
	if (!raw) return 0;
	const value = Number(raw.trim());
	return Number.isFinite(value) && value > 0 ? value : 0;
}

export function parseWallBudgetSec(
	argv: readonly string[] = process.argv,
	env: Readonly<Record<string, string | undefined>> = process.env,
): number {
	const fromEnv = parsePositiveSec(env.OMP_WRAPUP_MAX_TIME_SEC);
	if (fromEnv > 0) return fromEnv;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--max-time") {
			const next = parsePositiveSec(argv[i + 1]);
			if (next > 0) return next;
		} else if (arg.startsWith("--max-time=")) {
			const inline = parsePositiveSec(arg.slice("--max-time=".length));
			if (inline > 0) return inline;
		}
	}
	return 0;
}

export function parseTokenBudget(raw: string): number | null {
	const text = raw.trim().toLowerCase().replace(/[,_\s]/g, "");
	const match = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(text);
	if (!match) return null;
	const value = Number(match[1]);
	if (!Number.isFinite(value) || value <= 0) return null;
	const unit = match[2];
	const mult = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
	return Math.round(value * mult);
}

export function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return String(tokens);
}

function numericField(record: Record<string, unknown>, primary: string, fallback: string): number {
	return Number(record[primary] ?? record[fallback] ?? 0) || 0;
}

export function extractBillableTokens(usage: unknown): number {
	if (!usage || typeof usage !== "object") return 0;
	const u = usage as Record<string, unknown>;
	return (
		numericField(u, "input", "inputTokens") +
		numericField(u, "output", "outputTokens") +
		numericField(u, "cacheWrite", "cacheCreationInputTokens")
	);
}

function extractAssistantUsage(event: unknown): unknown {
	if (!event || typeof event !== "object" || !("message" in event)) return undefined;
	const msg = event.message;
	if (!msg || typeof msg !== "object" || !("role" in msg) || msg.role !== "assistant") return undefined;
	return "usage" in msg ? msg.usage : undefined;
}

function checkpointGuidance(pct: number): string {
	if (pct === 25) return "Scope check: finish discovery soon and start implementing.";
	if (pct === 50) return "Halfway: unify duplicates now and avoid expanding scope.";
	if (pct === 75) return "Wrap-up: stop refactoring, run final verification, and prepare your commit.";
	return "Finalize now: finish verification, commit/amend cleanly, and deliver.";
}

function timeCheckpointGuidance(pct: number): string {
	if (pct === 40) return "Finish your current slice and run a fast scoped compile/test check soon.";
	if (pct === 62) return "Stop expanding scope: compile, run fast scoped tests on touched packages only (skip full-repo wrapper scripts or version-mismatched linters), and commit your working change now ([quality-gate] evaluates diff vs HEAD and allows reduced legacy functions).";
	return "Urgent: run fast scoped package tests only and run git commit / commit.draft() immediately ([quality-gate] evaluates diff vs HEAD — NEVER exit with uncommitted passing changes).";
}

function checkTokenMilestone(state: WrapupState, nowMs: number): string | null {
	if (state.budgetTokens <= 0) return null;
	const pct = (state.usedTokens / state.budgetTokens) * 100;
	let highestNew: number | null = null;
	for (const mark of CHECKPOINTS) {
		if (pct >= mark && !state.fired.has(mark)) {
			state.fired.add(mark);
			highestNew = mark;
		}
	}
	if (highestNew === null) return null;
	const elapsedSec = Math.max(0, Math.round((nowMs - state.startedAtMs) / 1000));
	return `${WRAPUP_TAG} ${highestNew}% token checkpoint (${formatTokens(state.usedTokens)}/${formatTokens(state.budgetTokens)}, ${elapsedSec}s elapsed). ${checkpointGuidance(highestNew)}`;
}

function checkTimeMilestone(state: WrapupState, nowMs: number): string | null {
	const budgetTimeSec = state.budgetTimeSec ?? 0;
	if (budgetTimeSec <= 0) return null;
	const firedTime = state.firedTime ?? (state.firedTime = new Set<number>());
	const elapsedSec = Math.max(0, (nowMs - state.startedAtMs) / 1000);
	const timePct = (elapsedSec / budgetTimeSec) * 100;
	let highestNew: number | null = null;
	for (const mark of TIME_CHECKPOINTS) {
		if (timePct >= mark && !firedTime.has(mark)) {
			firedTime.add(mark);
			highestNew = mark;
		}
	}
	if (highestNew === null) return null;
	return `${WRAPUP_TAG} ${highestNew}% time checkpoint (${Math.round(elapsedSec)}s/${budgetTimeSec}s elapsed). ${timeCheckpointGuidance(highestNew)}`;
}

export function checkMilestones(state: WrapupState, nowMs: number): string | null {
	const notices: string[] = [];
	const tokenNotice = checkTokenMilestone(state, nowMs);
	if (tokenNotice) notices.push(tokenNotice);
	const timeNotice = checkTimeMilestone(state, nowMs);
	if (timeNotice) notices.push(timeNotice);
	return notices.length > 0 ? notices.join("\n") : null;
}

async function readGitStdout(pi: ExtensionAPI, args: string[], cwd: string | undefined): Promise<string | null> {
	if (!cwd || typeof pi.exec !== "function") return null;
	try {
		const res = await pi.exec("git", args, { cwd });
		return res.code === 0 ? res.stdout : null;
	} catch {
		return null;
	}
}

async function readGitRepoState(
	pi: ExtensionAPI,
	cwd: string | undefined,
): Promise<{ curSha: string; dirty: string } | null> {
	const curOut = await readGitStdout(pi, ["rev-parse", "--verify", "HEAD"], cwd);
	const curSha = curOut ? curOut.trim() : "";
	if (!curSha) return null;
	const status = await readGitStdout(pi, ["status", "--porcelain"], cwd);
	if (status === null) return null;
	return { curSha, dirty: status.trim() };
}

async function checkLateCommitFreeze(
	pi: ExtensionAPI,
	state: WrapupState,
	toolName: string,
	cwd: string | undefined,
	nowMs: number,
): Promise<{ block: true; reason: string } | undefined> {
	if (toolName === "todo") return undefined;
	const budgetTimeSec = state.budgetTimeSec ?? 0;
	if (budgetTimeSec <= 0 || !state.baseHeadSha) return undefined;

	const elapsedSec = Math.max(0, (nowMs - state.startedAtMs) / 1000);
	const timePct = (elapsedSec / budgetTimeSec) * 100;
	if (timePct < LATE_COMMIT_FREEZE_PCT) return undefined;
	const repo = await readGitRepoState(pi, cwd);
	if (!repo || repo.curSha === state.baseHeadSha || repo.dirty !== "") return undefined;

	return {
		block: true,
		reason: `${WRAPUP_TAG} ${Math.round(timePct)}% of wall-time budget elapsed (${Math.round(elapsedSec)}s/${budgetTimeSec}s) and HEAD already has a clean commit. Stop all further tool calls and finish your turn immediately so the session exits cleanly before the hard deadline.`,
	};
}

function buildPrematureStopNotice(
	state: WrapupState,
	curSha: string,
	dirty: string,
	elapsedSec: number,
	budgetTimeSec: number,
): { continue: true; additionalContext: string } | undefined {
	const timePct = (elapsedSec / budgetTimeSec) * 100;
	const nextCount = (state.stopContinuations ?? 0) + 1;
	const remSec = Math.max(0, Math.round(budgetTimeSec - elapsedSec));
	const prefix = `${WRAPUP_TAG} Premature stop prevented (${nextCount}/${MAX_PREMATURE_STOP_CONTINUATIONS}, ${remSec}s of ${budgetTimeSec}s remaining):`;
	if (curSha === state.baseHeadSha) {
		state.stopContinuations = nextCount;
		return {
			continue: true,
			additionalContext: `${prefix} 0 commits exist on HEAD yet (headless autonomous session — no human user is present to reply, choose options, or approve, and scoped package tests take <5s). Do NOT stop with narration, do NOT ask the user to choose, and NEVER re-run git commit unchanged after a [quality-gate] block: if you have not tried committing yet, run fast scoped tests and git commit / commit.draft() now ([quality-gate] evaluates diff vs HEAD and allows reduced legacy functions); if [quality-gate] blocked your commit, invoke edit/write immediately to fix every blocker (inlining N small cyc=1..3 single-caller helpers cuts -N from total_cyclomatic; pass/embed the existing receiver instead of >10-field structs; add focused boundary test rows), re-test the touched package only, and commit.`,
		};
	}
	if (dirty !== "" && timePct < LATE_COMMIT_FREEZE_PCT) {
		state.stopContinuations = nextCount;
		return {
			continue: true,
			additionalContext: `${prefix} uncommitted changes remain in git status after your commit. Re-verify and amend (git commit --amend --no-edit) or restore unintended edits so git status is clean before finishing.`,
		};
	}
	return undefined;
}

async function checkPrematureStop(
	pi: ExtensionAPI,
	state: WrapupState,
	ctx: ExtensionContext,
	nowMs: number,
): Promise<{ continue: true; additionalContext: string } | undefined> {
	const budgetTimeSec = state.budgetTimeSec ?? 0;
	if (ctx.hasUI || ctx.agent?.kind === "sub" || budgetTimeSec <= 0 || !state.baseHeadSha) return undefined;

	const used = state.stopContinuations ?? 0;
	const elapsedSec = Math.max(0, (nowMs - state.startedAtMs) / 1000);
	if (used >= MAX_PREMATURE_STOP_CONTINUATIONS || (elapsedSec / budgetTimeSec) * 100 >= STOP_CONTINUE_MAX_PCT) {
		return undefined;
	}

	const repo = await readGitRepoState(pi, ctx.cwd);
	if (!repo) return undefined;
	return buildPrematureStopNotice(state, repo.curSha, repo.dirty, elapsedSec, budgetTimeSec);
}

function formatWrapupStatus(state: WrapupState, nowMs: number): string {
	const elapsedSec = Math.max(0, Math.round((nowMs - state.startedAtMs) / 1000));
	const parts: string[] = [];
	if (state.budgetTokens > 0) {
		const pct = ((state.usedTokens / state.budgetTokens) * 100).toFixed(1);
		const fired = [...state.fired].sort((a, b) => a - b).join(",") || "none";
		parts.push(`${formatTokens(state.usedTokens)}/${formatTokens(state.budgetTokens)} (${pct}%, ${elapsedSec}s, fired=[${fired}])`);
	}
	const budgetTimeSec = state.budgetTimeSec ?? 0;
	if (budgetTimeSec > 0) {
		const timePct = ((elapsedSec / budgetTimeSec) * 100).toFixed(1);
		const firedTime = [...(state.firedTime ?? [])].sort((a, b) => a - b).join(",") || "none";
		parts.push(`time ${elapsedSec}s/${budgetTimeSec}s (${timePct}%, fired=[${firedTime}])`);
	}
	return `${WRAPUP_TAG} ${parts.join("; ")}`;
}

export default function budgetWrapup(pi: ExtensionAPI): void {
	const state: WrapupState = {
		sessionId: "",
		budgetTokens: 0,
		budgetTimeSec: parseWallBudgetSec(),
		usedTokens: 0,
		startedAtMs: Date.now(),
		fired: new Set<number>(),
		firedTime: new Set<number>(),
		pendingNotice: null,
		baseHeadSha: null,
		stopContinuations: 0,
	};

	const reset = (sessionId = "") => {
		state.sessionId = sessionId;
		state.usedTokens = 0;
		state.startedAtMs = Date.now();
		state.fired.clear();
		state.firedTime?.clear();
		state.pendingNotice = null;
		state.baseHeadSha = null;
		state.stopContinuations = 0;
	};

	pi.registerCommand("wrapup", {
		description: "Token-budget checkpoints (25/50/75/90%): /wrapup <tokens|off|status>",
		handler: async (args, ctx) => {
			const arg = String(args ?? "").trim().toLowerCase() || "status";
			if (arg === "off") {
				state.budgetTokens = 0;
				state.budgetTimeSec = 0;
				state.fired.clear();
				state.firedTime?.clear();
				state.pendingNotice = null;
				ctx.ui.notify(`${WRAPUP_TAG} Disabled (free-cooking / /goal mode uninterrupted).`, "info");
				return;
			}
			if (arg === "status") {
				if (state.budgetTokens <= 0 && (state.budgetTimeSec ?? 0) <= 0) {
					ctx.ui.notify(`${WRAPUP_TAG} off (used=${formatTokens(state.usedTokens)})`, "info");
					return;
				}
				ctx.ui.notify(formatWrapupStatus(state, Date.now()), "info");
				return;
			}
			const parsed = parseTokenBudget(arg);
			if (!parsed) {
				ctx.ui.notify(`${WRAPUP_TAG} Invalid budget "${arg}". Examples: /wrapup 200k, /wrapup 500k, /wrapup off`, "warning");
				return;
			}
			state.budgetTokens = parsed;
			state.usedTokens = 0;
			state.startedAtMs = Date.now();
			state.fired.clear();
			state.pendingNotice = null;
			ctx.ui.notify(`${WRAPUP_TAG} Budget set to ${formatTokens(parsed)} tokens (checkpoints at 25/50/75/90%).`, "info");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		reset(ctx.sessionManager.getSessionId());
		if ((state.budgetTimeSec ?? 0) <= 0) return;
		const sha = await readGitStdout(pi, ["rev-parse", "--verify", "HEAD"], ctx.cwd);
		state.baseHeadSha = sha?.trim() || null;
	});
	pi.on("session_clear", () => reset(state.sessionId));

	pi.on("tool_call", async (event, ctx) => {
		if (ctx.agent?.kind === "sub") return undefined;
		return checkLateCommitFreeze(pi, state, event.toolName, ctx.cwd, Date.now());
	});

	pi.on("message_end", (event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		const sessionId = ctx.sessionManager.getSessionId();
		if (state.sessionId !== sessionId) reset(sessionId);

		const usage = extractAssistantUsage(event);
		if (usage === undefined) return;
		state.usedTokens += extractBillableTokens(usage);

		const notice = checkMilestones(state, Date.now());
		if (!notice) return;
		state.pendingNotice = state.pendingNotice ? `${state.pendingNotice}\n${notice}` : notice;
		if (ctx.hasUI) ctx.ui.notify(notice, "warning");
	});

	pi.on("tool_result", (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		const live = checkMilestones(state, Date.now());
		const combined = [state.pendingNotice, live].filter(Boolean).join("\n");
		state.pendingNotice = null;
		if (!combined) return;
		return { additionalContext: combined };
	});

	pi.on("session_stop", async (_event, ctx) => {
		return checkPrematureStop(pi, state, ctx, Date.now());
	});
}
