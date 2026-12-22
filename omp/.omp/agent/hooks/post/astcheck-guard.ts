import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { basename, dirname, join, resolve } from "node:path";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	return [
		...new Set(
			paths.filter(p => p.endsWith(".go") && !p.split("/").includes("testdata"))
		),
	];
}

async function loadHeadBaseline(pi: ExtensionAPI, cwd: string, absPath: string): Promise<AstReport | null> {
	const gitRel = await pi.exec("git", ["ls-files", "--full-name", absPath], { cwd }).catch(() => null);
	const relFromRoot = gitRel?.code === 0 ? gitRel.stdout.trim() : "";
	if (!relFromRoot) return null;

	const headContent = await pi.exec("git", ["show", `HEAD:${relFromRoot}`], { cwd }).catch(() => null);
	if (!headContent || headContent.code !== 0 || !headContent.stdout) return null;

	const tmpDir = mkdtempSync(join(tmpdir(), "astcheck-head-"));
	try {
		const pkgRel = dirname(relFromRoot);
		const targetBase = basename(absPath);
		const treeSpec = pkgRel === "." ? "HEAD" : `HEAD:${pkgRel}`;
		const listed = await pi.exec("git", ["ls-tree", "--name-only", treeSpec], { cwd }).catch(() => null);
		const headGoFiles = (listed?.code === 0 ? listed.stdout.split("\n") : [])
			.map(s => s.trim())
			.filter(name => name.endsWith(".go") && name !== targetBase);
		await Promise.all(
			headGoFiles.map(async name => {
				const sibRel = pkgRel === "." ? name : `${pkgRel}/${name}`;
				const sib = await pi.exec("git", ["show", `HEAD:${sibRel}`], { cwd }).catch(() => null);
				if (sib?.code === 0 && sib.stdout) {
					writeFileSync(join(tmpDir, name), sib.stdout, "utf8");
				}
			})
		);
		writeFileSync(join(tmpDir, targetBase), headContent.stdout, "utf8");
		const res = await pi.exec("astcheck", ["-dir", tmpDir, "-file", targetBase], { cwd });
		if (res.code !== 0 || !res.stdout) return null;
		return JSON.parse(res.stdout) as AstReport;
	} catch {
		return null;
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

			let res: { code: number; stdout: string; stderr?: string };
			try {
				res = await pi.exec("astcheck", ["-dir", dirname(absPath), "-file", basename(absPath)], { cwd: ctx.cwd });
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

			const base = await loadHeadBaseline(pi, ctx.cwd, absPath);
			const baseFuncs = new Map<string, FuncMetric>();
			for (const fn of base?.functions ?? []) {
				baseFuncs.set(fn.name, fn);
			}
			const baseSpaced = new Set((base?.spaced_subtests ?? []).map(s => s.name));
			const baseSingleUse = new Set((base?.single_use_structs ?? []).map(s => s.name));

			const isTestFile = rel.endsWith("_test.go");
			const fileLines = readFileSync(absPath, "utf8").split("\n").length - 1;
			const baseLines = base?.production_lines;
			const cyc = rep.max_cyclomatic ?? 0;
			const cog = rep.max_cognitive ?? 0;
			const pt = rep.pass_through_count ?? 0;
			const singleUse = rep.single_use_structs ?? [];
			const spaced = rep.spaced_subtests ?? [];
			const functions = rep.functions ?? [];

			const violations: string[] = [];
			if (!isTestFile) {
				for (const fn of functions) {
					const prev = baseFuncs.get(fn.name);
					const preExistingOverLimit = prev !== undefined && (prev.cyclomatic > 10 || prev.cognitive > 15);
					const worsened = prev !== undefined && (fn.cyclomatic > prev.cyclomatic || fn.cognitive > prev.cognitive);
					if (fn.cyclomatic > 10 || fn.cognitive > 15) {
						if (!preExistingOverLimit || worsened) {
							violations.push(`${fn.name}@L${fn.line} (cyc=${fn.cyclomatic}, cog=${fn.cognitive})`);
						}
					}
					if (fn.pass_through && !prev?.pass_through) {
						violations.push(`${fn.name}@L${fn.line} (pass-through wrapper)`);
					}
					if (!fn.exported && (fn.param_count ?? 0) > 6 && (prev?.param_count ?? 0) <= 6) {
						violations.push(
							`${fn.name}@L${fn.line} (params=${fn.param_count}, max 6; use cohesive scope struct or Options/Config struct)`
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
			}
			for (const s of spaced) {
				if (!baseSpaced.has(s.name)) {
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
