import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	OnnxWorkerDecisionClient,
	SystemOneHttpDecisionClient,
	hasAdjudicatorPythonRuntime,
	resolveBundledModelDir,
	resolveDefaultModelDir,
	resolveWorkerScriptPath,
	type AdjudicatorClientResult,
	type AdjudicatorProbabilities,
	type DecisionClient,
	type FallbackProbabilities,
} from "./adjudicator-client.ts";
import { partitionBaselineRuleFindings, type CodeSpan, type QualityReport, type RuleFinding } from "./quality.ts";
import { collectDiffAddedSymbols } from "./topology-resolver.ts";

export type { AdjudicatorClientResult, AdjudicatorProbabilities, DecisionClient, FallbackProbabilities };
export { OnnxWorkerDecisionClient, SystemOneHttpDecisionClient, resolveBundledModelDir };

export type AdjudicatorMode = "off" | "shadow" | "suppress";
type FallbackAdjudicatorMode = "off" | "shadow" | "enforce";
export type AdjudicatorProvider = "onnx" | "typesafe" | "http";
export type AdjudicatorAction = "keep" | "downgrade" | "suppress" | "promote";

export interface AdjudicatorThresholds {
	sameLogicFpMax: number;
	sameLogicTpMin: number;
	modeFlagFpMin: number;
	layerBoundaryFpMin: number;
}

export interface AdjudicatorConfig {
	mode: AdjudicatorMode;
	fallbackMode?: FallbackAdjudicatorMode;
	provider: AdjudicatorProvider;
	model: string;
	modelDir?: string;
	baseUrl?: string;
	cachePath?: string;
	shadowLogPath?: string;
	timeoutMs: number;
	promoteAdvisories: boolean;
	rules: string[];
	thresholds: AdjudicatorThresholds;
}

export interface AdjudicateOptions {
	config: AdjudicatorConfig;
	snapshotDir: string;
	fallbackDir?: string;
	client?: DecisionClient;
	cache?: AdjudicatorCache;
	deadlineMs?: number;
	addedSymbols?: ReadonlySet<string>;
}

export interface VerdictCombination {
	action: AdjudicatorAction;
	tag: string;
}

const PROMPT_SCHEMA_VERSION = "v1";
const MAX_SNIPPET_LINES = 80;

const DEFAULT_ELIGIBLE_RULES = [
	"dup-code:similar-function",
	"dup-code:shared-skeleton",
	"dup-code:shared-block",
	"dup-code:similar-struct",
	"dup-code:parallel-method",
	"dup-code:duplicate-struct",
	"dup-code:duplicate-mock",
	"dup-code:duplicate-error",
	"dup-code:repeated-guard",
];

// Deterministic exact-clone subrules are never sent to a model per DECISION-MODEL-ADJUDICATOR-PROPOSAL.md §2.
const NEVER_ADJUDICATED_SUBRULES = new Set([
	"exact-body",
	"duplicate-interface",
	"duplicate-enum",
]);

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PEM]"],
	[/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
	[/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GH_TOKEN]"],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GH_PAT]"],
	[/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]"],
	[/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_API_KEY]"],
	[/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]"],
	[/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED_TOKEN]"],
	[/((?:api[_-]?key|secret|password|passwd|token|client[_-]?secret)\s*[:=]\s*["'`])[^"'`\n]{6,}(["'`])/gi, "$1[REDACTED]$2"],
];

const ADJUDICATOR_MODES: Record<AdjudicatorMode, true> = { off: true, shadow: true, suppress: true };
const FALLBACK_ADJUDICATOR_MODES: Record<FallbackAdjudicatorMode, true> = { off: true, shadow: true, enforce: true };

export function defaultAdjudicatorConfig(): AdjudicatorConfig {
	const rawMode = process.env.OMP_ADJUDICATOR_MODE?.trim().toLowerCase() ?? "";
	const mode: AdjudicatorMode = rawMode in ADJUDICATOR_MODES ? (rawMode as AdjudicatorMode) : "suppress";
	const rawFallback = process.env.OMP_FALLBACK_ADJUDICATOR_MODE?.trim().toLowerCase() ?? "";
	const fallbackMode: FallbackAdjudicatorMode =
		rawFallback in FALLBACK_ADJUDICATOR_MODES ? (rawFallback as FallbackAdjudicatorMode) : "shadow";
	return {
		mode,
		fallbackMode,
		provider: "onnx",
		model: "codeberta-adjudicator-int8-v2",
		shadowLogPath: process.env.OMP_ADJUDICATOR_SHADOW_LOG?.trim() || undefined,
		timeoutMs: 2_000,
		promoteAdvisories: false,
		rules: [...DEFAULT_ELIGIBLE_RULES],
		thresholds: {
			sameLogicFpMax: 0.25,
			sameLogicTpMin: 0.80,
			modeFlagFpMin: 0.75,
			layerBoundaryFpMin: 0.75,
		},
	};
}

function parseUnitFloat(val: unknown, field: string): number | undefined {
	if (val === undefined) return undefined;
	if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1) {
		throw new Error(`${field} must be a number between 0 and 1`);
	}
	return val;
}

function parseThresholds(raw: unknown, base: AdjudicatorThresholds): AdjudicatorThresholds {
	if (raw === undefined) return base;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("adjudicator.thresholds must be an object");
	}
	const obj = raw as Record<string, unknown>;
	return {
		sameLogicFpMax: parseUnitFloat(obj.sameLogicFpMax, "thresholds.sameLogicFpMax") ?? base.sameLogicFpMax,
		sameLogicTpMin: parseUnitFloat(obj.sameLogicTpMin, "thresholds.sameLogicTpMin") ?? base.sameLogicTpMin,
		modeFlagFpMin: parseUnitFloat(obj.modeFlagFpMin, "thresholds.modeFlagFpMin") ?? base.modeFlagFpMin,
		layerBoundaryFpMin: parseUnitFloat(obj.layerBoundaryFpMin, "thresholds.layerBoundaryFpMin") ?? base.layerBoundaryFpMin,
	};
}

function parseOptionalString(val: unknown, field: string): string | undefined {
	if (val === undefined) return undefined;
	if (typeof val !== "string" || !val.trim()) throw new Error(`${field} must be a non-empty string`);
	return val.trim();
}

export function parseEnumField<T extends string>(value: unknown, allowed: readonly T[], label: string): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
	throw new Error(`unsupported ${label} ${JSON.stringify(value)}`);
}

export function parseBoundedInt(value: unknown, bounds: readonly [number, number], field: string): number | undefined {
	if (value === undefined) return undefined;
	const [min, max] = bounds;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${field} must be an integer between ${min} and ${max}`);
	}
	return value;
}

