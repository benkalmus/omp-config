import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { boundedDeadlineTimeout, remainingDeadlineMs, type SnapshotSettings } from "./adapters.ts";
import { isExecTimeout } from "./index-compile.ts";

const SNAPSHOT_CONCURRENCY = 16;
const SNAPSHOT_GIT_CAP_MS = 10_000;

export type SnapshotSource =
	| { kind: "rev"; rev: string }
	| { kind: "index" }
	| { kind: "worktree" };

export type UnitSnapshotSpec = SnapshotSettings & {
	relDir: string;
};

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
	if (!dir || !existsSync(dir)) return null;
	const res = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd: dir }).catch(() => null);
	if (!res || res.code !== 0 || !res.stdout.trim()) return null;
	return res.stdout.trim();
}

export async function snapshotUnits(
	pi: ExtensionAPI,
	repoRoot: string,
	source: SnapshotSource,
	specs: UnitSnapshotSpec[],
	deadlineMs?: number,
): Promise<SnapshotResult> {
	if (source.kind === "rev") {
		await verifyRev(pi, repoRoot, source.rev, deadlineMs);
	}

	const root = mkdtempSync(join(tmpdir(), `quality-${source.kind}-`));
	function cleanup(): void {
		rmSync(root, { recursive: true, force: true });
	}
	try {
		const repoRels = await collectSnapshotPaths(pi, repoRoot, source, specs, root, deadlineMs);
		await writeSnapshotFiles(pi, repoRoot, source, root, repoRels, deadlineMs);
		for (const spec of specs) {
			linkSpecDirs(repoRoot, spec, join(root, ...spec.relDir.split("/")));
		}
		return { root, cleanup };
	} catch (err) {
		cleanup();
		throw err;
	}
}

interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

function execError(err: unknown): ExecResult {
	return { code: -1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
}

async function execSnapshotGit(
	pi: ExtensionAPI,
	repoRoot: string,
	args: string[],
	deadlineMs?: number,
): Promise<ExecResult> {
	const remaining = remainingDeadlineMs(deadlineMs);
	if (remaining !== undefined && remaining <= 250) {
		throw new Error("snapshot timed out (commit gate deadline reached)");
	}
	const timeout = deadlineMs === undefined ? 0 : boundedDeadlineTimeout(deadlineMs, SNAPSHOT_GIT_CAP_MS);
	const opts = deadlineMs === undefined ? { cwd: repoRoot } : { cwd: repoRoot, timeout };
	const startedAt = Date.now();
	const res = await pi.exec("git", args, opts).catch(execError);
	if (res.code === 0) return res;
	if (isExecTimeout(res.code, res.stderr, Date.now() - startedAt, timeout)) {
		throw new Error("snapshot timed out (commit gate deadline reached)");
	}
	return res;
}

async function verifyRev(pi: ExtensionAPI, repoRoot: string, rev: string, deadlineMs?: number): Promise<void> {
	const verified = await execSnapshotGit(pi, repoRoot, ["rev-parse", "--verify", `${rev}^{commit}`], deadlineMs);
	if (verified.code !== 0) {
		throw new Error(`invalid base revision "${rev}"`);
	}
}

async function collectSnapshotPaths(
	pi: ExtensionAPI,
	repoRoot: string,
	source: SnapshotSource,
	specs: UnitSnapshotSpec[],
	root: string,
	deadlineMs?: number,
): Promise<string[]> {
	const seen = new Set<string>();
	for (const spec of specs) {
		mkdirSync(join(root, ...spec.relDir.split("/")), { recursive: true });
		const files =
			source.kind === "rev"
				? await listRevFiles(pi, repoRoot, source.rev, spec, deadlineMs)
				: await listFiles(
						pi,
						repoRoot,
						source.kind === "index" ? ["--cached"] : ["--cached", "--others", "--exclude-standard"],
						spec,
						deadlineMs,
					);
		for (const file of files) seen.add(file.repoRel);
	}
	return [...seen];
}

async function writeSnapshotFiles(
	pi: ExtensionAPI,
	repoRoot: string,
	source: SnapshotSource,
	root: string,
	repoRels: string[],
	deadlineMs?: number,
): Promise<void> {
	if (repoRels.length === 0) return;
	let nextIndex = 0;
	const workers = Math.min(SNAPSHOT_CONCURRENCY, repoRels.length);
	async function worker(): Promise<void> {
		while (nextIndex < repoRels.length) {
			const repoRel = repoRels[nextIndex++];
			await writeSnapshotFile(pi, repoRoot, source, root, repoRel, deadlineMs);
		}
	}
	await Promise.all(Array.from({ length: workers }, () => worker()));
}

async function writeSnapshotFile(
	pi: ExtensionAPI,
	repoRoot: string,
	source: SnapshotSource,
	root: string,
	repoRel: string,
	deadlineMs?: number,
): Promise<void> {
	let content: string;
	if (source.kind === "worktree") {
		const src = join(repoRoot, ...repoRel.split("/"));
		if (!existsSync(src)) return;
		content = readFileSync(src, "utf8");
	} else {
		content = await readGitFile(pi, repoRoot, source, repoRel, deadlineMs);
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
		if (existsSync(dst)) continue;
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
	deadlineMs?: number,
): Promise<SnapshotFile[]> {
	const treeSpec = spec.relDir === "." ? rev : `${rev}:${spec.relDir}`;
	const args = ["ls-tree", "--name-only"];
	if (!spec.shallow) args.push("-r");
	args.push(treeSpec);
	const res = await execSnapshotGit(pi, repoRoot, args, deadlineMs);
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

async function listFiles(
	pi: ExtensionAPI,
	repoRoot: string,
	selectors: string[],
	spec: UnitSnapshotSpec,
	deadlineMs?: number,
): Promise<SnapshotFile[]> {
	const args = ["ls-files", ...selectors];
	if (spec.relDir !== ".") args.push("--", spec.relDir);
	const res = await execSnapshotGit(pi, repoRoot, args, deadlineMs);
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
	deadlineMs?: number,
): Promise<string> {
	const objectSpec = source.kind === "rev" ? `${source.rev}:${repoRel}` : `:${repoRel}`;
	const res = await execSnapshotGit(pi, repoRoot, ["show", objectSpec], deadlineMs);
	if (res.code !== 0) {
		throw new Error(`git show ${objectSpec} failed: ${res.stderr?.trim() || `exit code ${res.code}`}`);
	}
	return res.stdout;
}
