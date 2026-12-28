import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { adapterForPath, type LanguageAdapter } from "../lib/adapters.ts";
import { guardViolations, type QualityReport } from "../lib/quality.ts";
import { canonicalize, resolveGitRoot, snapshotUnits } from "../lib/snapshot.ts";

const EDIT_OPEN_PREFIX = "@@\u200b:open ";

interface BaselineResult {
	base: QualityReport | null;
	baseLines?: number;
	error?: string;
}

function countLines(src: string): number {
	if (src.length === 0) return 0;
	const parts = src.split("\n");
	return src.endsWith("\n") ? parts.length - 1 : parts.length;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function extractEditedPaths(toolName: string, input: Record<string, unknown>): string[] {
	const paths: string[] = [];
	if (toolName === "write" && typeof input.path === "string") {
		paths.push(input.path);
	} else if (toolName === "edit") {
		if (Array.isArray(input.paths)) {
			for (const p of input.paths) {
				if (typeof p === "string") paths.push(p);
			}
		} else if (typeof input.path === "string") {
			paths.push(input.path);
		} else if (typeof input.input === "string") {
			for (const line of input.input.split("\n")) {
				if (line.startsWith(EDIT_OPEN_PREFIX)) {
					paths.push(line.slice(EDIT_OPEN_PREFIX.length).trim());
				}
			}
		}
	}
	return [...new Set(paths)].filter(p => adapterForPath(p) !== null);
}

async function loadHeadBaseline(
	pi: ExtensionAPI,
	adapter: LanguageAdapter,
	repoRoot: string,
	repoRel: string,
	pkgDir: string,
	targetBase: string,
): Promise<BaselineResult> {
	const tracked = await pi
		.exec("git", ["ls-files", "-z", "--full-name", "--", repoRel], { cwd: repoRoot })
		.catch(err => ({ code: 1, stdout: "", stderr: errorMessage(err) }));
	if (tracked.code !== 0) {
		return { base: null, error: `git ls-files exited ${tracked.code}` };
	}
	if (!tracked.stdout.split("\0")[0]) {
		return { base: null };
	}

	const unitRel = repoRel.includes("/") ? repoRel.slice(0, repoRel.lastIndexOf("/")) : ".";
	let snapshot: { root: string; cleanup: () => void };
	try {
		snapshot = await snapshotUnits(pi, repoRoot, { kind: "rev", rev: "HEAD" }, [
			{ relDir: unitRel, ...adapter.snapshotSpec() },
		]);
	} catch (err) {
		return { base: null, error: errorMessage(err) };
	}
	try {
		const baseUnitDir = join(snapshot.root, ...unitRel.split("/"));
		const baseFile = join(baseUnitDir, targetBase);
		if (!existsSync(baseFile)) return { base: null };
		const baseLines = countLines(readFileSync(baseFile, "utf8"));
		try {
			const base = await adapter.analyze(pi, {
				unitDir: baseUnitDir,
				cwd: pkgDir,
				fileFilter: targetBase,
				repoRoot,
			});
			return { base, baseLines };
		} catch (err) {
			return { base: null, error: errorMessage(err) };
		}
	} finally {
		snapshot.cleanup();
	}
}

export default function astcheckGuard(pi: ExtensionAPI): void {
	pi.on("tool_result", async (event, ctx) => {
		if (event.isError) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;

		const paths = extractEditedPaths(event.toolName, event.input as Record<string, unknown>);
		if (paths.length === 0) return;

		const notes: string[] = [];
		for (const rel of paths) {
			const absPath = resolve(ctx.cwd, rel);
			if (!existsSync(absPath)) continue;

			const realAbs = realpathSync(absPath);
			const adapter = adapterForPath(realAbs);
			if (!adapter) continue;

			const pkgDir = dirname(realAbs);
			const targetBase = basename(realAbs);
			const isTestFile = adapter.isTestFile(targetBase);

			const gitRoot = await resolveGitRoot(pi, pkgDir);
			const repoRoot = gitRoot ? canonicalize(gitRoot) : null;

			let current: QualityReport;
			try {
				current = await adapter.analyze(pi, {
					unitDir: pkgDir,
					cwd: pkgDir,
					fileFilter: targetBase,
					repoRoot: repoRoot ?? undefined,
				});
			} catch (err) {
				notes.push(`ERROR ${rel}: ${errorMessage(err)}`);
				continue;
			}

			let baseline: BaselineResult = { base: null };
			if (repoRoot) {
				const repoRel = relative(repoRoot, realAbs).replace(/\\/g, "/");
				if (!repoRel.startsWith("..")) {
					baseline = await loadHeadBaseline(pi, adapter, repoRoot, repoRel, pkgDir, targetBase);
				}
			}
			if (baseline.error) {
				notes.push(`ERROR ${rel}: HEAD baseline failed (${baseline.error}); skipping diff check`);
				continue;
			}

			const violations = guardViolations(baseline.base, current, isTestFile);
			if (violations.length === 0) continue;

			const fileLines = countLines(readFileSync(realAbs, "utf8"));
			const lineInfo = !isTestFile
				? baseline.baseLines !== undefined
					? `file_lines=${fileLines} (HEAD=${baseline.baseLines})`
					: `file_lines=${fileLines}`
				: "";
			const summary = current.summary;
			notes.push(
				`FIX ${rel} (${lineInfo ? lineInfo + " " : ""}max_cyc=${summary.maxCyclomatic} max_cog=${summary.maxCognitive} pass_through=${summary.passThroughCount} single_use=${summary.singleUseCount}): ${violations.slice(0, 6).join("; ")}`,
			);
		}

		if (notes.length === 0) return;
		return {
			additionalContext: "[astcheck-guard]\n" + notes.map(n => `- ${n}`).join("\n"),
		};
	});
}