function parseRulesList(val: unknown, fallback: string[]): string[] {
	if (val === undefined) return fallback;
	if (!Array.isArray(val) || val.some(item => typeof item !== "string" || !item.trim())) {
		throw new Error("adjudicator.rules must be an array of non-empty strings");
	}
	return [...new Set(val.map(item => (item as string).trim()))];
}

function applyOptionalPaths(cfg: AdjudicatorConfig, obj: Record<string, unknown>): void {
	cfg.model = parseOptionalString(obj.model, "adjudicator.model") ?? cfg.model;
	cfg.modelDir = parseOptionalString(obj.modelDir, "adjudicator.modelDir") ?? cfg.modelDir;
	cfg.baseUrl = parseOptionalString(obj.baseUrl, "adjudicator.baseUrl") ?? cfg.baseUrl;
	cfg.cachePath = parseOptionalString(obj.cachePath, "adjudicator.cachePath") ?? cfg.cachePath;
	cfg.shadowLogPath = parseOptionalString(obj.shadowLogPath, "adjudicator.shadowLogPath") ?? cfg.shadowLogPath;
}

export function parseAdjudicatorConfig(raw: unknown): AdjudicatorConfig {
	const cfg = defaultAdjudicatorConfig();
	if (raw === undefined) return cfg;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("adjudicator must be an object");
	}
	const obj = raw as Record<string, unknown>;
	cfg.mode = parseEnumField(obj.mode, ["off", "shadow", "suppress"] as const, "adjudicator.mode") ?? cfg.mode;
	cfg.fallbackMode =
		parseEnumField(obj.fallbackMode, ["off", "shadow", "enforce"] as const, "adjudicator.fallbackMode") ??
		cfg.fallbackMode ??
		"shadow";
	cfg.provider = parseEnumField(obj.provider, ["onnx", "typesafe", "http"] as const, "adjudicator.provider") ?? "onnx";
	applyOptionalPaths(cfg, obj);
	cfg.timeoutMs = parseBoundedInt(obj.timeoutMs, [50, 30_000], "adjudicator.timeoutMs") ?? cfg.timeoutMs;
	cfg.promoteAdvisories = obj.promoteAdvisories === true;
	cfg.rules = parseRulesList(obj.rules, cfg.rules);
	cfg.thresholds = parseThresholds(obj.thresholds, cfg.thresholds);
	return cfg;
}

export function redactCodeSecrets(snippet: string): string {
	let out = snippet;
	for (const [pattern, replacement] of SECRET_PATTERNS) {
		out = out.replace(pattern, replacement);
	}
	return out;
}

