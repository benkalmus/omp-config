import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { defaultAdjudicatorConfig, parseAdjudicatorConfig, type AdjudicatorConfig } from "./adjudicator.ts";
import { isAdvisoryCategory, type ReferenceCorpus } from "./quality.ts";

export type CoverageGateMode = "off" | "advisory" | "strict";

export interface TestLayersConfig {
	unit: string[];
	integration: string[];
	e2e: string[];
}

export interface QualityReferenceConfig {
	corpus: ReferenceCorpus;
	roots: string[];
	pyrightProfile: "basic" | "strict";
	ruffProfile: "default" | "strict";
	privateUnderscore: boolean;
	enforcement: "advisory" | "block";
	blockingCategories: string[];
	testSkipWrappers: string[];
	analysisTimeoutMs: number;
	dupInterfaces: boolean;
	dupConfigs: boolean;
	dupInterfaceExcludeDirs: string[];
	advisoryMinScore: number;
	advisoryMaxItems: number;
	minNewFileCognitive: number;
	splitFileCognitive: number;
	maxFileCognitive: number;
	coverageGate: CoverageGateMode;
	testLayers: TestLayersConfig;
	adjudicator: AdjudicatorConfig;
}

const CONFIG_FILES = [".omp-quality.json"];
const SUPPORT_BASENAMES = [
	".omp-quality.json",
	"package.json",
	"package-lock.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"tsconfig.json",
	"jsconfig.json",
	"eslint.config.js",
	"eslint.config.mjs",
	"eslint.config.cjs",
	"biome.json",
	".eslintrc",
	".eslintrc.js",
	".eslintrc.cjs",
	".eslintrc.json",
	".eslintrc.yml",
	".eslintrc.yaml",
	"pyproject.toml",
	"setup.py",
	"setup.cfg",
];

export function defaultReferenceConfig(): QualityReferenceConfig {
	return {
		corpus: "unit",
		roots: [],
		pyrightProfile: "basic",
		ruffProfile: "default",
		privateUnderscore: false,
		enforcement: "block",
		blockingCategories: [
			"complexity",
			"pass-through",
			"single-use",
			"spaced-subtest",
			"suppression",
			"test-skip",
			"dead-private",
			"rule",
		],
		testSkipWrappers: [],
		analysisTimeoutMs: 30_000,
		dupInterfaces: true,
		dupConfigs: false,
		dupInterfaceExcludeDirs: [],
		advisoryMinScore: 50,
		advisoryMaxItems: 5,
		minNewFileCognitive: 12,
		splitFileCognitive: 60,
		maxFileCognitive: 120,
		coverageGate: "off",
		testLayers: { unit: [], integration: [], e2e: [] },
		adjudicator: defaultAdjudicatorConfig(),
	};
}

