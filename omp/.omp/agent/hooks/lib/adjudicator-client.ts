import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export interface AdjudicatorProbabilities {
	sameDomainLogic: number;
	mergeNeedsModeFlag: number;
	crossesLayerBoundary: number;
}

export interface FallbackProbabilities {
	unrequestedFallback: number;
	intendedResilience: number;
	silentStateMasking: number;
}

export interface AdjudicatorRequest {
	rule: string;
	snippetA: string;
	snippetB: string;
	timeoutMs: number;
}

export interface AdjudicatorClientResult {
	probabilities: AdjudicatorProbabilities;
	fallbackProbabilities?: FallbackProbabilities;
	latencyMs: number;
}

export interface DecisionClient {
	evaluate(req: AdjudicatorRequest): Promise<AdjudicatorClientResult>;
	close?(): void;
}

interface PendingCall {
	resolve: (res: AdjudicatorClientResult) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
	startedAt: number;
	isFallback: boolean;
}

const ZERO_DUP_PROBS: AdjudicatorProbabilities = {
	sameDomainLogic: 0,
	mergeNeedsModeFlag: 0,
	crossesLayerBoundary: 0,
};

const WORKER_IDLE_TTL_MS = 30_000;
const DEFAULT_TYPESAFE_BASE_URL = "https://api.typesafe.ai";

const DUP_PROB_FIELDS: ReadonlyArray<readonly [keyof AdjudicatorProbabilities, string]> = [
	["sameDomainLogic", "same_domain_logic"],
	["mergeNeedsModeFlag", "merge_needs_mode_flag"],
	["crossesLayerBoundary", "crosses_layer_boundary"],
];

const FALLBACK_PROB_FIELDS: ReadonlyArray<readonly [keyof FallbackProbabilities, string]> = [
	["unrequestedFallback", "unrequested_fallback"],
	["intendedResilience", "intended_resilience"],
	["silentStateMasking", "silent_state_masking"],
];

function clampProb(val: unknown): number | null {
	if (typeof val !== "number" || !Number.isFinite(val)) return null;
	if (val < 0) return 0;
	if (val > 1) return 1;
	return val;
}

function parseProbabilityFields<K extends string>(
	raw: Record<string, unknown>,
	fields: ReadonlyArray<readonly [K, string]>,
): Record<K, number> | null {
	const out = {} as Record<K, number>;
	for (const [camel, snake] of fields) {
		const val = clampProb(raw[snake] ?? raw[camel]);
		if (val === null) return null;
		out[camel] = val;
	}
	return out;
}

export function parseFallbackProbabilities(raw: Record<string, unknown>): FallbackProbabilities | null {
	const parsed = parseProbabilityFields(raw, FALLBACK_PROB_FIELDS);
	return parsed ? { ...parsed } : null;
}

function buildDupClientResult(
	parsed: Record<string, unknown>,
	latencyMs: number,
): AdjudicatorClientResult | null {
	const probabilities = parseProbabilityFields(parsed, DUP_PROB_FIELDS);
	if (!probabilities) return null;
	return { probabilities, latencyMs };
}

function buildFallbackClientResult(
	parsed: Record<string, unknown>,
	latencyMs: number,
): AdjudicatorClientResult | null {
	const fallbackProbabilities = parseFallbackProbabilities(parsed);
	if (!fallbackProbabilities) return null;
	return { probabilities: ZERO_DUP_PROBS, fallbackProbabilities, latencyMs };
}

function safeModuleDir(): string {
	const raw = fileURLToPath(import.meta.url);
	return dirname(existsSync(raw) ? realpathSync(raw) : raw);
}

export function resolveWorkerScriptPath(): string | null {
	const envWorker = process.env.OMP_ADJUDICATOR_WORKER?.trim();
	if (envWorker && existsSync(envWorker)) return resolve(envWorker);
	const repoCandidate = resolve(safeModuleDir(), "../../../../../tools/adjudicator/adjudicator_worker.py");
	if (existsSync(repoCandidate)) return repoCandidate;
	const cachedWorker = join(homedir(), ".cache", "omp", "adjudicator", "adjudicator_worker.py");
	return existsSync(cachedWorker) ? cachedWorker : null;
}

export function hasAdjudicatorPythonRuntime(): boolean {
	const envPy = process.env.OMP_ADJUDICATOR_PYTHON?.trim();
	if (envPy && existsSync(envPy)) return true;
	const cacheVenv = join(homedir(), ".cache", "omp", "adjudicator", "venv", "bin", "python");
	if (existsSync(cacheVenv)) return true;
	return existsSync(join(tmpdir(), "omp-adjudicator-venv", "bin", "python"));
}