export function canonicalDupRule(rf: RuleFinding): string | null {
	if (rf.rule !== "dup-code") return null;
	const parts = (rf.source ?? "").split(":");
	const sub = parts[parts.length - 1]?.trim() ?? "";
	if (!sub || NEVER_ADJUDICATED_SUBRULES.has(sub)) return null;
	return `dup-code:${sub}`;
}

export function isEligibleForAdjudication(rf: RuleFinding, cfg: AdjudicatorConfig): boolean {
	if (!rf.spanA || !rf.spanB) return false;
	const ruleId = canonicalDupRule(rf);
	return ruleId !== null && cfg.rules.includes(ruleId);
}

function resolveSpanFilePath(file: string, snapshotDir: string, fallbackDir?: string): string | null {
	const primary = resolve(snapshotDir, file);
	if (existsSync(primary)) return primary;
	if (!fallbackDir) return null;
	const secondary = resolve(fallbackDir, file);
	return existsSync(secondary) ? secondary : null;
}

function readSpanText(span: CodeSpan, snapshotDir: string, fallbackDir?: string, padding = 0): string | null {
	const target = resolveSpanFilePath(span.file, snapshotDir, fallbackDir);
	if (!target) return null;
	try {
		const lines = readFileSync(target, "utf8").split("\n");
		const start = Math.max(0, span.startLine - 1 - padding);
		const end = Math.min(lines.length, Math.max(start + 1, span.endLine + padding), start + MAX_SNIPPET_LINES);
		return lines.slice(start, end).join("\n");
	} catch {
		return null;
	}
}

export class AdjudicatorCache {
	private readonly memory = new Map<string, AdjudicatorClientResult>();
	private readonly filePath?: string;
	private loaded = false;

	constructor(filePath?: string) {
		this.filePath = filePath;
	}

	private ensureLoaded(): void {
		if (this.loaded || !this.filePath || !existsSync(this.filePath)) {
			this.loaded = true;
			return;
		}
		this.loaded = true;
		try {
			const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Record<string, AdjudicatorClientResult>;
			for (const [k, v] of Object.entries(parsed)) {
				if (v && typeof v === "object" && v.probabilities) this.memory.set(k, v);
			}
		} catch {
			// Ignore corrupted cache file.
		}
	}

	get(key: string): AdjudicatorClientResult | undefined {
		this.ensureLoaded();
		return this.memory.get(key);
	}

	set(key: string, record: AdjudicatorClientResult): void {
		this.ensureLoaded();
		this.memory.set(key, record);
		if (!this.filePath) return;
		try {
			mkdirSync(dirname(this.filePath), { recursive: true });
			writeFileSync(this.filePath, JSON.stringify(Object.fromEntries(this.memory)), "utf8");
		} catch {
			// Best-effort cache persistence.
		}
	}
}

const sharedDefaultCache = new AdjudicatorCache();
let sharedDefaultOnnxClient: OnnxWorkerDecisionClient | null = null;

function defaultClientFor(cfg: AdjudicatorConfig): DecisionClient {
	if (cfg.provider === "typesafe" || cfg.provider === "http") {
		return new SystemOneHttpDecisionClient({ baseUrl: cfg.baseUrl, model: cfg.model });
	}
	if (!sharedDefaultOnnxClient) {
		sharedDefaultOnnxClient = new OnnxWorkerDecisionClient({ modelDir: cfg.modelDir });
	}
	return sharedDefaultOnnxClient;
}

export function computeVerdictCacheKey(
	cfg: AdjudicatorConfig,
	ruleId: string,
	redactedA: string,
	redactedB: string,
): string {
	const payload = JSON.stringify([PROMPT_SCHEMA_VERSION, cfg.provider, cfg.model, ruleId, redactedA, redactedB]);
	return createHash("sha256").update(payload).digest("hex");
}

function tensionAction(originalSeverity: string | undefined): AdjudicatorAction {
	return originalSeverity === "error" ? "downgrade" : "suppress";
}

const STRUCTURAL_NON_BOILERPLATE_RULES = new Set([
	"dup-code:duplicate-struct",
	"dup-code:parallel-method",
	"dup-code:duplicate-mock",
	"dup-code:duplicate-error",
]);

function fpVerdictForTension(
	probs: AdjudicatorProbabilities,
	originalSeverity: string | undefined,
	t: AdjudicatorThresholds,
	ruleId?: string,
): VerdictCombination | null {
	const skipBoilerplateFp = Boolean(ruleId && STRUCTURAL_NON_BOILERPLATE_RULES.has(ruleId));
	if (!skipBoilerplateFp && probs.sameDomainLogic <= t.sameLogicFpMax) {
		return { action: "suppress", tag: `[adjudicator:fp boilerplate p=${probs.sameDomainLogic.toFixed(2)}]` };
	}
	if (probs.mergeNeedsModeFlag >= t.modeFlagFpMin) {
		return {
			action: tensionAction(originalSeverity),
			tag: `[adjudicator:fp mode-flag-tension p=${probs.mergeNeedsModeFlag.toFixed(2)}]`,
		};
	}
	if (probs.crossesLayerBoundary >= t.layerBoundaryFpMin) {
		return {
			action: tensionAction(originalSeverity),
			tag: `[adjudicator:fp layer-boundary p=${probs.crossesLayerBoundary.toFixed(2)}]`,
		};
	}
	return null;
}

