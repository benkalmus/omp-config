import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { dirname, basename, resolve } from "node:path";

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

		const issues: string[] = [];
		const checkedDirs = new Set<string>();

		for (const rel of goPaths) {
			const absPath = resolve(ctx.cwd, rel);
			const dir = dirname(absPath);
			const fileBase = basename(absPath);
			if (checkedDirs.has(`${dir}/${fileBase}`)) continue;
			checkedDirs.add(`${dir}/${fileBase}`);

			const res = await pi.exec("astcheck", ["-dir", dir], { cwd: ctx.cwd });
			if (res.code !== 0 || !res.stdout) continue;

			let rep: AstReport;
			try {
				rep = JSON.parse(res.stdout) as AstReport;
			} catch {
				continue;
			}

			for (const h of rep.hotspots ?? []) {
				if (basename(h.file) !== fileBase) continue;
				if (h.cyclomatic > 10 || h.cognitive > 15) {
					issues.push(
						`${rel}:${h.line} (${h.name}): cyclomatic=${h.cyclomatic} (max 10), cognitive=${h.cognitive} (max 15)`
					);
				}
				if (h.pass_through) {
					issues.push(`${rel}:${h.line} (${h.name}): one-line pass-through wrapper`);
				}
			}

			for (const s of rep.spaced_subtests ?? []) {
				if (basename(s.file) !== fileBase) continue;
				issues.push(`${rel}:${s.line}: spaced t.Run name "${s.name}" (use dash-case)`);
			}
		}

		if (issues.length === 0) return;
		return {
			additionalContext:
				"[astcheck-guard] Deterministic Go AST violations in edited file(s):\n" +
				issues.slice(0, 8).map(i => `- ${i}`).join("\n"),
		};
	});
}
