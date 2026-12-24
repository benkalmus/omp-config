import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { basename, dirname, join, resolve } from "node:path";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

interface FuncMetric {
	file: string;
	name: string;
	line: number;
	cyclomatic: number;
	cognitive: number;
	param_count?: number;
	exported?: boolean;
	pass_through: boolean;
}

interface SingleUseStruct {
	file: string;
	line: number;
	name: string;
	sig_refs: number;
}

interface SpacedSubtest {
	file: string;
	line: number;
	name: string;
}

interface DirectiveHit {
	file: string;
	line: number;
	text: string;
}

interface DeadSymbol {
	file: string;
	line: number;
	name: string;
}

interface AstReport {
	production_lines?: number;
	max_cyclomatic?: number;
	max_cognitive?: number;
	max_entry_call_depth?: number;
	max_params?: number;
	pass_through_count?: number;
	single_use_struct_count?: number;
	single_use_structs?: SingleUseStruct[];
	functions?: FuncMetric[];
	spaced_subtests?: SpacedSubtest[];
	nolints?: DirectiveHit[];
	test_skips?: DirectiveHit[];
	dead_unexported?: DeadSymbol[];
}

type BaselineResult =
	| { kind: "ok"; report: AstReport; headLines: number }
	| { kind: "new_file" }
	| { kind: "error"; message: string };

const IGNORED_DIRS = new Set([".git", "vendor", "node_modules", "testdata"]);
const GIT_SHOW_BATCH = 8;

function countLines(src: string): number {
	if (src.length === 0) return 0;
	const parts = src.split("\n");
	return src.endsWith("\n") ? parts.length - 1 : parts.length;
}

function hasIgnoredSegment(pathStr: string): boolean {
	return pathStr.split(/[\\/]/).some(seg => IGNORED_DIRS.has(seg));
}

function extractEditedGoPaths(toolName: string, input: Record<string, unknown>): string[] {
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
				if (line.startsWith("@@:open ")) {
					paths.push(line.slice("@@:open ".length).trim());
				}
			}
		}
	}
	return [...new Set(paths.filter(p => p.endsWith(".go") && !hasIgnoredSegment(p)))];
}

async function fetchHeadSiblings(
	pi: ExtensionAPI,
	pkgDir: string,
	pkgRel: string,
	targetBase: string,
	tmpDir: string
): Promise<string | null> {
	const treeSpec = pkgRel === "." ? "HEAD" : `HEAD:${pkgRel}`;
	const listed = await pi
		.exec("git", ["ls-tree", "--full-tree", "-z", "--name-only", treeSpec], { cwd: pkgDir })
		.catch(err => ({ code: 1, stdout: "", stderr: String(err) }));
	if (listed.code !== 0) {
		return `git ls-tree ${treeSpec} failed (${listed.code})`;
	}
	const headGoFiles = listed.stdout
		.split("\0")
		.filter(name => name.endsWith(".go") && !name.endsWith("_test.go") && name !== targetBase);

	for (let i = 0; i < headGoFiles.length; i += GIT_SHOW_BATCH) {
		const batch = headGoFiles.slice(i, i + GIT_SHOW_BATCH);
		const results = await Promise.all(
			batch.map(async name => {
				const sibRel = pkgRel === "." ? name : `${pkgRel}/${name}`;
				const sib = await pi
					.exec("git", ["show", `HEAD:${sibRel}`], { cwd: pkgDir })
					.catch(err => ({ code: 1, stdout: "", stderr: String(err) }));
				if (sib.code !== 0) {
					return `git show HEAD:${sibRel} failed (${sib.code})`;
				}
				writeFileSync(join(tmpDir, name), sib.stdout, "utf8");
				return null;
			})
		);
		const failed = results.find(Boolean);
		if (failed) return failed;
	}
	return null;
}

