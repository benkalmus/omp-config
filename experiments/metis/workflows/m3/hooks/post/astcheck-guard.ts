import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { basename, join, resolve } from "node:path";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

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
	production_lines?: number;
	test_lines?: number;
	max_cyclomatic?: number;
	max_cognitive?: number;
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

			const tmpDir = mkdtempSync(join(tmpdir(), "astcheck-file-"));
			try {
				copyFileSync(absPath, join(tmpDir, basename(absPath)));
				const res = await pi.exec("astcheck", ["-dir", tmpDir], { cwd: ctx.cwd });
				if (res.code !== 0 || !res.stdout) continue;

				const rep = JSON.parse(res.stdout) as AstReport;
				const lines = (rep.production_lines ?? 0) + (rep.test_lines ?? 0);
				const cyc = rep.max_cyclomatic ?? 0;
				const cog = rep.max_cognitive ?? 0;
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
				for (const s of spaced) {
					violations.push(`L${s.line} spaced t.Run "${s.name}"`);
				}
				const rawLines = readFileSync(absPath, "utf8").split("\n");
				for (let i = 0; i < rawLines.length; i++) {
					const ln = rawLines[i];
					if (ln.startsWith("func ") && ln.length > 130) {
						violations.push(`L${i + 1} collapsed func signature (${ln.length} chars; keep multi-line)`);
					}
				}

				if (violations.length === 0) {
					notes.push(`OK ${rel}: lines=${lines} max_cyc=${cyc} max_cog=${cog} pass_through=${pt} spaced=${spaced.length}`);
				} else {
					notes.push(
						`FIX ${rel} (lines=${lines} max_cyc=${cyc} max_cog=${cog}): ${violations.slice(0, 6).join("; ")}`
					);
				}
			} catch {
				// Ignore transient parse errors on partial edits
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
			}
		}

		if (notes.length === 0) return;
		return {
			additionalContext: "[astcheck-guard]\n" + notes.map(n => `- ${n}`).join("\n"),
		};
	});
}