function resolvePythonRuntime(): string {
	const envPy = process.env.OMP_ADJUDICATOR_PYTHON?.trim();
	if (envPy && existsSync(envPy)) return envPy;
	const cacheVenv = join(homedir(), ".cache", "omp", "adjudicator", "venv", "bin", "python");
	if (existsSync(cacheVenv)) return cacheVenv;
	const scratchVenv = join(tmpdir(), "omp-adjudicator-venv", "bin", "python");
	return existsSync(scratchVenv) ? scratchVenv : "python3";
}

export function resolveBundledModelDir(): string | null {
	const bundled = resolve(safeModuleDir(), "../../../../../tools/adjudicator/model");
	return existsSync(join(bundled, "adjudicator_int8.onnx")) ? bundled : null;
}

export function resolveDefaultModelDir(configuredDir?: string): string {
	if (configuredDir?.trim()) return resolve(configuredDir.trim());
	const envDir = process.env.OMP_ADJUDICATOR_MODEL_DIR?.trim();
	if (envDir) return resolve(envDir);
	// The bundled model is versioned with the manifest, so it wins over a cache copy
	// left by an older `make install-adjudicator`; otherwise an upgraded model is shadowed.
	const bundled = resolveBundledModelDir();
	if (bundled) return bundled;
	const cacheDir = join(homedir(), ".cache", "omp", "adjudicator");
	if (existsSync(join(cacheDir, "adjudicator_int8.onnx"))) return cacheDir;
	const scratchModel = join(tmpdir(), "omp-adjudicator-model");
	return existsSync(join(scratchModel, "adjudicator_int8.onnx")) ? scratchModel : cacheDir;
}

export class OnnxWorkerDecisionClient implements DecisionClient {
	private proc: ChildProcessWithoutNullStreams | null = null;
	private rl: ReadlineInterface | null = null;
	private nextId = 1;
	private readonly pending = new Map<string, PendingCall>();
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly modelDir: string;
	private readonly pythonBin: string;
	private readonly configuredScriptPath?: string;

	constructor(options?: { modelDir?: string; pythonBin?: string; scriptPath?: string }) {
		this.modelDir = resolveDefaultModelDir(options?.modelDir);
		this.pythonBin = options?.pythonBin ?? resolvePythonRuntime();
		this.configuredScriptPath = options?.scriptPath;
	}

	private syncProcessRef(): void {
		if (!this.proc) return;
		if (this.pending.size > 0) {
			this.proc.ref?.();
			(this.proc.stdout as unknown as { ref?: () => void }).ref?.();
		} else {
			this.proc.unref?.();
			(this.proc.stdout as unknown as { unref?: () => void }).unref?.();
		}
	}

	private resetIdleTimer(): void {
		clearTimeout(this.idleTimer ?? undefined);
		this.idleTimer = setTimeout(() => {
			if (this.pending.size === 0) this.close();
		}, WORKER_IDLE_TTL_MS);
		this.idleTimer.unref?.();
	}

	private failAllPending(reason: string): void {
		for (const [, call] of this.pending) {
			clearTimeout(call.timer);
			call.reject(new Error(reason));
		}
		this.pending.clear();
	}

	private handleWorkerLine(line: string): void {
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
		const id = typeof parsed.id === "string" ? parsed.id : "";
		const entry = this.pending.get(id);
		if (!entry) return;
		this.pending.delete(id);
		clearTimeout(entry.timer);
		this.syncProcessRef();
		if (typeof parsed.error === "string" && parsed.error) {
			entry.reject(new Error(parsed.error));
			return;
		}
		const latencyMs = typeof parsed.latency_ms === "number" ? parsed.latency_ms : Date.now() - entry.startedAt;
		const result = entry.isFallback
			? buildFallbackClientResult(parsed, latencyMs)
			: buildDupClientResult(parsed, latencyMs);
		if (!result) {
			entry.reject(new Error("malformed probabilities from ONNX worker"));
			return;
		}
		entry.resolve(result);
	}

