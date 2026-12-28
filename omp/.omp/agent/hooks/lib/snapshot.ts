import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export type SnapshotSource =
	| { kind: "rev"; rev: string }
	| { kind: "index" }
	| { kind: "worktree" };

export interface UnitSnapshotSpec {
	relDir: string;
	extensions: string[];
	shallow: boolean;
	ignoreSegments: string[];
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
	if (source.kind === "worktree") {
		return { root: repoRoot, cleanup: () => {} };
	}
	if (source.kind === "rev") {
		const verified = await pi
			.exec("git", ["rev-parse", "--verify", `${source.rev}^{commit}`], { cwd: repoRoot })
			.catch(err => ({ code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) }));
		if (verified.code !== 0) {
			throw new Error(`invalid base revision "${source.rev}"`);
		}
	}

	const root = mkdtempSync(join(tmpdir(), `quality-${source.kind}-`));
	const cleanup = () => rmSync(root, { recursive: true, force: true });
	try {
		for (const spec of specs) {
			const unitDir = join(root, ...spec.relDir.split("/"));
			mkdirSync(unitDir, { recursive: true });
			const files =
				source.kind === "rev"
					? await listRevFiles(pi, repoRoot, source.rev, spec)
					: await listIndexFiles(pi, repoRoot, spec);
			for (const file of files) {
				const content = await readGitFile(pi, repoRoot, source, file.repoRel);
				const dst = join(root, ...file.repoRel.split("/"));
				mkdirSync(join(dst, ".."), { recursive: true });
				writeFileSync(dst, content, "utf8");
			}
		}
		return { root, cleanup };
	} catch (err) {
		cleanup();
		throw err;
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
		.catch(err => ({ code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) }));
	if (res.code !== 0) return [];
	const files: SnapshotFile[] = [];
	for (const raw of res.stdout.split("\n")) {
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
		.catch(err => ({ code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) }));
	if (res.code !== 0) {
		throw new Error(`git ls-files failed: ${res.stderr?.trim() || res.stdout.trim() || `exit code ${res.code}`}`);
	}
	const prefix = spec.relDir === "." ? "" : `${spec.relDir}/`;
	const files: SnapshotFile[] = [];
	for (const raw of res.stdout.split("\n")) {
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
	if (spec.shallow && relInUnit.includes("/")) return false;
	if (!spec.extensions.some(ext => relInUnit.endsWith(ext))) return false;
	const segments = relInUnit.split("/");
	return !segments.some(seg => spec.ignoreSegments.includes(seg));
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
		.catch(err => ({ code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) }));
	if (res.code !== 0) {
		throw new Error(`git show ${objectSpec} failed: ${res.stderr?.trim() || `exit code ${res.code}`}`);
	}
	return res.stdout;
}
