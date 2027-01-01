import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

// last-reply-status keeps the wall-clock time of the newest agent reply in the
// status line, so an idle session still shows when the last response landed.
export default function lastReplyStatus(pi: ExtensionAPI): void {
	const publish = (_event: unknown, ctx: ExtensionContext): void => {
		if (!ctx.hasUI) return;
		const clock = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
		ctx.ui.setStatus("last-reply", `last reply ${clock}`);
	};
	pi.on("agent_end", publish);
}