const DIFF_STRUCTURAL_RULES = new Set([
	"dup-code:similar-struct",
	"dup-code:duplicate-struct",
	"dup-code:parallel-method",
	"dup-code:duplicate-mock",
	"dup-code:duplicate-error",
]);

function isSymbolInDiffSet(raw: string, addedSymbols: ReadonlySet<string>): boolean {
	if (addedSymbols.has(raw)) return true;
	const dot = raw.indexOf(".");
	if (dot <= 0) return false;
	const recv = raw.slice(0, dot).replace(/^\(\*?|\)$/g, "");
	return addedSymbols.has(recv) || addedSymbols.has(`${recv}.${raw.slice(dot + 1)}`);
}

function countDiffPairEndpoints(rf: RuleFinding, addedSymbols?: ReadonlySet<string>): number {
	if (!addedSymbols || addedSymbols.size === 0 || !rf.symbol?.startsWith("pair:")) return 0;
	const parts = rf.symbol.slice(5).split("|");
	if (parts.length !== 2 || !parts[0] || !parts[1]) return 0;
	return Number(isSymbolInDiffSet(parts[0], addedSymbols)) + Number(isSymbolInDiffSet(parts[1], addedSymbols));
}

function isSameDirFinding(rf: RuleFinding): boolean {
	if (!rf.spanA || !rf.spanB) return true;
	return dirname(rf.spanA.file.replaceAll("\\", "/")) === dirname(rf.spanB.file.replaceAll("\\", "/"));
}

function combineDiffStructuralVerdict(
	probs: AdjudicatorProbabilities,
	originalSeverity: string | undefined,
	cfg: AdjudicatorConfig,
): VerdictCombination {
	if (probs.mergeNeedsModeFlag >= cfg.thresholds.modeFlagFpMin) {
		const action: AdjudicatorAction = originalSeverity === "error" ? "downgrade" : "keep";
		return {
			action,
			tag: `[adjudicator:diff-split-hooks mode=${probs.mergeNeedsModeFlag.toFixed(2)}: share one struct/skeleton and pass caller differences as values or separate methods without a mode flag]`,
		};
	}
	const promote = originalSeverity !== "error" && cfg.promoteAdvisories && probs.sameDomainLogic >= cfg.thresholds.sameLogicTpMin;
	return {
		action: promote ? "promote" : "keep",
		tag: `[adjudicator:diff-minted-pair logic=${probs.sameDomainLogic.toFixed(2)}]`,
	};
}

function isPromotableDiffDuplicateFn(
	ruleId: string,
	probs: AdjudicatorProbabilities,
	t: AdjudicatorThresholds,
): boolean {
	if (ruleId !== "dup-code:similar-function") return false;
	return probs.sameDomainLogic >= Math.max(0.85, t.sameLogicTpMin) && probs.mergeNeedsModeFlag <= 0.20 && probs.crossesLayerBoundary <= 0.20;
}

function combineDiffMintedVerdict(
	ruleId: string,
	rf: RuleFinding,
	probs: AdjudicatorProbabilities,
	cfg: AdjudicatorConfig,
): VerdictCombination {
	if (DIFF_STRUCTURAL_RULES.has(ruleId)) return combineDiffStructuralVerdict(probs, rf.severity, cfg);
	if (probs.sameDomainLogic <= cfg.thresholds.sameLogicFpMax * 0.6) {
		return { action: "suppress", tag: `[adjudicator:fp boilerplate p=${probs.sameDomainLogic.toFixed(2)}]` };
	}
	if (probs.crossesLayerBoundary >= cfg.thresholds.layerBoundaryFpMin && !isSameDirFinding(rf)) {
		return { action: tensionAction(rf.severity), tag: `[adjudicator:fp layer-boundary p=${probs.crossesLayerBoundary.toFixed(2)}]` };
	}
	if (probs.mergeNeedsModeFlag >= cfg.thresholds.modeFlagFpMin) {
		const action: AdjudicatorAction = rf.severity === "error" ? "downgrade" : "keep";
		return {
			action,
			tag: `[adjudicator:extract-shared-steps mode=${probs.mergeNeedsModeFlag.toFixed(2)}: unify shared setup/fallback steps without adding a boolean/string mode flag]`,
		};
	}
	if (isPromotableDiffDuplicateFn(ruleId, probs, cfg.thresholds)) {
		return {
			action: rf.severity !== "error" && cfg.promoteAdvisories ? "promote" : "keep",
			tag: `[adjudicator:diff-duplicate-fn logic=${probs.sameDomainLogic.toFixed(2)} mode=${probs.mergeNeedsModeFlag.toFixed(2)} layer=${probs.crossesLayerBoundary.toFixed(2)}: collapse newly added duplicate functions into one shared helper]`,
		};
	}
	return combineAdjudicatorVerdict(probs, rf.severity, cfg, ruleId);
}