	private ensureStarted(): ChildProcessWithoutNullStreams {
		if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc;
		const scriptPath = this.configuredScriptPath ?? resolveWorkerScriptPath();
		if (!scriptPath || !existsSync(scriptPath)) {
			throw new Error("adjudicator_worker.py not found");
		}
		const child = spawn(this.pythonBin, [scriptPath, "--serve", "--model-dir", this.modelDir], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stderrTail = "";
		child.stdin.on("error", err => this.failAllPending(err.message));
		child.stderr.on("data", chunk => {
			stderrTail = `${stderrTail}${String(chunk)}`.slice(-300).trim();
		});
		const rl = createInterface({ input: child.stdout });
		rl.on("line", line => this.handleWorkerLine(line));
		child.on("exit", code => {
			if (this.proc === child) {
				this.proc = null;
				this.rl = null;
			}
			const detail = stderrTail ? `: ${stderrTail}` : "";
			this.failAllPending(`ONNX worker exited (${code ?? "signal"})${detail}`);
		});
		child.on("error", err => this.failAllPending(err.message));
		this.proc = child;
		this.rl = rl;
		return child;
	}

	evaluate(req: AdjudicatorRequest): Promise<AdjudicatorClientResult> {
		let child: ChildProcessWithoutNullStreams;
		try {
			child = this.ensureStarted();
		} catch (err) {
			return Promise.reject(err instanceof Error ? err : new Error(String(err)));
		}
		this.resetIdleTimer();
		const id = `r${this.nextId++}`;
		const startedAt = Date.now();
		const { promise, resolve: resolveCall, reject: rejectCall } = Promise.withResolvers<AdjudicatorClientResult>();
		const timer = setTimeout(() => {
			this.pending.delete(id);
			this.syncProcessRef();
			rejectCall(new Error(`adjudicator timeout after ${req.timeoutMs}ms`));
		}, Math.max(50, req.timeoutMs));
		this.pending.set(id, {
			resolve: resolveCall,
			reject: rejectCall,
			timer,
			startedAt,
			isFallback: req.rule.startsWith("fallback:"),
		});
		this.syncProcessRef();
		const line = JSON.stringify({ id, rule: req.rule, snippetA: req.snippetA, snippetB: req.snippetB });
		child.stdin.write(`${line}\n`, err => {
			if (err) {
				clearTimeout(timer);
				this.pending.delete(id);
				this.syncProcessRef();
				rejectCall(err);
			}
		});
		return promise;
	}

	close(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		this.rl?.close();
		this.rl = null;
		if (this.proc) {
			this.proc.stdin.end();
			this.proc.kill();
			this.proc = null;
		}
		this.failAllPending("ONNX worker closed");
	}
}

export class SystemOneHttpDecisionClient implements DecisionClient {
	private readonly baseUrl: string;
	private readonly model: string;
	private readonly apiKeyEnv: string;

	constructor(options: { baseUrl?: string; model: string; apiKeyEnv?: string }) {
		this.baseUrl = (options.baseUrl ?? DEFAULT_TYPESAFE_BASE_URL).replace(/\/+$/, "");
		this.model = options.model;
		this.apiKeyEnv = options.apiKeyEnv ?? "TYPESAFE_API_KEY";
	}

	async evaluate(req: AdjudicatorRequest): Promise<AdjudicatorClientResult> {
		const apiKey = process.env[this.apiKeyEnv]?.trim() ?? "";
		if (!apiKey && this.baseUrl.includes("typesafe.ai")) {
			throw new Error(`missing ${this.apiKeyEnv}`);
		}
		const startedAt = Date.now();
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (apiKey) headers.authorization = `Bearer ${apiKey}`;
		const isFallback = req.rule.startsWith("fallback:");
		const predicates = isFallback
			? ["unrequested_fallback", "intended_resilience", "silent_state_masking"]
			: ["same_domain_logic", "merge_needs_mode_flag", "crosses_layer_boundary"];
		const resp = await fetch(`${this.baseUrl}/v1/systemone`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				model: this.model,
				rule: req.rule,
				snippet_a: req.snippetA,
				snippet_b: req.snippetB,
				predicates,
			}),
			signal: AbortSignal.timeout(Math.max(50, req.timeoutMs)),
		});
		if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
		const body = (await resp.json()) as Record<string, unknown>;
		const payload = (body.probabilities as Record<string, unknown>) ?? body;
		const latencyMs = Date.now() - startedAt;
		const result = isFallback
			? buildFallbackClientResult(payload, latencyMs)
			: buildDupClientResult(payload, latencyMs);
		if (!result) throw new Error("malformed System One response");
		return result;
	}
}
