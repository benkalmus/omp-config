import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type SnapshotSource =
	| { kind: "rev"; rev: string }
	| { kind: "index" }
	| { kind: "worktree" };

export interface UnitSnapshotSpec {
	relDir: string;
	extensions: string[];
	shallow: boolean;
	ignoreSegments: string[];
	includeBasenames?: string[];
	linkDirs?: string[];
}

export interface SnapshotResult {
	root: string;
	cleanup: () => void;
}

export function canonicalize(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

export async function resolveGitRoot(pi: ExtensionAPI, dir: string): Promise<string | null> {
	const res = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd: dir }).catch(() => null);
	if (!res || res.code !== 0 || !res.stdout.trim()) return null;
	return res.stdout.trim();
}

export async function snapshotUnits(
	pi: ExtensionAPI,
	repoRoot: string,
	source: SnapshotSource,
	specs: UnitSnapshotSpec[],
): Promise<SnapshotResult> {
	if (source.kind === "rev") {
		await verifyRev(pi, repoRoot, source.rev);
	}

	const root = mkdtempSync(join(tmpdir(), `quality-${source.kind}-`));
	function cleanup(): void {
		rmSync(root, { recursive: true, force: true });
	}
	try {
		for (const spec of specs) {
			await snapshotSpec(pi, repoRoot, source, spec, root);
		}
		return { root, cleanup };
	} catch (err) {
		cleanup();
		throw err;
	}
}

type GitSource = SnapshotSource;

interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

