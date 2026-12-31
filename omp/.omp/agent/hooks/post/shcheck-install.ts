import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { touchesToolSource } from "../lib/adapters.ts";
import { ensureGoTool } from "../lib/astcheck.ts";

export default function shcheckInstall(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		const error = await ensureGoTool(pi, "shcheck");
		if (error && ctx.hasUI) ctx.ui.notify(error, "error");
	});

	pi.on("tool_result", async event => {
		if (event.isError) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		if (!touchesToolSource(event.input, "shcheck")) return;
		const error = await ensureGoTool(pi, "shcheck");
		if (error) return { additionalContext: error };
	});
}
