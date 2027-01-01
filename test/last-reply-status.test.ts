import assert from "node:assert/strict";
import test from "node:test";
import lastReplyStatus from "../omp/.omp/agent/hooks/post/last-reply-status.ts";

type StatusCall = { key: string; text: string };

function fakePi(): { pi: { on(event: string, handler: (...args: unknown[]) => void): void }; emit(event: string, ctx: unknown): void } {
	const handlers = new Map<string, (...args: unknown[]) => void>();
	return {
		pi: {
			on(event, handler) {
				handlers.set(event, handler);
			},
		},
		emit(event, ctx) {
			const handler = handlers.get(event);
			assert.ok(handler, `no handler registered for ${event}`);
			handler({}, ctx);
		},
	};
}

test("last-reply-status publishes the reply clock and stays silent without UI", () => {
	const { pi, emit } = fakePi();
	const calls: StatusCall[] = [];
	lastReplyStatus(pi as never);
	emit("agent_end", { hasUI: true, ui: { setStatus(key: string, text: string) { calls.push({ key, text }); } } });
	emit("agent_end", { hasUI: false, ui: { setStatus() {
		throw new Error("headless must not set a status");
	} } });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].key, "last-reply");
	assert.match(calls[0].text, /^last reply \d{2}:\d{2}$/);
});
