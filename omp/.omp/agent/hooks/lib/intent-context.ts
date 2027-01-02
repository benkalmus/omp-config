import { createHash } from "node:crypto";

type IntentTrust = "trusted" | "derived";

type IntentSource =
	| "user-turn"
	| "ask-answer"
	| "file-mention"
	| "plan-approved"
	| "goal-mode"
	| "loop-mode"
	| "autoresearch-mode"
	| "session-init"
	| "scheduled-prompt"
	| "compaction-summary";

interface IntentSegment {
	source: IntentSource;
	trust: IntentTrust;
	text: string;
}

export interface AuthoritativeIntent {
	segments: IntentSegment[];
	trustedText: string;
	derivedText: string;
	namedIdentifiers: Set<string>;
}

interface SessionModeSnapshot {
	plan?: { status?: string; planFilePath?: string };
	goal?: { status?: string; objective?: string };
	loop?: { status?: string; prompt?: string; condition?: string };
	vibe?: { status?: string };
}

export interface IntentExtractionContext {
	agent?: { kind?: string };
	sessionManager?: { getBranch?: () => readonly unknown[] };
	sessionModes?: { getState?: () => SessionModeSnapshot };
	planTracker?: ApprovedPlanTracker;
	readPlanFile?: (path: string) => string | null;
	maxTrustedChars?: number;
}

const DEFAULT_MAX_TRUSTED_CHARS = 1400;
const IDENTIFIER_TOKEN_RE = /\b(?:[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)?)\b/g;
const CODE_FILE_TOKEN_RE = /\b[A-Za-z0-9_./-]+\.(?:go|py|ts|tsx|js|mjs|sh)\b/g;
const SUMMARIZED_ENTRY_TYPES = new Set(["compaction", "branch_summary"]);
const USER_MESSAGE_SOURCES: Record<string, IntentSource> = {
	user: "user-turn",
	fileMention: "file-mention",
};

/** Tracks SHA-256-bound content snapshots of user-approved plans so post-approval agent edits cannot self-authorize fallbacks. */
export class ApprovedPlanTracker {
	private readonly snapshots = new Map<string, { sha256: string; content: string }>();

	bindApprovedContent(planPath: string, content: string): void {
		const trimmed = content.trim();
		if (!planPath || !trimmed) return;
		const sha256 = createHash("sha256").update(trimmed).digest("hex");
		this.snapshots.set(planPath, { sha256, content: trimmed });
	}

	resolveVerifiedContent(planPath: string, currentContent: string | null): string | null {
		const bound = this.snapshots.get(planPath);
		if (!bound) return null;
		if (currentContent === null) return bound.content;
		const curHash = createHash("sha256").update(currentContent.trim()).digest("hex");
		return curHash === bound.sha256 ? currentContent.trim() : bound.content;
	}

	clear(): void {
		this.snapshots.clear();
	}
}

function asRecord(val: unknown): Record<string, unknown> | null {
	return val && typeof val === "object" ? (val as Record<string, unknown>) : null;
}

function trimmedString(val: unknown): string {
	return typeof val === "string" ? val.trim() : "";
}

function extractBlocksText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		const rec = asRecord(item);
		const text = rec?.type === "text" ? trimmedString(rec.text) : "";
		if (text) parts.push(text);
	}
	return parts.join("\n").trim();
}

function recordAssistantToolClaim(
	tc: Record<string, unknown>,
	agentGoals: Set<string>,
	agentAutoresearchGoals: Set<string>,
): void {
	if (tc.type !== "toolCall") return;
	const args = asRecord(tc.arguments);
	const goalObj = tc.name === "goal" ? trimmedString(args?.objective) : "";
	if (goalObj) agentGoals.add(goalObj);
	const arGoal = tc.name === "init_experiment" ? trimmedString(args?.goal) : "";
	if (arGoal) agentAutoresearchGoals.add(arGoal);
}

