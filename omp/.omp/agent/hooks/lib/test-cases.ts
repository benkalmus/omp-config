import { createHash } from "node:crypto";

export interface TestCaseEntry {
	name: string;
	bodyHash: string;
}

export interface TestCaseDiff {
	removed: string[];
	edited: string[];
}

function hashBody(text: string): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function sliceBraceBlock(src: string, openIdx: number): string {
	let depth = 0;
	let quote: string | null = null;
	for (let i = openIdx; i < src.length; i += 1) {
		const ch = src[i];
		if (quote) {
			if (ch === "\\" && quote !== "`") {
				i += 1;
				continue;
			}
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			quote = ch;
			continue;
		}
		if (ch === "{") depth += 1;
		else if (ch === "}") {
			depth -= 1;
			if (depth === 0) return src.slice(openIdx, i + 1);
		}
	}
	return src.slice(openIdx);
}

function extractGoTestCases(src: string): TestCaseEntry[] {
	const entries: TestCaseEntry[] = [];
	const seen = new Set<string>();
	const add = (name: string, body: string) => {
		if (!name || seen.has(name)) return;
		seen.add(name);
		entries.push({ name, bodyHash: hashBody(body) });
	};

	for (const m of src.matchAll(/^func\s+(Test\w+)\s*\([^)]*\)\s*\{/gm)) {
		const openIdx = (m.index ?? 0) + m[0].length - 1;
		add(m[1], sliceBraceBlock(src, openIdx));
	}
	for (const m of src.matchAll(/\bt\.Run\(\s*["`]([^"`]+)["`]\s*,/g)) {
		const braceIdx = src.indexOf("{", (m.index ?? 0) + m[0].length);
		add(m[1], braceIdx >= 0 ? sliceBraceBlock(src, braceIdx) : m[0]);
	}
	// Table-driven test struct rows with `name: "..."` (Go's standard table style).
	for (const m of src.matchAll(/\{\s*\n?\s*name\s*:\s*["`]([^"`]+)["`]/g)) {
		add(m[1], sliceBraceBlock(src, m.index ?? 0));
	}
	return entries;
}

function extractPythonIndentBlock(lines: string[], startLine: number): string {
	const header = lines[startLine] ?? "";
	const baseIndent = header.length - header.trimStart().length;
	const out = [header];
	for (let i = startLine + 1; i < lines.length; i += 1) {
		const line = lines[i];
		if (line.trim() === "") {
			out.push(line);
			continue;
		}
		const indent = line.length - line.trimStart().length;
		if (indent <= baseIndent) break;
		out.push(line);
	}
	return out.join("\n");
}

function extractPythonTestCases(src: string): TestCaseEntry[] {
	const entries: TestCaseEntry[] = [];
	const seen = new Set<string>();
	const add = (name: string, body: string) => {
		if (!name || seen.has(name)) return;
		seen.add(name);
		entries.push({ name, bodyHash: hashBody(body) });
	};
	const lines = src.split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const m = /^\s*(?:async\s+)?def\s+(test_\w+)\s*\(/.exec(lines[i]);
		if (m) add(m[1], extractPythonIndentBlock(lines, i));
	}
	for (const m of src.matchAll(/ids\s*=\s*\[([^\]]+)\]/g)) {
		for (const idMatch of m[1].matchAll(/["']([^"']+)["']/g)) {
			add(`param:${idMatch[1]}`, m[0]);
		}
	}
	return entries;
}

function extractTsTestCases(src: string): TestCaseEntry[] {
	const entries: TestCaseEntry[] = [];
	const seen = new Set<string>();
	for (const m of src.matchAll(/\b(?:test|it)\s*\(\s*["'`]([^"'`]+)["'`]\s*,/g)) {
		const name = m[1];
		if (!name || seen.has(name)) continue;
		seen.add(name);
		const braceIdx = src.indexOf("{", (m.index ?? 0) + m[0].length);
		entries.push({
			name,
			bodyHash: hashBody(braceIdx >= 0 ? sliceBraceBlock(src, braceIdx) : m[0]),
		});
	}
	return entries;
}

export function extractTestCases(filePath: string, src: string): TestCaseEntry[] {
	if (filePath.endsWith("_test.go")) return extractGoTestCases(src);
	if (filePath.endsWith(".py")) return extractPythonTestCases(src);
	if (/\.(?:[cm]?[jt]sx?)$/.test(filePath)) return extractTsTestCases(src);
	return [];
}

export function diffTestCases(before: TestCaseEntry[], after: TestCaseEntry[]): TestCaseDiff {
	const afterMap = new Map<string, Set<string>>();
	for (const entry of after) {
		let hashes = afterMap.get(entry.name);
		if (!hashes) {
			hashes = new Set();
			afterMap.set(entry.name, hashes);
		}
		hashes.add(entry.bodyHash);
	}
	const removed: string[] = [];
	const edited: string[] = [];
	const seenRemoved = new Set<string>();
	const seenEdited = new Set<string>();
	for (const entry of before) {
		const hashes = afterMap.get(entry.name);
		if (!hashes) {
			if (!seenRemoved.has(entry.name)) {
				seenRemoved.add(entry.name);
				removed.push(entry.name);
			}
			continue;
		}
		if (!hashes.has(entry.bodyHash) && !seenEdited.has(entry.name)) {
			seenEdited.add(entry.name);
			edited.push(entry.name);
		}
	}
	return { removed: removed.sort(), edited: edited.sort() };
}

export function formatTestCaseDiff(diff: TestCaseDiff): string | null {
	const parts: string[] = [];
	if (diff.removed.length > 0) {
		const list = diff.removed.slice(0, 6).join(", ") + (diff.removed.length > 6 ? ` (+${diff.removed.length - 6} more)` : "");
		parts.push(`removed (${diff.removed.length}): ${list}`);
	}
	if (diff.edited.length > 0) {
		const list = diff.edited.slice(0, 6).join(", ") + (diff.edited.length > 6 ? ` (+${diff.edited.length - 6} more)` : "");
		parts.push(`edited (${diff.edited.length}): ${list}`);
	}
	return parts.length > 0 ? parts.join("; ") : null;
}