export function combineAdjudicatorVerdict(
	probs: AdjudicatorProbabilities,
	originalSeverity: string | undefined,
	cfg: AdjudicatorConfig,
	ruleId?: string,
): VerdictCombination {
	const fp = fpVerdictForTension(probs, originalSeverity, cfg.thresholds, ruleId);
	if (fp) return fp;

	const { sameDomainLogic: logic, mergeNeedsModeFlag: mode, crossesLayerBoundary: layer } = probs;
	if (logic >= cfg.thresholds.sameLogicTpMin && mode <= 0.25 && layer <= 0.25) {
		const action: AdjudicatorAction = originalSeverity !== "error" && cfg.promoteAdvisories ? "promote" : "keep";
		return {
			action,
			tag: `[adjudicator:tp logic=${logic.toFixed(2)} mode=${mode.toFixed(2)} layer=${layer.toFixed(2)}]`,
		};
	}
	return {
		action: "keep",
		tag: `[adjudicator:uncertain logic=${logic.toFixed(2)} mode=${mode.toFixed(2)} layer=${layer.toFixed(2)}]`,
	};
}

function appendShadowTelemetry(
	cfg: AdjudicatorConfig,
	entry: {
		key: string;
		rule: string;
		file: string;
		line: number;
		originalSeverity: string;
		probabilities?: AdjudicatorProbabilities;
		wouldAction: AdjudicatorAction;
		latencyMs: number;
		cached: boolean;
		error?: string;
	},
): void {
	const logPath = cfg.shadowLogPath ?? process.env.OMP_ADJUDICATOR_SHADOW_LOG?.trim();
	if (!logPath) return;
	try {
		mkdirSync(dirname(logPath), { recursive: true });
		appendFileSync(logPath, `${JSON.stringify({ ...entry, ts: Date.now() })}\n`, "utf8");
	} catch {
		// Never fail gate on shadow telemetry write errors.
	}
}

function applyVerdictToFinding(rf: RuleFinding, verdict: VerdictCombination): RuleFinding | null {
	if (verdict.action === "suppress") return null;
	const message = rf.message.includes("[adjudicator:") ? rf.message : `${rf.message} ${verdict.tag}`;
	if (verdict.action === "downgrade") return { ...rf, severity: "advisory", message };
	if (verdict.action === "promote") return { ...rf, severity: "error", message };
	return { ...rf, message };
}

type ResolvedVerdict =
	| { ok: true; probs: AdjudicatorProbabilities; latencyMs: number; key: string; cached: boolean }
	| { ok: false; error: string; latencyMs: number; key: string };

async function resolveVerdict(
	rf: RuleFinding,
	ruleId: string,
	opts: AdjudicateOptions,
	client: DecisionClient,
	cache: AdjudicatorCache,
): Promise<ResolvedVerdict | null> {
	const rawA = readSpanText(rf.spanA!, opts.snapshotDir, opts.fallbackDir);
	const rawB = readSpanText(rf.spanB!, opts.snapshotDir, opts.fallbackDir);
	if (rawA === null || rawB === null) return null;
	const redactedA = redactCodeSecrets(rawA);
	const redactedB = redactCodeSecrets(rawB);
	const key = computeVerdictCacheKey(opts.config, ruleId, redactedA, redactedB);
	// A blank span (out-of-range lines, changed file) must never reach the model: its verdict on empty input is a suppression.
	if (!redactedA.trim() || !redactedB.trim()) return { ok: false, error: "empty-snippet", latencyMs: 0, key };
	const hit = cache.get(key);
	if (hit) return { ok: true, probs: hit.probabilities, latencyMs: hit.latencyMs, key, cached: true };

	const remMs = opts.deadlineMs !== undefined ? opts.deadlineMs - Date.now() : opts.config.timeoutMs;
	if (remMs < 80) return { ok: false, error: "deadline-budget-exhausted", latencyMs: 0, key };
	const startedAt = Date.now();
	try {
		const res = await client.evaluate({
			rule: ruleId,
			snippetA: redactedA,
			snippetB: redactedB,
			timeoutMs: Math.min(opts.config.timeoutMs, remMs),
		});
		cache.set(key, { probabilities: res.probabilities, latencyMs: res.latencyMs });
		return { ok: true, probs: res.probabilities, latencyMs: res.latencyMs, key, cached: false };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, error: msg, latencyMs: Date.now() - startedAt, key };
	}
}