export function loadReferenceConfig(repoRoot: string): QualityReferenceConfig {
	for (const name of CONFIG_FILES) {
		const path = join(repoRoot, name);
		if (!existsSync(path)) continue;
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
			return parseReferenceConfig(raw);
		} catch (err) {
			throw new Error(`${name}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return defaultReferenceConfig();
}

export function parseReferenceConfig(raw: Record<string, unknown>): QualityReferenceConfig {
	const config = defaultReferenceConfig();
	config.corpus = enumField(raw.referenceCorpus, ["unit", "package", "repo"] as const, "referenceCorpus") ?? config.corpus;
	config.roots = stringList(raw.referenceRoots);
	config.pyrightProfile = enumField(raw.pyrightProfile, ["strict", "basic"] as const, "pyrightProfile") ?? config.pyrightProfile;
	config.ruffProfile = enumField(raw.ruffProfile, ["strict", "default"] as const, "ruffProfile") ?? config.ruffProfile;
	config.privateUnderscore = raw.privateUnderscore === true;
	config.enforcement = enumField(raw.enforcement, ["advisory", "block"] as const, "enforcement") ?? config.enforcement;
	config.blockingCategories = blockingCategories(raw.blockingCategories);
	config.testSkipWrappers = stringList(raw.testSkipWrappers);
	config.analysisTimeoutMs = analysisTimeout(raw.analysisTimeoutMs) ?? config.analysisTimeoutMs;
	applyDupAndAdvisoryConfig(config, raw);
	return config;
}

function applyDupAndAdvisoryConfig(config: QualityReferenceConfig, raw: Record<string, unknown>): void {
	if (typeof raw.dupInterfaces === "boolean") config.dupInterfaces = raw.dupInterfaces;
	if (typeof raw.dupConfigs === "boolean") config.dupConfigs = raw.dupConfigs;
	if (raw.dupInterfaceExcludeDirs !== undefined) config.dupInterfaceExcludeDirs = stringList(raw.dupInterfaceExcludeDirs);
	config.advisoryMinScore = boundedInt(raw.advisoryMinScore, [0, 100], "advisoryMinScore") ?? config.advisoryMinScore;
	config.advisoryMaxItems = boundedInt(raw.advisoryMaxItems, [1, 100], "advisoryMaxItems") ?? config.advisoryMaxItems;
	config.minNewFileCognitive = boundedInt(raw.minNewFileCognitive, [0, 500], "minNewFileCognitive") ?? config.minNewFileCognitive;
	config.splitFileCognitive = boundedInt(raw.splitFileCognitive, [0, 2000], "splitFileCognitive") ?? config.splitFileCognitive;
	config.maxFileCognitive = boundedInt(raw.maxFileCognitive, [10, 5000], "maxFileCognitive") ?? config.maxFileCognitive;
	config.coverageGate = parseCoverageGate(raw.coverageGate) ?? config.coverageGate;
	config.testLayers = parseTestLayers(raw.testLayers);
	config.adjudicator = parseAdjudicatorConfig(raw.adjudicator);
}

function parseCoverageGate(value: unknown): CoverageGateMode | undefined {
	if (value !== undefined) {
		return enumField(value, ["off", "advisory", "strict"] as const, "coverageGate");
	}
	const envVal = process.env.OMP_COVERAGE_GATE?.trim().toLowerCase();
	if (envVal === "off" || envVal === "advisory" || envVal === "strict") return envVal;
	return undefined;
}

function parseTestLayers(value: unknown): TestLayersConfig {
	if (value === undefined) return { unit: [], integration: [], e2e: [] };
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("testLayers must be an object with unit, integration, or e2e string arrays");
	}
	const obj = value as Record<string, unknown>;
	for (const key of Object.keys(obj)) {
		if (key !== "unit" && key !== "integration" && key !== "e2e") {
			throw new Error(`unsupported testLayers key ${JSON.stringify(key)}`);
		}
	}
	return {
		unit: stringList(obj.unit, "testLayers.unit"),
		integration: stringList(obj.integration, "testLayers.integration"),
		e2e: stringList(obj.e2e, "testLayers.e2e"),
	};
}

function boundedInt(value: unknown, bounds: readonly [number, number], field: string): number | undefined {
	if (value === undefined) return undefined;
	const [min, max] = bounds;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${field} must be an integer between ${min} and ${max}`);
	}
	return value;
}

function enumField<T extends string>(value: unknown, allowed: readonly T[], label: string): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
	throw new Error(`unsupported ${label} ${JSON.stringify(value)}`);
}

function blockingCategories(value: unknown): string[] {
	const categories = stringList(value);
	for (const category of categories) {
		if (!isAdvisoryCategory(category)) throw new Error(`unsupported blocking category ${JSON.stringify(category)}`);
	}
	return categories;
}

function analysisTimeout(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isInteger(value) || Number(value) < 0) throw new Error("analysisTimeoutMs must be a non-negative integer");
	return Number(value);
}

