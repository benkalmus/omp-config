import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { basename, dirname, resolve } from "node:path";
import { existsSync } from "node:fs";

interface FuncMetric {
	file: string;
	name: string;
	line: number;
	cyclomatic: number;
	cognitive: number;
	pass_through: boolean;
}

interface SpacedSubtest {
	file: string;
	line: number;
	name: string;
}

interface AstReport {
	max_cyclomatic?: number;
	max_cognitive?: number;
	max_entry_call_depth?: number;
	pass_through_count?: number;
	hotspots?: FuncMetric[];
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
	return [...new Set(paths.filter(p => p.endsWith(".go")))];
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

			const res = await pi.exec("astcheck", ["-dir", dirname(absPath), "-file", basename(absPath)], { cwd: ctx.cwd });
			if (res.code !== 0 || !res.stdout) continue;

			let rep: AstReport;
			try {
				rep = JSON.parse(res.stdout) as AstReport;
			} catch {
				continue;
			}

			const cyc = rep.max_cyclomatic ?? 0;
			const cog = rep.max_cognitive ?? 0;
			const depth = rep.max_entry_call_depth ?? 0;
			const pt = rep.pass_through_count ?? 0;
			const spaced = rep.spaced_subtests ?? [];

			const violations: string[] = [];
			for (const h of rep.hotspots ?? []) {
				if (h.cyclomatic > 10 || h.cognitive > 15) {
					violations.push(`${h.name}@L${h.line} (cyc=${h.cyclomatic}, cog=${h.cognitive})`);
				}
				if (h.pass_through) {
					violations.push(`${h.name}@L${h.line} (pass-through wrapper)`);
				}
			}
			if (depth > 3) {
				violations.push(`pkg max_entry_call_depth=${depth} (max 3)`);
			}
			for (const s of spaced) {
				violations.push(`L${s.line} spaced t.Run "${s.name}"`);
			}

			if (violations.length === 0) {
				notes.push(`OK ${rel}: max_cyc=${cyc} max_cog=${cog} depth=${depth} pass_through=${pt} spaced=${spaced.length}`);
			} else {
				notes.push(
					`FIX ${rel} (max_cyc=${cyc} max_cog=${cog} depth=${depth}): ${violations.slice(0, 6).join("; ")}`
				);
			}
		}

		if (notes.length === 0) return;
		return {
			additionalContext: "[astcheck-guard]\n" + notes.map(n => `- ${n}`).join("\n"),
		};
	});
}
