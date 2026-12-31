import { existsSync } from "node:fs";
import { join, posix } from "node:path";

export interface NewExportedSymbol {
	lang: "go" | "ts" | "python";
	file: string;
	unitDir: string;
	name: string;
	qualified: string;
	kind: "func" | "type" | "value";
}

export interface InternalImportOptions {
	goModPath?: string | null;
	repoRoot?: string | null;
	repoDirs?: ReadonlySet<string>;
}

const TS_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const TS_DTS_RE = /\.d\.(ts|mts|cts)$/i;
const BASH_EXT_RE = /\.(sh|bash|bats)$/i;
const SHELL_SHEBANG_RE = /^#!\s*(?:\S*\/)?(?:env\s+(?:-S\s+)?)?(bash|dash|ksh|sh|bats)\b/;
const ZSH_SHEBANG_RE = /^#!\s*(?:\S*\/)?(?:env\s+(?:-S\s+)?)?zsh\b/;
const ENTRYPOINT_DIR_SEGMENTS = ["hooks/post", "bin", "scripts"];

function normalizeRelPath(relPath: string): string {
	return relPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isUnderEntrypointDir(norm: string): boolean {
	for (const seg of ENTRYPOINT_DIR_SEGMENTS) {
		if (norm.startsWith(`${seg}/`) || norm.includes(`/${seg}/`)) return true;
	}
	return false;
}

const TS_EXEMPT_STEMS: Record<string, true> = {
	index: true,
	main: true,
	entry: true,
	mod: true,
};

function isTsProdCandidate(norm: string, base: string): boolean {
	if (TS_DTS_RE.test(base) || isUnderEntrypointDir(norm)) return false;
	if (norm.split("/").includes("__tests__")) return false;
	const stem = base.replace(TS_EXT_RE, "");
	if (/\.(test|spec)$/i.test(stem)) return false;
	return TS_EXEMPT_STEMS[stem] !== true;
}

const PY_EXEMPT_NAMES = new Set(["conftest.py", "__init__.py", "__main__.py"]);

/** Reports whether relPath is a non-entrypoint production file subject to over-export checks. */
export function isProdOverExportCandidate(relPath: string): boolean {
	const norm = normalizeRelPath(relPath);
	if (posix.dirname(norm) === ".") return false;
	const base = posix.basename(norm);
	if (base.endsWith(".go")) return !base.endsWith("_test.go");
	if (TS_EXT_RE.test(base)) return isTsProdCandidate(norm, base);
	if (base.endsWith(".py")) return !PY_EXEMPT_NAMES.has(base) && !base.startsWith("test_") && !base.endsWith("_test.py");
	return false;
}

function collectGoBlockValues(src: string, out: Map<string, "func" | "type" | "value">): void {
	for (const block of src.matchAll(/^(?:var|const)\s*\(([\s\S]*?)^\)/gm)) {
		for (const line of block[1].split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*")) continue;
			const hit = /^([A-Z]\w*)\b/.exec(trimmed);
			if (hit && !out.has(hit[1])) out.set(hit[1], "value");
		}
	}
}

const GO_EXPORT_PATTERNS: ReadonlyArray<{ kind: "func" | "type" | "value"; re: RegExp }> = [
	{ kind: "func", re: /^func\s+([A-Z]\w*)\s*(?:\[[^\]]*\])?\s*\(/gm },
	{ kind: "type", re: /^type\s+([A-Z]\w*)\b/gm },
	{ kind: "value", re: /^(?:var|const)\s+([A-Z]\w*)\b/gm },
];

const TS_EXPORT_PATTERNS: ReadonlyArray<{ kind: "func" | "type" | "value"; re: RegExp }> = [
	{ kind: "func", re: /^export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\b/gm },
	{ kind: "type", re: /^export\s+(?:abstract\s+class|class|interface|type|const\s+enum|enum)\s+([A-Za-z_$][\w$]*)\b/gm },
	{ kind: "value", re: /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/gm },
];

function collectPatternExports(
	src: string,
	patterns: ReadonlyArray<{ kind: "func" | "type" | "value"; re: RegExp }>,
): Map<string, "func" | "type" | "value"> {
	const out = new Map<string, "func" | "type" | "value">();
	for (const { kind, re } of patterns) {
		for (const m of src.matchAll(re)) {
			if (!out.has(m[1])) out.set(m[1], kind);
		}
	}
	return out;
}

function extractGoExports(src: string): Map<string, "func" | "type" | "value"> {
	const out = collectPatternExports(src, GO_EXPORT_PATTERNS);
	collectGoBlockValues(src, out);
	return out;
}

function extractPyAllExports(src: string): Map<string, "func" | "type" | "value"> {
	const out = new Map<string, "func" | "type" | "value">();
	const blockRe = /^__all__(?:\s*:\s*[^=]+)?\s*(?:\+?=)\s*[\[(]([\s\S]*?)[\])]/gm;
	for (const block of src.matchAll(blockRe)) {
		for (const item of block[1].matchAll(/["']([A-Za-z_]\w*)["']/g)) {
			const name = item[1];
			if (out.has(name)) continue;
			const escaped = escapeRegex(name);
			const kind = new RegExp(`^class\\s+${escaped}\\b`, "m").test(src)
				? "type"
				: new RegExp(`^(?:async\\s+)?def\\s+${escaped}\\b`, "m").test(src)
					? "func"
					: "value";
			out.set(name, kind);
		}
	}
	return out;
}

function diffSymbolMaps(
	lang: "go" | "ts" | "python",
	norm: string,
	qualifierPrefix: string,
	baseMap: Map<string, "func" | "type" | "value">,
	curMap: Map<string, "func" | "type" | "value">,
): NewExportedSymbol[] {
	const unitDir = posix.dirname(norm);
	const added: NewExportedSymbol[] = [];
	for (const [name, kind] of curMap) {
		if (baseMap.has(name)) continue;
		added.push({
			lang,
			file: norm,
			unitDir,
			name,
			qualified: `${qualifierPrefix}${name}`,
			kind,
		});
	}
	return added;
}

/** Extracts newly exported symbols added in curSrc relative to baseSrc for Go, TS/JS, and Python. */
export function extractNewExportsForFile(relPath: string, baseSrc: string, curSrc: string): NewExportedSymbol[] {
	if (!isProdOverExportCandidate(relPath)) return [];
	const norm = normalizeRelPath(relPath);
	if (norm.endsWith(".go")) {
		const pkgMatch = /^package\s+([A-Za-z_]\w*)/m.exec(curSrc);
		if (!pkgMatch || pkgMatch[1] === "main") return [];
		return diffSymbolMaps("go", norm, `${pkgMatch[1]}.`, extractGoExports(baseSrc), extractGoExports(curSrc));
	}
	if (TS_EXT_RE.test(norm)) {
		return diffSymbolMaps(
			"ts",
			norm,
			`${norm}#`,
			collectPatternExports(baseSrc, TS_EXPORT_PATTERNS),
			collectPatternExports(curSrc, TS_EXPORT_PATTERNS),
		);
	}
	if (norm.endsWith(".py")) {
		return diffSymbolMaps("python", norm, `${norm}#`, extractPyAllExports(baseSrc), extractPyAllExports(curSrc));
	}
	return [];
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isOutsideExportScope(sym: NewExportedSymbol, candidateRel: string): boolean {
	const norm = normalizeRelPath(candidateRel);
	// Go exports cross package directories (unitDir), whereas TS/JS and Python exports cross file/module boundaries.
	if (sym.lang === "go") return posix.dirname(norm) !== sym.unitDir;
	return norm !== sym.file;
}

/** Reports whether sym is referenced outside its package (Go) or file/module (TS/JS, Python). */
export function hasSymbolReferenceInFiles(
	sym: NewExportedSymbol,
	externalFileSources: ReadonlyArray<{ relPath: string; src: string }>,
): boolean {
	const wordRe = new RegExp(`\\b${escapeRegex(sym.name)}\\b`);
	const commentRe = sym.lang === "python" ? /(?:^|\s)#.*$/gm : /(?:^|\s)\/\/.*$/gm;
	for (const entry of externalFileSources) {
		if (!isOutsideExportScope(sym, entry.relPath)) continue;
		if (wordRe.test(entry.src.replace(commentRe, ""))) return true;
	}
	return false;
}

function extractGoInternalImports(src: string, modPath: string): Set<string> {
	const imps = new Set<string>();
	const prefix = `${modPath}/`;
	for (const block of src.matchAll(/\bimport\s*\(([\s\S]*?)\)/g)) {
		for (const m of block[1].matchAll(/"([^"\s]+)"/g)) {
			if (m[1].startsWith(prefix)) imps.add(m[1]);
		}
	}
	for (const m of src.matchAll(/^import\s+(?:[A-Za-z_.]\w*\s+)?"([^"\s]+)"/gm)) {
		if (m[1].startsWith(prefix)) imps.add(m[1]);
	}
	return imps;
}

function extractTsInternalImports(src: string, dir: string): Set<string> {
	const imps = new Set<string>();
	const patterns = [
		/\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](\.\.?\/[^"']+)["']/g,
		/\brequire\s*\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g,
		/\bimport\s*\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g,
	];
	for (const re of patterns) {
		for (const m of src.matchAll(re)) {
			const resolved = posix.normalize(posix.join(dir, m[1]));
			if (posix.dirname(resolved) !== dir) imps.add(resolved);
		}
	}
	return imps;
}

function isKnownRepoTopDir(topSeg: string, opts: InternalImportOptions): boolean {
	if (opts.repoDirs && opts.repoDirs.has(topSeg)) return true;
	if (opts.repoRoot) return existsSync(join(opts.repoRoot, topSeg));
	return false;
}

function extractPyInternalImports(src: string, dir: string, opts: InternalImportOptions): Set<string> {
	const imps = new Set<string>();
	for (const m of src.matchAll(/^\s*from\s+(\.{2,}[A-Za-z0-9_.]*)\s+import\b/gm)) {
		imps.add(m[1]);
	}
	for (const m of src.matchAll(/^\s*from\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)\s+import\b/gm)) {
		const mod = m[1];
		const topSeg = mod.split(".", 1)[0];
		if (!isKnownRepoTopDir(topSeg, opts)) continue;
		const modDir = mod.split(".").slice(0, -1).join("/");
		if (modDir !== dir) imps.add(mod);
	}
	return imps;
}

function normalizeBashSourceTarget(raw: string): string | null {
	const stripped = raw
		.replace(/^\$\{?(?:SCRIPT_DIR|DIR|BASE_DIR|HERE)\}?\//, "./")
		.replace(/^\$\(dirname\s+["']?\$0["']?\)\//, "./");
	if (!stripped || stripped.startsWith("/") || stripped.includes("$")) return null;
	return stripped;
}

function extractBashInternalImports(src: string, dir: string): Set<string> {
	const imps = new Set<string>();
	const re = /^\s*(?:source|\.)\s+(?:"([^"]+)"|'([^']+)'|([^\s;#&|]+))/gm;
	for (const m of src.matchAll(re)) {
		const raw = m[1] ?? m[2] ?? m[3] ?? "";
		const target = normalizeBashSourceTarget(raw);
		if (!target) continue;
		const resolved = posix.normalize(posix.join(dir, target));
		if (posix.dirname(resolved) !== dir) imps.add(resolved);
	}
	return imps;
}

function isBashFile(norm: string, src: string): boolean {
	const firstLine = src.slice(0, 256).split(/\r?\n/, 1)[0] ?? "";
	if (ZSH_SHEBANG_RE.test(firstLine)) return false;
	if (BASH_EXT_RE.test(norm)) return true;
	return !posix.basename(norm).includes(".") && SHELL_SHEBANG_RE.test(firstLine);
}

function extractInternalImports(norm: string, src: string, opts: InternalImportOptions): Set<string> {
	const dir = posix.dirname(norm);
	if (norm.endsWith(".go")) return opts.goModPath ? extractGoInternalImports(src, opts.goModPath) : new Set();
	if (TS_EXT_RE.test(norm)) return extractTsInternalImports(src, dir);
	if (norm.endsWith(".py")) return extractPyInternalImports(src, dir, opts);
	if (isBashFile(norm, src)) return extractBashInternalImports(src, dir);
	return new Set();
}

/** Returns newly added cross-directory internal imports in curSrc relative to baseSrc. */
export function diffInternalImportsForFile(
	relPath: string,
	baseSrc: string,
	curSrc: string,
	opts: InternalImportOptions = {},
): string[] {
	const norm = normalizeRelPath(relPath);
	const baseImps = extractInternalImports(norm, baseSrc, opts);
	const curImps = extractInternalImports(norm, curSrc, opts);
	const added: string[] = [];
	for (const imp of curImps) {
		if (!baseImps.has(imp)) added.push(`${norm}: ${imp}`);
	}
	return added;
}
