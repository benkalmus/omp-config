import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ensureAstcheck } from "../lib/astcheck.ts";

function touchesAstcheckSource(input: unknown): boolean {
	if (!input || typeof input !== "object") return false;
	const raw = JSON.stringify(input);
	return raw.includes("tools/astcheck") || raw.includes("tools\\\\astcheck");
}

export default function astcheckInstall(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		const error = await ensureAstcheck(pi);
		if (error && ctx.hasUI) ctx.ui.notify(error, "error");
	});

	pi.on("tool_result", async event => {
		if (event.isError) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		if (!touchesAstcheckSource(event.input)) return;
		const error = await ensureAstcheck(pi);
		if (error) return { additionalContext: error };
	});
}
