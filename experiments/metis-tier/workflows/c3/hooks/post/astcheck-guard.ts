import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { basename, dirname, resolve } from "node:path";
import { existsSync } from "node:fs";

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
			if (res.code !== 0) {
				const detail =
					(res.stderr?.trim().split("\n")[0] ?? "") || (res.stdout.trim().split("\n")[0] ?? "");
				notes.push(`ERROR ${rel}: astcheck exited ${res.code}${detail ? `: ${detail}` : ""}`);
				continue;
			}
			if (!res.stdout) {
				notes.push(`ERROR ${rel}: astcheck returned empty output`);
				continue;
			}

			let rep: AstReport;
			try {
				rep = JSON.parse(res.stdout) as AstReport;
			} catch {
				notes.push(`ERROR ${rel}: astcheck returned invalid JSON`);
				continue;
			}

			const isTestFile = rel.endsWith("_test.go");
			const prodLines = rep.production_lines ?? 0;
			const cyc = rep.max_cyclomatic ?? 0;
			const cog = rep.max_cognitive ?? 0;
			const pt = rep.pass_through_count ?? 0;
			const singleUse = rep.single_use_structs ?? [];
			const spaced = rep.spaced_subtests ?? [];
			const functions = rep.functions ?? [];

			// Note: astcheck -file still computes max_entry_call_depth across the entire
			// package (including untouched sibling files), so only per-file metrics are
			// checked on single-file edits; full package depth is verified in Phase 3.
			const violations: string[] = [];
			if (!isTestFile) {
				for (const fn of functions) {
					if (fn.cyclomatic > 10 || fn.cognitive > 15) {
						violations.push(`${fn.name}@L${fn.line} (cyc=${fn.cyclomatic}, cog=${fn.cognitive})`);
					}
					if (fn.pass_through) {
						violations.push(`${fn.name}@L${fn.line} (pass-through wrapper)`);
					}
					if (!fn.exported && (fn.param_count ?? 0) > 6) {
						violations.push(
							`${fn.name}@L${fn.line} (params=${fn.param_count}, max 6; use cohesive scope struct or Options/Config struct)`
						);
					}
				}
				if (cyc > 10 && !functions.some(fn => fn.cyclomatic > 10)) {
					violations.push(`max_cyclomatic=${cyc} (max 10)`);
				}
				if (cog > 15 && !functions.some(fn => fn.cognitive > 15)) {
					violations.push(`max_cognitive=${cog} (max 15)`);
				}
				if (pt > 0 && !functions.some(fn => fn.pass_through)) {
					violations.push(`pass_through_count=${pt} (must be 0)`);
				}
				for (const s of singleUse) {
					violations.push(
						`${s.name}@L${s.line} (single-use struct with 0 methods and ${s.sig_refs} sig ref; remove one-shot parameter bag or give it cohesive methods)`
					);
				}
			}
			for (const s of spaced) {
				violations.push(`L${s.line} spaced t.Run ${JSON.stringify(s.name)}`);
			}

			if (violations.length > 0) {
				notes.push(
					`FIX ${rel} (prod_lines=${prodLines} max_cyc=${cyc} max_cog=${cog} pass_through=${pt} single_use=${singleUse.length}): ${violations.slice(0, 6).join("; ")}`
				);
			} else if (!isTestFile) {
				notes.push(`OK ${rel} (prod_lines=${prodLines} max_cyc=${cyc} max_cog=${cog} params=${rep.max_params ?? 0})`);
			}
		}

		if (notes.length === 0) return;
		return {
			additionalContext:
				"[astcheck-guard] (Fix only functions added or refactored for this task; leave unrelated pre-existing legacy functions untouched.)\n" +
				notes.map(n => `- ${n}`).join("\n"),
		};
	});
}