function resolvePairVerdict(
	ruleId: string,
	rf: RuleFinding,
	probs: AdjudicatorProbabilities,
	opts: AdjudicateOptions,
): VerdictCombination {
	const diffEndpoints = countDiffPairEndpoints(rf, opts.addedSymbols);
	if (diffEndpoints === 2) {
		return combineDiffMintedVerdict(ruleId, rf, probs, opts.config);
	}
	if (
		diffEndpoints >= 1 &&
		isSameDirFinding(rf) &&
		isPromotableDiffDuplicateFn(ruleId, probs, opts.config.thresholds)
	) {
		return {
			action: rf.severity !== "error" && opts.config.promoteAdvisories ? "promote" : "keep",
			tag: `[adjudicator:diff-duplicate-fn logic=${probs.sameDomainLogic.toFixed(2)} mode=${probs.mergeNeedsModeFlag.toFixed(2)} layer=${probs.crossesLayerBoundary.toFixed(2)}: reuse existing sibling helper instead of adding a duplicate function]`,
		};
	}
	return combineAdjudicatorVerdict(probs, rf.severity, opts.config, ruleId);
}

async function adjudicateSingleFinding(
	rf: RuleFinding,
	opts: AdjudicateOptions,
	client: DecisionClient,
	cache: AdjudicatorCache,
): Promise<RuleFinding | null> {
	const ruleId = canonicalDupRule(rf);
	if (!ruleId || !isEligibleForAdjudication(rf, opts.config)) return rf;
	const resolved = await resolveVerdict(rf, ruleId, opts, client, cache);
	if (!resolved) return rf;
	if (!resolved.ok) {
		appendShadowTelemetry(opts.config, {
			key: resolved.key,
			rule: ruleId,
			file: rf.file,
			line: rf.line,
			originalSeverity: rf.severity ?? "error",
			wouldAction: "keep",
			latencyMs: resolved.latencyMs,
			cached: false,
			error: resolved.error,
		});
		return rf;
	}
	const verdict = resolvePairVerdict(ruleId, rf, resolved.probs, opts);
	appendShadowTelemetry(opts.config, {
		key: resolved.key,
		rule: ruleId,
		file: rf.file,
		line: rf.line,
		originalSeverity: rf.severity ?? "error",
		probabilities: resolved.probs,
		wouldAction: verdict.action,
		latencyMs: resolved.latencyMs,
		cached: resolved.cached,
	});
	if (opts.config.mode === "shadow") return rf;
	return applyVerdictToFinding(rf, verdict);
}

export function adjudicatorUnavailableReason(cfg: AdjudicatorConfig): string | null {
	if (cfg.provider !== "onnx") return null;
	const modelFile = join(resolveDefaultModelDir(cfg.modelDir), "adjudicator_int8.onnx");
	if (!existsSync(modelFile)) return `adjudicator model missing at ${modelFile}`;
	if (!resolveWorkerScriptPath()) return "adjudicator_worker.py not found in the repo or cache";
	if (!hasAdjudicatorPythonRuntime()) {
		return "adjudicator Python venv not installed (run `make install-adjudicator`)";
	}
	return null;
}

