import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import type { AnalyzerMetadata, FileBudgetStat, FunctionMetric, QualityReport, ReferenceCorpus } from "./quality.ts";
import type { QualityReferenceConfig } from "./reference.ts";
import { goAdapter } from "./adapters/go.ts";
import { pythonAdapter } from "./adapters/python.ts";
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
		adaptersCache = [goAdapter, pythonAdapter, tsAdapter];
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