async function loadHeadBaseline(
	pi: ExtensionAPI,
	pkgDir: string,
	targetBase: string,
	isTestFile: boolean
): Promise<BaselineResult> {
	const inRepo = await pi
		.exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd: pkgDir })
		.catch(() => null);
	if (!inRepo || inRepo.code !== 0 || inRepo.stdout.trim() !== "true") {
		return { kind: "new_file" };
	}

	const gitRel = await pi
		.exec("git", ["ls-files", "-z", "--full-name", "--", targetBase], { cwd: pkgDir })
		.catch(err => ({ code: 1, stdout: "", stderr: String(err) }));
	if (gitRel.code !== 0) {
		return { kind: "error", message: `git ls-files exited ${gitRel.code}` };
	}
	const relFromRoot = gitRel.stdout.split("\0")[0] ?? "";
	if (!relFromRoot) {
		return { kind: "new_file" };
	}

	const inHead = await pi
		.exec("git", ["ls-tree", "--full-tree", "-z", "--name-only", "HEAD", "--", relFromRoot], { cwd: pkgDir })
		.catch(err => ({ code: 1, stdout: "", stderr: String(err) }));
	if (inHead.code !== 0) {
		return { kind: "error", message: `git ls-tree HEAD exited ${inHead.code}` };
	}
	if (!inHead.stdout.split("\0")[0]) {
		return { kind: "new_file" };
	}

	const headContent = await pi
		.exec("git", ["show", `HEAD:${relFromRoot}`], { cwd: pkgDir })
		.catch(err => ({ code: 1, stdout: "", stderr: String(err) }));
	if (headContent.code !== 0) {
		return { kind: "error", message: `git show HEAD:${relFromRoot} exited ${headContent.code}` };
	}

	const tmpDir = mkdtempSync(join(tmpdir(), "astcheck-head-"));
	try {
		if (!isTestFile) {
			const sibErr = await fetchHeadSiblings(pi, pkgDir, dirname(relFromRoot), targetBase, tmpDir);
			if (sibErr) return { kind: "error", message: sibErr };
		}
		writeFileSync(join(tmpDir, targetBase), headContent.stdout, "utf8");
		const res = await pi.exec("astcheck", ["-dir", tmpDir, "-file", targetBase, "-shallow"], { cwd: pkgDir });
		if (res.code !== 0 || !res.stdout) {
			const detail =
				(res.stderr?.trim().split("\n")[0] ?? "") || (res.stdout.trim().split("\n")[0] ?? "");
			return {
				kind: "error",
				message: `astcheck on HEAD exited ${res.code}${detail ? `: ${detail}` : ""}`,
			};
		}
		return {
			kind: "ok",
			report: JSON.parse(res.stdout) as AstReport,
			headLines: countLines(headContent.stdout),
		};
	} catch (err) {
		return { kind: "error", message: err instanceof Error ? err.message : String(err) };
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

export default function astcheckGuard(pi: ExtensionAPI): void {
	pi.on("tool_result", async (event, ctx) => {
		if (event.isError) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;

		const goPaths = extractEditedGoPaths(event.toolName, event.input as Record<string, unknown>);
		if (goPaths.length === 0) return;

		const notes: string[] = [];

		for (const rel of goPaths) {
			const absPath = resolve(ctx.cwd, rel);
			if (!existsSync(absPath)) continue;

			const realAbs = realpathSync(absPath);
			if (hasIgnoredSegment(realAbs)) continue;

			const pkgDir = dirname(realAbs);
			const targetBase = basename(realAbs);
			const isTestFile = targetBase.endsWith("_test.go");

			let res: { code: number; stdout: string; stderr?: string };
			try {
				res = await pi.exec("astcheck", ["-dir", pkgDir, "-file", targetBase, "-shallow"], { cwd: pkgDir });
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				notes.push(`ERROR ${rel}: astcheck failed to run: ${message}`);
				continue;
			}
			if (res.code !== 0 || !res.stdout) {
				const detail =
					(res.stderr?.trim().split("\n")[0] ?? "") || (res.stdout.trim().split("\n")[0] ?? "");
				notes.push(`ERROR ${rel}: astcheck exited ${res.code}${detail ? `: ${detail}` : ""}`);
				continue;
			}

			let rep: AstReport;
			try {
				rep = JSON.parse(res.stdout) as AstReport;
			} catch {
				notes.push(`ERROR ${rel}: astcheck returned invalid JSON`);
				continue;
			}

			const baseline = await loadHeadBaseline(pi, pkgDir, targetBase, isTestFile);
			if (baseline.kind === "error") {
				notes.push(`ERROR ${rel}: HEAD baseline failed (${baseline.message}); skipping diff check`);
				continue;
			}

			const base = baseline.kind === "ok" ? baseline.report : null;
			const baseLines = baseline.kind === "ok" ? baseline.headLines : undefined;

			const baseFuncs = new Map<string, FuncMetric[]>();
			for (const fn of base?.functions ?? []) {
				const list = baseFuncs.get(fn.name);
				if (list) {
					list.push(fn);
				} else {
					baseFuncs.set(fn.name, [fn]);
				}
			}
			const baseSpacedCounts = new Map<string, number>();
			for (const s of base?.spaced_subtests ?? []) {
				baseSpacedCounts.set(s.name, (baseSpacedCounts.get(s.name) ?? 0) + 1);
			}
			const baseSingleUse = new Set((base?.single_use_structs ?? []).map(s => s.name));
			const baseDead = new Set((base?.dead_unexported ?? []).map(d => d.name));
			const baseNolintCounts = new Map<string, number>();
			for (const hit of base?.nolints ?? []) {
				baseNolintCounts.set(hit.text, (baseNolintCounts.get(hit.text) ?? 0) + 1);
			}
			const baseSkipCounts = new Map<string, number>();
			for (const hit of base?.test_skips ?? []) {
				baseSkipCounts.set(hit.text, (baseSkipCounts.get(hit.text) ?? 0) + 1);
			}

			const fileLines = countLines(readFileSync(realAbs, "utf8"));
			const cyc = rep.max_cyclomatic ?? 0;
			const cog = rep.max_cognitive ?? 0;
			const pt = rep.pass_through_count ?? 0;
			const singleUse = rep.single_use_structs ?? [];
			const spaced = rep.spaced_subtests ?? [];
			const functions = rep.functions ?? [];

			const violations: string[] = [];
			if (!isTestFile) {
				const seenFuncs = new Map<string, number>();
				for (const fn of functions) {
					const occ = seenFuncs.get(fn.name) ?? 0;
					seenFuncs.set(fn.name, occ + 1);
					const prev = baseFuncs.get(fn.name)?.[occ];
					const cycBad = fn.cyclomatic > 10 && (!prev || prev.cyclomatic <= 10 || fn.cyclomatic > prev.cyclomatic);
					const cogBad = fn.cognitive > 15 && (!prev || prev.cognitive <= 15 || fn.cognitive > prev.cognitive);
					if (cycBad || cogBad) {
						violations.push(`${fn.name}@L${fn.line} (cyc=${fn.cyclomatic}, cog=${fn.cognitive})`);
					}
					if (fn.pass_through && !prev?.pass_through) {
						violations.push(`${fn.name}@L${fn.line} (pass-through wrapper)`);
					}
					const curParams = fn.param_count ?? 0;
					const prevParams = prev?.param_count ?? 0;
					if (!fn.exported && curParams > 6 && (!prev || prevParams <= 6 || curParams > prevParams)) {
						violations.push(
							`${fn.name}@L${fn.line} (params=${curParams}, max 6; use cohesive scope struct or Options/Config struct)`
						);
					}
				}
				for (const s of singleUse) {
					if (!baseSingleUse.has(s.name)) {
						violations.push(
							`${s.name}@L${s.line} (single-use struct with 0 methods and ${s.sig_refs} sig ref; remove one-shot parameter bag or give it cohesive methods)`
						);
					}
				}
				for (const d of rep.dead_unexported ?? []) {
					if (!baseDead.has(d.name)) {
						violations.push(`${d.name}@L${d.line} (unused unexported function in package)`);
					}
				}
			}
			const seenNolint = new Map<string, number>();
			for (const hit of rep.nolints ?? []) {
				const count = (seenNolint.get(hit.text) ?? 0) + 1;
				seenNolint.set(hit.text, count);
				if (count > (baseNolintCounts.get(hit.text) ?? 0)) {
					violations.push(`L${hit.line} new nolint (${hit.text})`);
				}
			}
			const seenSkip = new Map<string, number>();
			for (const hit of rep.test_skips ?? []) {
				const count = (seenSkip.get(hit.text) ?? 0) + 1;
				seenSkip.set(hit.text, count);
				if (count > (baseSkipCounts.get(hit.text) ?? 0)) {
					violations.push(`L${hit.line} new t.${hit.text}()`);
				}
			}
			const seenSpaced = new Map<string, number>();
			for (const s of spaced) {
				const count = (seenSpaced.get(s.name) ?? 0) + 1;
				seenSpaced.set(s.name, count);
				if (count > (baseSpacedCounts.get(s.name) ?? 0)) {
					violations.push(`L${s.line} spaced t.Run ${JSON.stringify(s.name)}`);
				}
			}

			if (violations.length > 0) {
				const lineInfo = !isTestFile
					? baseLines !== undefined
						? `file_lines=${fileLines} (HEAD=${baseLines})`
						: `file_lines=${fileLines}`
					: "";
				notes.push(
					`FIX ${rel} (${lineInfo ? lineInfo + " " : ""}max_cyc=${cyc} max_cog=${cog} pass_through=${pt} single_use=${singleUse.length}): ${violations.slice(0, 6).join("; ")}`
				);
			}
		}

		if (notes.length === 0) return;
		return {
			additionalContext: "[astcheck-guard]\n" + notes.map(n => `- ${n}`).join("\n"),
		};
	});
}
