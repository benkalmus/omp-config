import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { AnalyzerMetadata, FileBudgetStat, FunctionMetric, QualityReport, ReferenceCorpus } from "./quality.ts";
import type { QualityReferenceConfig } from "./reference.ts";
import { goAdapter } from "./adapters/go.ts";
import { pythonAdapter } from "./adapters/python.ts";
import { shAdapter } from "./adapters/sh.ts";
import { tsAdapter } from "./adapters/ts.ts";

export interface AnalyzeRequest {
	unitDir: string;
	cwd: string;
	fileFilter?: string;
	repoRoot?: string;
	referenceRoot?: string;
	referenceCorpus?: ReferenceCorpus;
	referenceConfig?: QualityReferenceConfig;
	analyzerMetadata?: AnalyzerMetadata;
	deadlineMs?: number;
	externalDiagnosticSources?: ReadonlySet<string>;
}

export interface SnapshotSettings {
	extensions: string[];
	shallow: boolean;
	ignoreSegments: string[];
	includeBasenames?: string[];
	linkDirs?: string[];
}

export type RawFuncMetric = Pick<FunctionMetric, "file" | "name" | "line"> &
	Partial<Omit<FunctionMetric, "file" | "name" | "line">> & {
		param_count?: number;
		pass_through?: boolean;
		max_depth?: number;
		call_depth?: number;
		delegates_to?: unknown;
		delegatesTo?: unknown;
	};

export interface LanguageAdapter {
	id: string;
	/** Whether analyzing a unit directory also reports files in its subdirectories. */
	recursiveUnits: boolean;
	extensions: string[];
	ignores(path: string): boolean;
	handlesFile(path: string): boolean;
	collectUnits(touchedPaths: string[]): string[];
	isTestFile(path: string): boolean;
	snapshotSpec(): SnapshotSettings;
	referenceSpecs?(repoRoot: string, unitRel: string): Array<SnapshotSettings & { relDir: string }>;
	analyze(pi: ExtensionAPI, req: AnalyzeRequest): Promise<QualityReport>;
}

let adaptersCache: LanguageAdapter[] | null = null;

export function listAdapters(): LanguageAdapter[] {
	if (!adaptersCache) {
		adaptersCache = [goAdapter, pythonAdapter, tsAdapter, shAdapter];
	}
	return adaptersCache;
}

export function adapterForPath(path: string): LanguageAdapter | null {
	for (const adapter of listAdapters()) {
		if (adapter.handlesFile(path)) return adapter;
	}
	return null;
}

export function isHandledPath(path: string): boolean {
	return adapterForPath(path) !== null;
}

export function normalizePath(path: string): string {
	return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function touchesToolSource(input: unknown, toolDir: string): boolean {
	if (!input || typeof input !== "object") return false;
	const raw = JSON.stringify(input);
	return raw.includes(`tools/${toolDir}`) || raw.includes(`tools\\\\${toolDir}`);
}

export function findRepoToolSourceDir(toolDir: string, markerFile: string): string | null {
	let dir: string;
	try {
		dir = dirname(realpathSync(fileURLToPath(import.meta.url)));
	} catch {
		return null;
	}
	for (let depth = 0; depth < 8; depth += 1) {
		const candidate = join(dir, "tools", toolDir);
		if (existsSync(join(candidate, markerFile))) return candidate;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

export function findExecutableIn(dirs: Array<string | null | undefined>, name: string): string | null {
	for (const dir of dirs) {
		if (!dir) continue;
		const candidate = join(dir, name);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

// goInstallDir returns the directory `go install` writes to: GOBIN, else the first GOPATH entry's bin, else ~/go/bin.
export function goInstallDir(): string {
	if (process.env.GOBIN) return process.env.GOBIN;
	const gopath = (process.env.GOPATH ?? "").split(delimiter).find(Boolean);
	return gopath ? join(gopath, "bin") : join(homedir(), "go", "bin");
}

// goInstallDirs lists every candidate Go bin directory, including each GOPATH entry and the default ~/go/bin.
export function goInstallDirs(): string[] {
	const dirs = [goInstallDir()];
	for (const dir of (process.env.GOPATH ?? "").split(delimiter)) {
		if (dir) dirs.push(join(dir, "bin"));
	}
	dirs.push(join(homedir(), "go", "bin"));
	return dirs;
}

// resolveExecutable returns the bare name when PATH already finds it, otherwise pins the Go bin directory that holds it.
export function resolveExecutable(name: string): string | null {
	const onPath = findExecutableIn((process.env.PATH ?? "").split(delimiter), name);
	if (onPath) return name;
	return findExecutableIn(goInstallDirs(), name);
}

export function remainingDeadlineMs(deadlineMs?: number): number | undefined {
	return deadlineMs === undefined ? undefined : deadlineMs - Date.now();
}

export function boundedDeadlineTimeout(deadlineMs: number | undefined, capMs: number, minMs = 1_000): number {
	return deadlineMs === undefined ? capMs : Math.min(Math.max(deadlineMs - Date.now() - 250, minMs), capMs);
}

export function shouldRunExternalSource(req: AnalyzeRequest, source: string): boolean {
	return !req.externalDiagnosticSources || req.externalDiagnosticSources.has(source);
}

export function isDeadlineBelow(deadlineMs: number | undefined, minMs: number): boolean {
	const remaining = remainingDeadlineMs(deadlineMs);
	return remaining !== undefined && remaining < minMs;
}

export async function execExternalTool(
	pi: ExtensionAPI,
	cmd: string,
	args: string[],
	cwd: string,
	timeout: number,
): Promise<{ code: number; stdout: string; stderr?: string; threw?: boolean }> {
	try {
		return await pi.exec(cmd, args, { cwd, timeout });
	} catch (err) {
		return { code: -1, stdout: "", stderr: err instanceof Error ? err.message : String(err), threw: true };
	}
}

export function executableDetail(res: { code: number; stdout: string; stderr?: string }): string {
	const stderr = typeof res.stderr === "string" ? res.stderr.trim() : "";
	return stderr || res.stdout.trim().split("\n")[0] || `exit code ${res.code}`;
}

export function adapterReferenceSpecs(adapter: LanguageAdapter, repoRoot: string, unitRel: string): (SnapshotSettings & { relDir: string })[] {
	const fallback = { relDir: unitRel, ...adapter.snapshotSpec() };
	return (adapter.referenceSpecs?.(repoRoot, unitRel) ?? [fallback]).map(spec => ({ ...spec }));
}

function countSourceLines(absPath: string): number {
	try {
		const src = readFileSync(absPath, "utf8");
		if (src.length === 0) return 0;
		const parts = src.split("\n");
		return src.endsWith("\n") ? parts.length - 1 : parts.length;
	} catch {
		return 0;
	}
}

export function buildUnitFileStats(
	unitDir: string,
	unitFiles: string[],
	functions: FunctionMetric[],
): Record<string, FileBudgetStat> {
	const cogByFile = new Map<string, number>();
	for (const fn of functions) {
		cogByFile.set(fn.file, (cogByFile.get(fn.file) ?? 0) + fn.cognitive);
	}
	const out: Record<string, FileBudgetStat> = {};
	for (const absPath of unitFiles) {
		const rel = relative(unitDir, absPath).replace(/\\/g, "/");
		if (!rel || rel.startsWith("..")) continue;
		out[rel] = { lines: countSourceLines(absPath), cognitive: cogByFile.get(rel) ?? 0 };
	}
	return out;
}