function execError(err: unknown): ExecResult {
	return { code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
}

async function verifyRev(pi: ExtensionAPI, repoRoot: string, rev: string): Promise<void> {
	const verified = await pi
		.exec("git", ["rev-parse", "--verify", `${rev}^{commit}`], { cwd: repoRoot })
		.catch(execError);
	if (verified.code !== 0) {
		throw new Error(`invalid base revision "${rev}"`);
	}
}

async function snapshotSpec(
	pi: ExtensionAPI,
	repoRoot: string,
	source: GitSource,
	spec: UnitSnapshotSpec,
	root: string,
): Promise<void> {
	const unitDir = join(root, ...spec.relDir.split("/"));
	mkdirSync(unitDir, { recursive: true });
	const files =
		source.kind === "rev"
			? await listRevFiles(pi, repoRoot, source.rev, spec)
			: source.kind === "index"
				? await listIndexFiles(pi, repoRoot, spec)
				: await listWorktreeFiles(pi, repoRoot, spec);
	for (const file of files) {
		await writeSnapshotFile(pi, repoRoot, source, root, file.repoRel);
	}
	linkSpecDirs(repoRoot, spec, unitDir);
}

async function writeSnapshotFile(
	pi: ExtensionAPI,
	repoRoot: string,
	source: GitSource,
	root: string,
	repoRel: string,
): Promise<void> {
	let content: string;
	if (source.kind === "worktree") {
		const src = join(repoRoot, ...repoRel.split("/"));
		if (!existsSync(src)) return;
		content = readFileSync(src, "utf8");
	} else {
		content = await readGitFile(pi, repoRoot, source, repoRel);
	}
	const dst = join(root, ...repoRel.split("/"));
	mkdirSync(join(dst, ".."), { recursive: true });
	writeFileSync(dst, content, "utf8");
}

function linkSpecDirs(repoRoot: string, spec: UnitSnapshotSpec, unitDir: string): void {
	const specPrefix = spec.relDir === "." ? [] : spec.relDir.split("/");
	for (const linkDir of spec.linkDirs ?? []) {
		const src = join(repoRoot, ...specPrefix, ...linkDir.split("/"));
		if (!existsSync(src)) continue;
		const dst = join(unitDir, ...linkDir.split("/"));
		mkdirSync(dirname(dst), { recursive: true });
		symlinkSync(src, dst, "dir");
	}
}

interface SnapshotFile {
	repoRel: string;
}

async function listRevFiles(
	pi: ExtensionAPI,
	repoRoot: string,
	rev: string,
	spec: UnitSnapshotSpec,
): Promise<SnapshotFile[]> {
	const treeSpec = spec.relDir === "." ? rev : `${rev}:${spec.relDir}`;
	const args = ["ls-tree", "--name-only"];
	if (!spec.shallow) args.push("-r");
	args.push(treeSpec);
	const res = await pi
		.exec("git", args, { cwd: repoRoot })
		.catch(execError);
	if (res.code !== 0) return [];
	return parseRevFiles(res.stdout, spec);
}

function parseRevFiles(stdout: string, spec: UnitSnapshotSpec): SnapshotFile[] {
	const files: SnapshotFile[] = [];
	for (const raw of stdout.split("\n")) {
		const relInUnit = raw.trim();
		if (!relInUnit) continue;
		if (!matchesSpec(relInUnit, spec)) continue;
		const repoRel = spec.relDir === "." ? relInUnit : `${spec.relDir}/${relInUnit}`;
		files.push({ repoRel });
	}
	return files;
}

async function listIndexFiles(
	pi: ExtensionAPI,
	repoRoot: string,
	spec: UnitSnapshotSpec,
): Promise<SnapshotFile[]> {
	const args = ["ls-files", "--cached"];
	if (spec.relDir !== ".") args.push("--", spec.relDir);
	const res = await pi
		.exec("git", args, { cwd: repoRoot })
		.catch(execError);
	if (res.code !== 0) {
		throw new Error(`git ls-files failed: ${res.stderr?.trim() || res.stdout.trim() || `exit code ${res.code}`}`);
	}
	return parseIndexFiles(res.stdout, spec);
}

async function listWorktreeFiles(
	pi: ExtensionAPI,
	repoRoot: string,
	spec: UnitSnapshotSpec,
): Promise<SnapshotFile[]> {
	const args = ["ls-files", "--cached", "--others", "--exclude-standard"];
	if (spec.relDir !== ".") args.push("--", spec.relDir);
	const res = await pi
		.exec("git", args, { cwd: repoRoot })
		.catch(execError);
	if (res.code !== 0) {
		throw new Error(`git ls-files failed: ${res.stderr?.trim() || res.stdout.trim() || `exit code ${res.code}`}`);
	}
	return parseIndexFiles(res.stdout, spec);
}

function parseIndexFiles(stdout: string, spec: UnitSnapshotSpec): SnapshotFile[] {
	const prefix = spec.relDir === "." ? "" : `${spec.relDir}/`;
	const files: SnapshotFile[] = [];
	for (const raw of stdout.split("\n")) {
		const repoRel = raw.trim();
		if (!repoRel) continue;
		if (prefix && !repoRel.startsWith(prefix)) continue;
		const localRel = prefix ? repoRel.slice(prefix.length) : repoRel;
		if (!matchesSpec(localRel, spec)) continue;
		files.push({ repoRel });
	}
	return files;
}

function matchesSpec(relInUnit: string, spec: UnitSnapshotSpec): boolean {
	const base = relInUnit.split("/").pop() ?? "";
	const segments = relInUnit.split("/");
	const ignored = includesSegment(segments, spec.ignoreSegments);
	if (spec.includeBasenames?.includes(base)) return !ignored;
	if (spec.shallow && relInUnit.includes("/")) return false;
	if (!extensionMatches(relInUnit, spec.extensions)) return false;
	return !ignored;
}

function includesSegment(segments: string[], ignored: string[]): boolean {
	for (const seg of segments) {
		if (ignored.includes(seg)) return true;
	}
	return false;
}

function extensionMatches(relInUnit: string, extensions: string[]): boolean {
	for (const ext of extensions) {
		if (relInUnit.endsWith(ext)) return true;
	}
	return false;
}

async function readGitFile(
	pi: ExtensionAPI,
	repoRoot: string,
	source: Extract<SnapshotSource, { kind: "rev" } | { kind: "index" }>,
	repoRel: string,
): Promise<string> {
	const objectSpec = source.kind === "rev" ? `${source.rev}:${repoRel}` : `:${repoRel}`;
	const res = await pi
		.exec("git", ["show", objectSpec], { cwd: repoRoot })
		.catch(execError);
	if (res.code !== 0) {
		throw new Error(`git show ${objectSpec} failed: ${res.stderr?.trim() || `exit code ${res.code}`}`);
	}
	return res.stdout;
}
