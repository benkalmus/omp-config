import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { touchesToolSource } from "../lib/adapters.ts";
import { ensureAstcheck } from "../lib/astcheck.ts";

export default function astcheckInstall(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		const error = await ensureAstcheck(pi);
		if (error && ctx.hasUI) ctx.ui.notify(error, "error");
	});

	pi.on("tool_result", async event => {
		if (event.isError) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		if (!touchesToolSource(event.input, "astcheck")) return;
		const error = await ensureAstcheck(pi);
		if (error) return { additionalContext: error };
	});
}
