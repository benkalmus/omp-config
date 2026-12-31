import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isHandledPath } from "./adapters.ts";
import type { GateFinding } from "./quality.ts";

const CONFIG_EXTENSIONS = [
	".sh",
	".bash",
	".zsh",
	".yml",
	".yaml",
	".json",
	".toml",
	".ini",
	".conf",
	".service",
	".env.example",
];
const SKIP_PATH_RE = /(?:^|\/)(?:test|tests|testdata|experiments)\//;
const HUNK_START_RE = /^@@ -\d+(?:,\d+)? \+(\d+)/;
const TILDE_PATH_RE = /(?:^|[\s=:"'`])(~\/[A-Za-z0-9._][^\s"'`<>|*?${}]*)/g;
const UNIX_USER_PATH_RE = /(?:^|[\s=:"'`])(\/(?:Users|home)\/([A-Za-z0-9._-]+)\/[^\s"'`<>|*?${}]+)/g;
const WIN_USER_PATH_RE = /(?:^|[\s=:"'`])([A-Za-z]:\\{1,2}Users\\{1,2}[A-Za-z0-9._-]+\\{1,2}[^\s"'`<>|*?${}]+)/;
const MAC_PRIVATE_PATH_RE = /(?:^|[\s=:"'`])(\/private\/(?:var\/folders|tmp)\/[^\s"'`<>|*?${}]+)/;

interface HardcodedPathHit {
	file: string;
	line: number;
	path: string;
}

function isConfigOrScriptFile(rel: string): boolean {
	if (SKIP_PATH_RE.test(rel) || rel.endsWith(".md")) return false;
	const slash = rel.lastIndexOf("/");
	const base = slash >= 0 ? rel.slice(slash + 1) : rel;
	if (base === "Makefile" || base === "Dockerfile" || base.startsWith("Dockerfile.")) return true;
	return CONFIG_EXTENSIONS.some(ext => base.endsWith(ext));
}

function isCommentOnlyLine(line: string): boolean {
	const trimmed = line.trim();
	return !trimmed || trimmed.startsWith("#") || trimmed.startsWith("//");
}

function findTildePath(text: string): string | null {
	for (const match of text.matchAll(TILDE_PATH_RE)) {
		const hit = match[1];
		const rest = hit.slice(2);
		if (rest !== "..." && /[^.]/.test(rest)) return hit;
	}
	return null;
}

function findUserHomePath(text: string): string | null {
	for (const match of text.matchAll(UNIX_USER_PATH_RE)) {
		if (match[2] !== "linuxbrew") return match[1];
	}
	const win = WIN_USER_PATH_RE.exec(text);
	if (win) return win[1];
	const mac = MAC_PRIVATE_PATH_RE.exec(text);
	return mac ? mac[1] : null;
}

export function findHardcodedPathInText(text: string): string | null {
	return findTildePath(text) ?? findUserHomePath(text);
}

function checkAddedDiffLine(curFile: string, curLine: number, raw: string, hits: HardcodedPathHit[]): number {
	if (raw.startsWith(" ")) return curLine + 1;
	if (!raw.startsWith("+") || raw.startsWith("+++ ")) return curLine;
	const content = raw.slice(1);
	if (!isCommentOnlyLine(content)) {
		const hit = findHardcodedPathInText(content);
		if (hit) hits.push({ file: curFile, line: Math.max(1, curLine), path: hit });
	}
	return curLine + 1;
}

function scanDiffForHardcodedPaths(diffText: string): { hits: HardcodedPathHit[]; seenFiles: Set<string> } {
	const hits: HardcodedPathHit[] = [];
	const seenFiles = new Set<string>();
	let curFile = "";
	let curLine = 0;
	for (const raw of diffText.split("\n")) {
		if (raw.startsWith("+++ b/")) {
			curFile = raw.slice(6).trim();
			curLine = 0;
			seenFiles.add(curFile);
			continue;
		}
		if (!curFile) continue;
		if (raw.startsWith("@@ ")) {
			const m = HUNK_START_RE.exec(raw);
			curLine = m ? Number(m[1]) : 0;
			continue;
		}
		curLine = checkAddedDiffLine(curFile, curLine, raw, hits);
	}
	return { hits, seenFiles };
}

function scanFileForHardcodedPaths(repoRoot: string, rel: string): HardcodedPathHit[] {
	const abs = join(repoRoot, ...rel.split("/"));
	if (!existsSync(abs)) return [];
	const hits: HardcodedPathHit[] = [];
	const lines = readFileSync(abs, "utf8").split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		if (isCommentOnlyLine(lines[i])) continue;
		const hit = findHardcodedPathInText(lines[i]);
		if (hit) hits.push({ file: rel, line: i + 1, path: hit });
	}
	return hits;
}

function toHardcodedPathFinding(hit: HardcodedPathHit): GateFinding {
	const dir = dirname(hit.file);
	const pkg = dir === "." ? "." : dir;
	const detail = `hardcoded non-portable path ${JSON.stringify(hit.path)}; use $HOME, os.UserHomeDir()/Path.home()/os.homedir(), config/env vars, or a relative path`;
	return {
		pkg,
		severity: "universal",
		category: "rule",
		message: `[90%] no-hardcoded-path: ${hit.file}:${hit.line} ${detail}`,
		details: [`${hit.file}:${hit.line} [90%] no-hardcoded-path: ${detail}`],
	};
}

function isUnhandledConfigFile(repoRoot: string, rel: string): boolean {
	if (!isConfigOrScriptFile(rel)) return false;
	const abs = join(repoRoot, ...rel.split("/"));
	return !isHandledPath(existsSync(abs) ? abs : rel);
}

export async function collectStagedConfigHardcodedPaths(
	pi: ExtensionAPI,
	scope: { repoRoot: string; baseRev: string; source: "index" | "worktree" },
	files: string[],
): Promise<GateFinding[]> {
	const targets = files.filter(rel => isUnhandledConfigFile(scope.repoRoot, rel));
	if (targets.length === 0) return [];
	const diffArgs =
		scope.source === "index"
			? ["diff", "--cached", "-U0", scope.baseRev, "--", ...targets]
			: ["diff", "-U0", scope.baseRev, "--", ...targets];
	const res = await pi
		.exec("git", diffArgs, { cwd: scope.repoRoot })
		.catch(() => ({ code: 1, stdout: "", stderr: "" }));
	const { hits, seenFiles } = res.code === 0 && res.stdout ? scanDiffForHardcodedPaths(res.stdout) : { hits: [], seenFiles: new Set<string>() };
	if (scope.source === "worktree") {
		for (const rel of targets) {
			if (!seenFiles.has(rel)) hits.push(...scanFileForHardcodedPaths(scope.repoRoot, rel));
		}
	}
	return hits.map(toHardcodedPathFinding);
}