function collectAgentAuthoredClaims(entries: readonly unknown[]): {
	agentGoals: Set<string>;
	agentAutoresearchGoals: Set<string>;
} {
	const agentGoals = new Set<string>();
	const agentAutoresearchGoals = new Set<string>();
	for (const raw of entries) {
		const msg = asRecord(asRecord(raw)?.message);
		const content = msg?.role === "assistant" && Array.isArray(msg.content) ? msg.content : [];
		for (const item of content) {
			const rec = asRecord(item);
			if (rec) recordAssistantToolClaim(rec, agentGoals, agentAutoresearchGoals);
		}
	}
	return { agentGoals, agentAutoresearchGoals };
}

function extractMessageSegment(entry: Record<string, unknown>): IntentSegment | null {
	const msg = asRecord(entry.message);
	if (!msg) return null;
	const role = trimmedString(msg.role);
	if (role === "toolResult") {
		const text = msg.toolName === "ask" ? extractBlocksText(msg.content) : "";
		return text ? { source: "ask-answer", trust: "trusted", text } : null;
	}
	const mappedSource = USER_MESSAGE_SOURCES[role];
	if (!mappedSource || msg.attribution === "agent") return null;
	const text = extractBlocksText(msg.content);
	return text ? { source: mappedSource, trust: "trusted", text } : null;
}

function extractCustomRecordSegments(
	entry: Record<string, unknown>,
	agentAutoresearchGoals: Set<string>,
): IntentSegment[] {
	const data = asRecord(entry.data);
	if (!data) return [];
	if (entry.customType === "autoresearch-control" && data.mode === "on") {
		const goal = trimmedString(data.goal);
		if (!goal) return [];
		const trust: IntentTrust = agentAutoresearchGoals.has(goal) ? "derived" : "trusted";
		return [{ source: "autoresearch-mode", trust, text: goal }];
	}
	if (entry.customType === "scheduled_prompts" && Array.isArray(data.prompts)) {
		return data.prompts
			.map(p => trimmedString(asRecord(p)?.text))
			.filter(Boolean)
			.map(text => ({ source: "scheduled-prompt" as const, trust: "trusted" as const, text }));
	}
	return [];
}

function extractEntrySegments(
	entry: Record<string, unknown>,
	agentAutoresearchGoals: Set<string>,
	sessionInitTrust: IntentTrust,
): IntentSegment[] {
	const out: IntentSegment[] = [];
	const msgSeg = extractMessageSegment(entry);
	if (msgSeg) out.push(msgSeg);
	const type = trimmedString(entry.type);
	if (type === "session_init") {
		const task = trimmedString(entry.task);
		if (task) out.push({ source: "session-init", trust: sessionInitTrust, text: task });
		return out;
	}
	if (SUMMARIZED_ENTRY_TYPES.has(type)) {
		const summary = trimmedString(entry.summary);
		if (summary) out.push({ source: "compaction-summary", trust: "derived", text: summary });
		return out;
	}
	if (type === "custom") out.push(...extractCustomRecordSegments(entry, agentAutoresearchGoals));
	return out;
}

function extractGoalAndLoopSegments(
	state: SessionModeSnapshot | undefined,
	agentGoals: Set<string>,
): IntentSegment[] {
	const out: IntentSegment[] = [];
	const goalObj = state?.goal?.status !== "inactive" ? trimmedString(state?.goal?.objective) : "";
	if (goalObj) {
		out.push({ source: "goal-mode", trust: agentGoals.has(goalObj) ? "derived" : "trusted", text: goalObj });
	}
	if (!state?.loop?.status || state.loop.status === "inactive") return out;
	const prompt = trimmedString(state.loop.prompt);
	const cond = trimmedString(state.loop.condition);
	const parts = [prompt, cond ? `condition: ${cond}` : ""].filter(Boolean);
	if (parts.length > 0) out.push({ source: "loop-mode", trust: "trusted", text: parts.join("\n") });
	return out;
}

function resolveApprovedPlanPath(state: SessionModeSnapshot | undefined, entries: readonly unknown[]): string | null {
	if (state?.plan?.status === "active") return null;
	const statePath = trimmedString(state?.plan?.planFilePath);
	if (statePath) return statePath;
	let latest: string | null = null;
	for (const raw of entries) {
		const entry = asRecord(raw);
		if (entry?.type !== "mode_change" || entry.mode !== "plan") continue;
		const data = asRecord(entry.data);
		if (data?.status === "active") latest = null;
		else latest = trimmedString(data?.planFilePath) || latest;
	}
	return latest;
}

