import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { AnalyzerMetadata, QualityReport, ReferenceCorpus } from "./quality.ts";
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
	analyzerMetadata?: AnalyzerMetadata;
}

export interface SnapshotSettings {
	extensions: string[];
	shallow: boolean;
	ignoreSegments: string[];
	includeBasenames?: string[];
	linkDirs?: string[];
}

export interface LanguageAdapter {
	id: string;
	extensions: string[];
	ignores(path: string): boolean;
	handlesFile(path: string): boolean;
	collectUnits(touchedPaths: string[]): string[];
	isTestFile(path: string): boolean;
	snapshotSpec(): SnapshotSettings;
	referenceSpecs?(repoRoot: string, unitRel: string): SnapshotSettings[];
	analyze(pi: ExtensionAPI, req: AnalyzeRequest): Promise<QualityReport>;
}

const ADAPTERS: LanguageAdapter[] = [goAdapter, pythonAdapter, tsAdapter];

export function listAdapters(): LanguageAdapter[] {
	return ADAPTERS;
}

export function adapterForPath(path: string): LanguageAdapter | null {
	for (const adapter of ADAPTERS) {
		if (adapter.handlesFile(path)) return adapter;
	}
	return null;
}

export function isHandledPath(path: string): boolean {
	return adapterForPath(path) !== null;
}
