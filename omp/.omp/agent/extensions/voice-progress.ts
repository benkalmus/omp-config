import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const PROXY_URL = "http://100.64.0.1:8003/v1/audio/speech";
const PHRASES = ["Working on it.", "Still looking into it."];
const FIRST_DELAY_MS = 1800;
const REPEAT_DELAY_MS = 20000;
const VOICE = "ryan";
const CACHE_DIR = join(homedir(), ".cache", "omp-voice-progress");

function speechEnabled(): boolean {
	try {
		const text = readFileSync(join(homedir(), ".omp", "agent", "config.yml"), "utf8");
		let inSpeech = false;
		for (const line of text.split("\n")) {
			if (/^\S/.test(line)) {
				inSpeech = line.trim() === "speech:";
				continue;
			}
			if (!inSpeech) continue;
			const match = /^\s+enabled:\s*(true|false)\s*$/.exec(line);
			if (match) return match[1] === "true";
		}
	} catch {
		// Missing config falls back to the normal speech default.
	}
	return true;
}

async function synthesize(phrase: string): Promise<string> {
	const path = join(
		CACHE_DIR,
		`${VOICE}-${phrase.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.wav`,
	);
	if (existsSync(path)) return path;
	await mkdir(CACHE_DIR, { recursive: true });
	const response = await fetch(PROXY_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			input: phrase,
			voice: VOICE,
			response_format: "wav",
		}),
	});
	if (!response.ok) throw new Error(`speech proxy returned ${response.status}`);
	await writeFile(path, new Uint8Array(await response.arrayBuffer()));
	return path;
}

async function playPhrase(
	pi: ExtensionAPI,
	phrase: string,
	signal: AbortSignal,
): Promise<void> {
	const path = await synthesize(phrase);
	await pi.exec("ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet", path], { signal });
}

export default function voiceProgress(pi: ExtensionAPI): void {
	let cancelPending: () => void = () => {};
	let playback: AbortController | undefined;
	let active = false;
	let phraseIndex = 0;

	const clear = () => {
		active = false;
		cancelPending();
		playback?.abort();
		playback = undefined;
	};

	const queueNext = () => {
		if (!active || phraseIndex >= PHRASES.length) return;
		const delay = phraseIndex === 0 ? FIRST_DELAY_MS : REPEAT_DELAY_MS;
		const timer = setTimeout(async () => {
			if (!active) return;
			const phrase = PHRASES[phraseIndex++];
			const controller = new AbortController();
			playback = controller;
			try {
				await playPhrase(pi, phrase, controller.signal);
			} catch {
				// Progress narration is best effort; never interrupt the agent for it.
			} finally {
				if (playback === controller) playback = undefined;
			}
			queueNext();
		}, delay);
		cancelPending = () => clearTimeout(timer);
	};

	pi.on("agent_start", (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		if (ctx.mode !== "tui") return;
		clear();
		active = true;
		if (!speechEnabled()) return;
		phraseIndex = 0;
		queueNext();
	});

	pi.on("agent_end", (_event, ctx) => {
		if (ctx.agent?.kind !== "sub") clear();
	});

	pi.on("session_shutdown", () => clear());
}