export function resolveAdjudicatorConfigRoot(targetDir: string): string {
	const abs = resolve(targetDir);
	const res = spawnSync("git", ["-C", abs, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
	if (res.status === 0 && res.stdout.trim()) return resolve(res.stdout.trim());
	return abs;
}

export function writeAdjudicatorModeConfig(repoDir: string, mode: AdjudicatorMode): string {
	const cfgPath = join(resolveAdjudicatorConfigRoot(repoDir), ".omp-quality.json");
	let existing: Record<string, unknown> = {};
	if (existsSync(cfgPath)) {
		const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error(`${cfgPath} must contain a JSON object`);
		}
		existing = parsed as Record<string, unknown>;
	}
	const prevAdj =
		existing.adjudicator && typeof existing.adjudicator === "object" && !Array.isArray(existing.adjudicator)
			? (existing.adjudicator as Record<string, unknown>)
			: {};
	const next = { ...existing, adjudicator: { ...prevAdj, mode } };
	writeFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
	return cfgPath;
}

const reportedAdjudicatorUnavailable = new Set<string>();

function adjudicatorUnavailableFindings(addedFindings: RuleFinding[], cfg: AdjudicatorConfig): RuleFinding[] | null {
	const reason = adjudicatorUnavailableReason(cfg);
	if (!reason) return null;
	if (reportedAdjudicatorUnavailable.has(reason)) return addedFindings;
	reportedAdjudicatorUnavailable.add(reason);
	return [...addedFindings, unavailableAdjudicatorNote(reason)];
}

function unavailableAdjudicatorNote(reason: string): RuleFinding {
	return {
		rule: "adjudicator",
		file: ".",
		line: 1,
		source: "adjudicator:disabled",
		severity: "advisory",
		value: 0,
		message: `adjudicator disabled: ${reason}`,
	};
}

export async function adjudicateNewFindings(
	addedFindings: RuleFinding[],
	opts: AdjudicateOptions,
): Promise<RuleFinding[]> {
	if (opts.config.mode === "off" || addedFindings.length === 0) return addedFindings;
	if (!opts.client) {
		const unavailable = adjudicatorUnavailableFindings(addedFindings, opts.config);
		if (unavailable) return unavailable;
	}
	const client = opts.client ?? defaultClientFor(opts.config);
	const cache = opts.cache ?? (opts.config.cachePath ? new AdjudicatorCache(opts.config.cachePath) : sharedDefaultCache);
	const output: RuleFinding[] = [];
	for (const rf of addedFindings) {
		const next = await adjudicateSingleFinding(rf, opts, client, cache);
		if (next) output.push(next);
	}
	return output;
}

function isBlockingFinding(rf: RuleFinding): boolean {
	return rf.severity !== "advisory" && rf.severity !== "commit-hint";
}

interface FallbackAdjudicateOptions {
	config: AdjudicatorConfig;
	snapshotDir: string;
	fallbackDir?: string;
	trustedIntentText: string;
	fallbackCoverageTag?: string;
	client?: DecisionClient;
	cache?: AdjudicatorCache;
}

const FALLBACK_WORKER_RULES: Record<string, string> = {
	"fallback-error-catch": "fallback:error-catch",
	"fallback-dual-field": "fallback:dual-field",
	"dead-param-fallback": "fallback:dead-param",
};

const FALLBACK_CONTEXT_PADDING_LINES = 6;
// Calibrated on real_holdout.jsonl: unrequestedFallback >= 0.80 yields 100% precision (20 TP, 0 FP); silentStateMasking stays shadow-only.
const FALLBACK_PROMOTE_UNREQUESTED_MIN = 0.80;
const FALLBACK_SUPPRESS_RESILIENCE_MIN = 0.85;
const FALLBACK_SUPPRESS_UNREQUESTED_MAX = 0.15;
const FALLBACK_SUPPRESS_MASKING_MAX = 0.30;
const PROVENANCE_TAG_RE = /\[provenance:[^\]]+\]/;
const PRE_EXISTING_HEAD_PROVENANCE_RE = /\[provenance:[^\]]*(?:primary=HEAD\s+secondary=HEAD|relocated=HEAD)[^\]]*\]/i;

function isPreExistingFallbackProvenance(rf: RuleFinding): boolean {
	if (rf.fallbackProvenance) {
		const p = rf.fallbackProvenance;
		return (p.primary === "HEAD" && p.secondary === "HEAD") || p.relocatedMatch;
	}
	return PRE_EXISTING_HEAD_PROVENANCE_RE.test(rf.message);
}

function applyFallbackVerdict(
	rf: RuleFinding,
	probs: FallbackProbabilities,
	hasTrustedIntent: boolean,
	mode: AdjudicatorMode,
): RuleFinding | null {
	if (mode === "shadow") return rf;
	if (!isPreExistingFallbackProvenance(rf) && probs.unrequestedFallback >= FALLBACK_PROMOTE_UNREQUESTED_MIN) {
		const tag = `[fallback-adjudicator:unrequested p=${probs.unrequestedFallback.toFixed(2)}]`;
		const message = rf.message.includes(tag) ? rf.message : `${rf.message} ${tag}`;
		return { ...rf, severity: "error", message };
	}
	const suppress =
		hasTrustedIntent &&
		probs.intendedResilience >= FALLBACK_SUPPRESS_RESILIENCE_MIN &&
		probs.unrequestedFallback <= FALLBACK_SUPPRESS_UNREQUESTED_MAX &&
		probs.silentStateMasking <= FALLBACK_SUPPRESS_MASKING_MAX;
	return suppress ? null : rf;
}

function appendFallbackShadowLog(
	shadowLogPath: string | undefined,
	workerRule: string,
	symbol: string | undefined,
	mode: AdjudicatorMode,
	probs: FallbackProbabilities,
): void {
	if (!shadowLogPath) return;
	try {
		mkdirSync(dirname(shadowLogPath), { recursive: true });
		const row = { ts: new Date().toISOString(), rule: workerRule, symbol, mode, probs };
		appendFileSync(shadowLogPath, `${JSON.stringify(row)}\n`, "utf8");
	} catch {
		// Best-effort shadow telemetry.
	}
}

