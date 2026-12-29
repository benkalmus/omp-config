import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ensurePycheck } from "../lib/pycheck.ts";

function touchesPycheckSource(input: unknown): boolean {
	if (!input || typeof input !== "object") return false;
	const raw = JSON.stringify(input);
	return raw.includes("tools/pycheck") || raw.includes("tools\\\\pycheck");
}

export default function pycheckInstall(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		const error = await ensurePycheck(pi);
		if (error && ctx.hasUI) ctx.ui.notify(error, "error");
	});

	pi.on("tool_result", async event => {
		if (event.isError) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		if (!touchesPycheckSource(event.input)) return;
		const error = await ensurePycheck(pi);
		if (error) return { additionalContext: error };
	});
}