function extractModeSegments(
	ctx: IntentExtractionContext,
	entries: readonly unknown[],
	agentGoals: Set<string>,
): IntentSegment[] {
	const state = ctx.sessionModes?.getState?.();
	const out = extractGoalAndLoopSegments(state, agentGoals);
	const planPath = resolveApprovedPlanPath(state, entries);
	if (!planPath || !ctx.planTracker) return out;
	const liveContent = ctx.readPlanFile ? ctx.readPlanFile(planPath) : null;
	const verified = ctx.planTracker.resolveVerifiedContent(planPath, liveContent);
	if (verified) out.push({ source: "plan-approved", trust: "trusted", text: verified });
	return out;
}

function joinTailPreserving(texts: string[], maxChars: number): string {
	const kept: string[] = [];
	let used = 0;
	for (let i = texts.length - 1; i >= 0; i--) {
		const piece = texts[i].trim();
		if (!piece) continue;
		const sep = kept.length > 0 ? 2 : 0;
		if (used + sep + piece.length <= maxChars) {
			kept.push(piece);
			used += sep + piece.length;
			continue;
		}
		const rem = maxChars - used - sep;
		if (rem >= 80) kept.push(piece.slice(-rem));
		break;
	}
	return kept.reverse().join("\n\n");
}

function extractNamedIdentifiers(trustedText: string): Set<string> {
	const out = new Set<string>();
	for (const m of trustedText.matchAll(CODE_FILE_TOKEN_RE)) {
		const raw = m[0];
		out.add(raw);
		const slash = raw.lastIndexOf("/");
		if (slash >= 0) out.add(raw.slice(slash + 1));
	}
	for (const m of trustedText.matchAll(IDENTIFIER_TOKEN_RE)) {
		const tok = m[0];
		if (tok.length < 4 || (!/[A-Z_]/.test(tok) && !tok.includes("."))) continue;
		out.add(tok);
		const dot = tok.lastIndexOf(".");
		if (dot >= 0) out.add(tok.slice(dot + 1));
	}
	return out;
}

function dedupeSegments(items: IntentSegment[]): IntentSegment[] {
	const seen = new Set<string>();
	const out: IntentSegment[] = [];
	for (const seg of items) {
		const key = `${seg.source}|${seg.trust}|${seg.text}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(seg);
	}
	return out;
}

/** Extracts provenance-verified user and mode intent while excluding agent-authored commit messages and unapproved drafts. */
export function extractAuthoritativeIntent(ctx: IntentExtractionContext): AuthoritativeIntent {
	const entries = ctx.sessionManager?.getBranch?.() ?? [];
	const sessionInitTrust: IntentTrust = ctx.agent?.kind === "sub" ? "derived" : "trusted";
	const { agentGoals, agentAutoresearchGoals } = collectAgentAuthoredClaims(entries);
	const rawSegments: IntentSegment[] = [];
	for (const raw of entries) {
		const entry = asRecord(raw);
		if (entry) rawSegments.push(...extractEntrySegments(entry, agentAutoresearchGoals, sessionInitTrust));
	}
	rawSegments.push(...extractModeSegments(ctx, entries, agentGoals));
	const segments = dedupeSegments(rawSegments);
	const maxChars = ctx.maxTrustedChars ?? DEFAULT_MAX_TRUSTED_CHARS;
	const trustedParts = segments.filter(s => s.trust === "trusted").map(s => `[${s.source}] ${s.text}`);
	const trustedText = joinTailPreserving(trustedParts, maxChars);
	const derivedText = joinTailPreserving(
		segments.filter(s => s.trust === "derived").map(s => `[${s.source}] ${s.text}`),
		600,
	);
	return {
		segments,
		trustedText,
		derivedText,
		namedIdentifiers: extractNamedIdentifiers(trustedParts.join("\n")),
	};
}