async function fetchFallbackProbabilities(
	workerRule: string,
	snippetA: string,
	snippetB: string,
	cfg: AdjudicatorConfig,
	client: DecisionClient,
	cache: AdjudicatorCache,
): Promise<FallbackProbabilities | null> {
	const key = computeVerdictCacheKey(cfg, workerRule, snippetA, snippetB);
	const cached = cache.get(key)?.fallbackProbabilities;
	if (cached) return cached;
	try {
		const record = await client.evaluate({ rule: workerRule, snippetA, snippetB, timeoutMs: cfg.timeoutMs });
		if (record.fallbackProbabilities) cache.set(key, record);
		return record.fallbackProbabilities ?? null;
	} catch {
		return null;
	}
}

async function evaluateFallbackFinding(
	rf: RuleFinding,
	workerRule: string,
	opts: FallbackAdjudicateOptions,
	client: DecisionClient,
	cache: AdjudicatorCache,
): Promise<RuleFinding | null> {
	if (!rf.spanA) return rf;
	const rawCode = readSpanText(rf.spanA, opts.snapshotDir, opts.fallbackDir, FALLBACK_CONTEXT_PADDING_LINES);
	if (!rawCode) return rf;
	const provSummary = PROVENANCE_TAG_RE.exec(rf.message)?.[0] ?? "unknown";
	const covPart = opts.fallbackCoverageTag ? ` ${opts.fallbackCoverageTag}` : "";
	const snippetA = redactCodeSecrets(`intent:\n${opts.trustedIntentText.trim()}\nprovenance: ${provSummary}${covPart}`);
	const probs = await fetchFallbackProbabilities(workerRule, snippetA, redactCodeSecrets(rawCode), opts.config, client, cache);
	if (!probs) return rf;
	const effectiveMode: AdjudicatorMode = opts.config.fallbackMode === "enforce" ? opts.config.mode : "shadow";
	appendFallbackShadowLog(opts.config.shadowLogPath, workerRule, rf.symbol, effectiveMode, probs);
	return applyFallbackVerdict(rf, probs, opts.trustedIntentText.trim().length > 0, effectiveMode);
}

function resolveFallbackCache(opts: FallbackAdjudicateOptions): AdjudicatorCache {
	if (opts.cache) return opts.cache;
	return opts.config.cachePath ? new AdjudicatorCache(opts.config.cachePath) : sharedDefaultCache;
}

function isFallbackEvaluationDisabled(opts: FallbackAdjudicateOptions): boolean {
	if (opts.config.mode === "off" || opts.config.fallbackMode === "off") return true;
	return !opts.client && Boolean(adjudicatorUnavailableReason(opts.config));
}

export async function adjudicateFallbackFindings(
	findings: RuleFinding[],
	opts: FallbackAdjudicateOptions,
): Promise<RuleFinding[]> {
	if (findings.length === 0 || isFallbackEvaluationDisabled(opts)) return findings;
	const client = opts.client ?? defaultClientFor(opts.config);
	const cache = resolveFallbackCache(opts);
	const out: RuleFinding[] = [];
	for (const rf of findings) {
		const workerRule = rf.severity === "advisory" ? FALLBACK_WORKER_RULES[rf.rule] : undefined;
		const next = workerRule ? await evaluateFallbackFinding(rf, workerRule, opts, client, cache) : rf;
		if (next) out.push(next);
	}
	return out;
}

export async function adjudicateGuardReport(
	base: QualityReport | null,
	current: QualityReport,
	opts: AdjudicateOptions,
): Promise<QualityReport> {
	if (opts.config.mode === "off") return current;
	const baseRules = base?.ruleFindings ?? [];
	const curRules = current.ruleFindings ?? [];
	const hints = curRules.filter(rf => rf.severity === "commit-hint");
	const redPart = partitionBaselineRuleFindings(baseRules.filter(isBlockingFinding), curRules.filter(isBlockingFinding));
	const amberPart = partitionBaselineRuleFindings(
		baseRules.filter(rf => rf.severity === "advisory"),
		curRules.filter(rf => rf.severity === "advisory"),
	);
	if (redPart.newlyAdded.length === 0 && amberPart.newlyAdded.length === 0) return current;
	const withSymbols = opts.addedSymbols ? opts : { ...opts, addedSymbols: collectDiffAddedSymbols(base, current) };
	const adjRed = await adjudicateNewFindings(redPart.newlyAdded, withSymbols);
	const adjAmber = await adjudicateNewFindings(amberPart.newlyAdded, withSymbols);
	return {
		...current,
		ruleFindings: [...hints, ...redPart.matchedBaseline, ...amberPart.matchedBaseline, ...adjRed, ...adjAmber],
	};
}
