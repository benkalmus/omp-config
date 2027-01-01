import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { touchesToolSource } from "../lib/adapters.ts";
import { ensurePycheck } from "../lib/pycheck.ts";

export default function pycheckInstall(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		const error = await ensurePycheck(pi);
		if (error && ctx.hasUI) ctx.ui.notify(error, "error");
	});

	pi.on("tool_result", async event => {
		if (event.isError) return;
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		if (!touchesToolSource(event.input, "pycheck")) return;
		const error = await ensurePycheck(pi);
		if (error) return { additionalContext: error };
	});
}