function stringList(value: unknown, field = "referenceRoots"): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error(`${field} must be an array of non-empty strings`);
	const items: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || item.trim() === "") {
			throw new Error(`${field} must be an array of non-empty strings`);
		}
		items.push(item.trim());
	}
	return [...new Set(items)];
}

export function referenceSpecsForUnit(
	repoRoot: string,
	unitRel: string,
	manifestNames: string[],
	extensions: string[],
	ignoreSegments: string[],
	unitShallow = true,
): Array<{ relDir: string; extensions: string[]; shallow: boolean; ignoreSegments: string[] }> {
	const config = loadReferenceConfig(repoRoot);
	if (config.corpus === "unit") {
		const packageRoot = findPackageRoot(repoRoot, unitRel, manifestNames);
		return [
			{
				extensions: [],
				shallow: false,
				ignoreSegments: [...ignoreSegments, "node_modules"],
				includeBasenames: SUPPORT_BASENAMES,
				linkDirs: ["node_modules", ".venv", "venv"],
				relDir: ".",
			},
			{
				extensions: [],
				shallow: false,
				ignoreSegments: [...ignoreSegments, "node_modules"],
				includeBasenames: SUPPORT_BASENAMES,
				linkDirs: ["node_modules", ".venv", "venv"],
				relDir: packageRoot,
			},
			{ relDir: unitRel, extensions, shallow: unitShallow, ignoreSegments: [...ignoreSegments] },
		];
	}
	const support = {
		extensions: [],
		shallow: false,
		ignoreSegments: [...ignoreSegments, "node_modules"],
		includeBasenames: SUPPORT_BASENAMES,
		linkDirs: ["node_modules", ".venv", "venv"],
	};
	const packageRoot = findPackageRoot(repoRoot, unitRel, manifestNames);
	const nestedSupport = packageRoot === "." ? [] : [{ ...support, relDir: packageRoot }];
	if (config.corpus === "package") {
		return [
			{ ...support, relDir: "." },
			...nestedSupport,
			{ relDir: packageRoot, extensions, shallow: false, ignoreSegments: [...ignoreSegments] },
		];
	}
	const roots = config.roots.length > 0 ? config.roots.map(normalizeReferenceRoot) : ["."];
	const unique = [...new Set(roots)];
	const specs = unique.map(relDir => ({
		relDir,
		extensions,
		shallow: false,
		ignoreSegments: [...ignoreSegments],
	}));
	const withSupport = [{ ...support, relDir: "." }, ...nestedSupport, ...specs];
	const unitInside = unique.some(root => unitRel === root || unitRel.startsWith(`${root}/`));
	return unitInside
		? withSupport
		: [...withSupport, { relDir: unitRel, extensions, shallow: unitShallow, ignoreSegments: [...ignoreSegments] }];
}

function hasManifest(candidate: string, manifestNames: string[]): boolean {
	for (const name of manifestNames) {
		if (existsSync(join(candidate, name))) return true;
	}
	return false;
}

function findPackageRoot(repoRoot: string, unitRel: string, manifestNames: string[]): string {
	let current = normalizeUnitDir(unitRel);
	for (;;) {
		const candidate = join(repoRoot, ...current.split("/"));
		if (hasManifest(candidate, manifestNames)) return current;
		if (current === ".") return ".";
		const idx = current.lastIndexOf("/");
		current = idx === -1 ? "." : current.slice(0, idx);
	}
}

function normalizeUnitDir(unitRel: string): string {
	const norm = posix.normalize(unitRel.replace(/\\/g, "/")).replace(/\/+$/, "");
	return norm === "" ? "." : norm;
}

function normalizeReferenceRoot(root: string): string {
	const norm = posix.normalize(root.replace(/\\/g, "/")).replace(/\/+$/, "");
	if (!norm || norm === ".") return ".";
	if (norm.startsWith("../") || norm === ".." || norm.split("/").includes("..")) {
		throw new Error(`reference root escapes repository: ${root}`);
	}
	return norm.endsWith("/**") ? norm.slice(0, -3) || "." : norm;
}
