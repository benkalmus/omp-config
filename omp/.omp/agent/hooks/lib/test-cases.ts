import { createHash } from "node:crypto";

export interface TestCaseEntry {
	name: string;
	bodyHash: string;
}

export interface TestCaseDiff {
	removed: string[];
	edited: string[];
	signature: string;
}

function hashBody(text: string): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function skipComment(src: string, i: number): number {
	const two = src.slice(i, i + 2);
	if (two === "//") {
		const nl = src.indexOf("\n", i + 2);
		return nl === -1 ? src.length : nl;
	}
	if (two === "/*") {
		const end = src.indexOf("*/", i + 2);
		return end === -1 ? src.length : end + 1;
	}
	return -1;
}

function sliceBalancedBlock(src: string, openIdx: number, openCh: string, closeCh: string): string {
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
		const commentEnd = skipComment(src, i);
		if (commentEnd >= 0) {
			i = commentEnd;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			quote = ch;
			continue;
		}
		if (ch === openCh) depth += 1;
		else if (ch === closeCh) {
			depth -= 1;
			if (depth === 0) return src.slice(openIdx, i + 1);
		}
	}
	return src.slice(openIdx);
}

function extractGoTestCases(src: string): TestCaseEntry[] {
	const entries: TestCaseEntry[] = [];
	const add = (name: string, body: string) => {
		if (name) entries.push({ name, bodyHash: hashBody(body) });
	};

	for (const m of src.matchAll(/^func\s+(Test\w+)\s*\([^)]*\)\s*\{/gm)) {
		const openIdx = (m.index ?? 0) + m[0].length - 1;
		add(m[1], sliceBalancedBlock(src, openIdx, "{", "}"));
	}
	for (const m of src.matchAll(/\bt\.Run\(\s*["`]([^"`]+)["`]\s*,/g)) {
		const braceIdx = src.indexOf("{", (m.index ?? 0) + m[0].length);
		add(m[1], braceIdx >= 0 ? sliceBalancedBlock(src, braceIdx, "{", "}") : m[0]);
	}
	// Table-driven test struct rows with `name: "..."` (Go's standard table style).
	for (const m of src.matchAll(/\{\s*\n?\s*name\s*:\s*["`]([^"`]+)["`]/g)) {
		add(m[1], sliceBalancedBlock(src, m.index ?? 0, "{", "}"));
	}
	return entries;
}

function parenDelta(line: string): number {
	let delta = 0;
	for (const ch of line) {
		if (ch === "(") delta += 1;
		else if (ch === ")") delta -= 1;
	}
	return delta;
}

function extractPythonIndentBlock(lines: string[], startLine: number): string {
	const header = lines[startLine] ?? "";
	const baseIndent = header.length - header.trimStart().length;
	const out = [header];
	let parenDepth = parenDelta(header);
	let inSignature = parenDepth > 0 || !header.trimEnd().endsWith(":");
	for (let i = startLine + 1; i < lines.length; i += 1) {
		const line = lines[i];
		if (inSignature) {
			out.push(line);
			parenDepth += parenDelta(line);
			if (parenDepth <= 0 && line.trimEnd().endsWith(":")) inSignature = false;
			continue;
		}
		if (line.trim() === "") {
			out.push(line);
			continue;
		}
		if (line.length - line.trimStart().length <= baseIndent) break;
		out.push(line);
	}
	return out.join("\n");
}

function extractPythonTestCases(src: string): TestCaseEntry[] {
	const entries: TestCaseEntry[] = [];
	const add = (name: string, body: string) => {
		if (name) entries.push({ name, bodyHash: hashBody(body) });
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
	for (const m of src.matchAll(/\b(?:test|it)\s*\(\s*(["'`])((?:\\.|(?!\1).)+)\1\s*,/g)) {
		const name = m[2];
		if (!name) continue;
		const openParen = src.indexOf("(", m.index ?? 0);
		entries.push({
			name,
			bodyHash: hashBody(openParen >= 0 ? sliceBalancedBlock(src, openParen, "(", ")") : m[0]),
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

function groupHashes(entries: TestCaseEntry[]): Map<string, string[]> {
	const map = new Map<string, string[]>();
	for (const entry of entries) {
		const list = map.get(entry.name);
		if (list) list.push(entry.bodyHash);
		else map.set(entry.name, [entry.bodyHash]);
	}
	return map;
}

export function diffTestCases(before: TestCaseEntry[], after: TestCaseEntry[]): TestCaseDiff {
	const beforeByName = groupHashes(before);
	const afterByName = groupHashes(after);
	const removed: string[] = [];
	const edited: string[] = [];
	const sigParts: string[] = [];
	for (const [name, bHashes] of beforeByName) {
		const aPool = [...(afterByName.get(name) ?? [])];
		const unmatchedBefore: string[] = [];
		for (const h of bHashes) {
			const idx = aPool.indexOf(h);
			if (idx >= 0) aPool.splice(idx, 1);
			else unmatchedBefore.push(h);
		}
		if (unmatchedBefore.length === 0) continue;
		const editedCount = Math.min(unmatchedBefore.length, aPool.length);
		const removedCount = unmatchedBefore.length - editedCount;
		if (removedCount > 0) removed.push(name);
		if (editedCount > 0) edited.push(name);
		sigParts.push(`${name}:${unmatchedBefore.sort().join("+")}->${aPool.sort().join("+")}`);
	}
	return {
		removed: removed.sort(),
		edited: edited.sort(),
		signature: sigParts.sort().join("|"),
	};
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
