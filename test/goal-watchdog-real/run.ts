import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { ServerResponse } from "node:http";
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HARNESS_DIR, "../..");
const EXTENSION_REL = "omp/.omp/agent/extensions/goal-watchdog.ts";
const TMUX_SESSION = "goal";

type Scenario = "baseline" | "esc" | "cap" | "resumed" | "cycle-complete" | "cycle-drop";
type ScriptedMode = "cap-tool" | "goal-complete" | "stream-text" | "cycle-complete" | "cycle-drop";

interface SessionMessage {
	timestamp: string;
	role: string;
	text: string;
	stopReason?: string;
	errorMessage?: string;
	toolCalls: number;
}

interface ScenarioResult {
	scenario: Scenario;
	extension: string;
	status: "ok" | "reproduced" | "clean" | "inconclusive";
	details: Record<string, unknown>;
}

interface ModelServerHandle {
	port: number;
	stop: () => Promise<void>;
}

interface ScriptedServerHandle extends ModelServerHandle {
	setMode: (mode: ScriptedMode) => void;
}

function readJsonLines(path: string): Record<string, unknown>[] {
	if (!existsSync(path)) return [];
	const entries: Record<string, unknown>[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			entries.push(JSON.parse(line) as Record<string, unknown>);
		} catch {
			// Ignore a partial line while the session is still being written.
		}
	}
	return entries;
}

function readSessionMessages(path: string): SessionMessage[] {
	const messages: SessionMessage[] = [];
	for (const entry of readJsonLines(path)) {
		if (entry.type !== "message") continue;
		const message = entry.message as Record<string, unknown> | undefined;
		if (!message || typeof message !== "object") continue;
		const content = message.content;
		let text = "";
		let toolCalls = 0;
		if (Array.isArray(content)) {
			const parts: string[] = [];
			for (const block of content) {
				if (typeof block === "string") {
					parts.push(block);
					continue;
				}
				if (!block || typeof block !== "object") continue;
				const record = block as Record<string, unknown>;
				if (record.type === "toolCall") toolCalls++;
				if (typeof record.text === "string") parts.push(record.text);
			}
			text = parts.join("\n");
		} else if (typeof content === "string") {
			text = content;
		}
		messages.push({
			timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "",
			role: typeof message.role === "string" ? message.role : "",
			text,
			stopReason: typeof message.stopReason === "string" ? message.stopReason : undefined,
			errorMessage: typeof message.errorMessage === "string" ? message.errorMessage : undefined,
			toolCalls,
		});
	}
	return messages;
}

function findSessionFiles(root: string): string[] {
	if (!existsSync(root)) return [];
	const files: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const full = join(root, entry.name);
		if (entry.isDirectory()) {
			files.push(...findSessionFiles(full));
		} else if (entry.isFile() && entry.name.endsWith(".jsonl") && !entry.name.startsWith("__")) {
			files.push(full);
		}
	}
	return files;
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs: number, intervalMs = 100): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = probe();
		if (value !== undefined) return value;
		await sleep(intervalMs);
	}
	throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function waitForSessionFile(sessionsDir: string, timeoutMs = 15_000): Promise<string> {
	return waitFor(() => {
		const files = findSessionFiles(sessionsDir);
		if (files.length === 0) return undefined;
		return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
	}, timeoutMs);
}

function watchdogNudges(messages: SessionMessage[]): SessionMessage[] {
	return messages.filter(m => m.role === "user" && m.text.startsWith("[goal-watchdog]"));
}

function postAbortWatchdogNudges(messages: SessionMessage[]): SessionMessage[] {
	const abortIndex = messages.findIndex(
		m => m.role === "assistant" && m.stopReason === "aborted" && m.errorMessage === "Interrupted by user",
	);
	if (abortIndex === -1) return [];
	return watchdogNudges(messages.slice(abortIndex + 1));
}

async function getFreePort(): Promise<number> {
	const server = createServer();
	const { promise: listening, resolve: resolveListen, reject: rejectListen } = Promise.withResolvers<void>();
	server.once("error", rejectListen);
	server.listen(0, "127.0.0.1", () => resolveListen());
	await listening;
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("Could not allocate a local port");
	}
	const { promise: closed, resolve: resolveClose } = Promise.withResolvers<void>();
	server.close(() => resolveClose());
	await closed;
	return address.port;
}

async function waitForHttpHealth(port: number, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(`http://127.0.0.1:${port}/health`);
			if (response.ok) return;
			lastError = new Error(`health returned ${response.status}`);
		} catch (err) {
			lastError = err;
		}
		await sleep(100);
	}
	throw new Error(`Model server did not become healthy: ${String(lastError)}`);
}

function writeAgentDir(runDir: string, port: number): { agentDir: string; sessionsDir: string; cwd: string } {
	const agentDir = join(runDir, "agent");
	const sessionsDir = join(runDir, "sessions");
	const cwd = join(runDir, "cwd");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(sessionsDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	const models = `providers:
  fake:
    baseUrl: http://127.0.0.1:${port}/v1
    api: openai-completions
    apiKey: noop
    compat:
      supportsDeveloperRole: false
    models:
      - id: fake-model
        name: Fake Model
        reasoning: false
        input: [text]
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        contextWindow: 32768
        maxTokens: 4096
`;
	const config = `setupVersion: 3
modelRoles:
  default: fake/fake-model
  slow: fake/fake-model
  smol: fake/fake-model
  advisor: fake/fake-model
  task: fake/fake-model
  plan: fake/fake-model
  vision: fake/fake-model
goal:
  enabled: true
  continuationModes: []
advisor:
  enabled: false
autolearn:
  enabled: false
recap:
  enabled: false
prewalk:
  enabled: false
ask:
  enabled: false
completion:
  notify: "off"
`;
	writeFileSync(join(agentDir, "models.yml"), models);
	writeFileSync(join(agentDir, "config.yml"), config);
	writeFileSync(join(cwd, "note.txt"), "goal watchdog test fixture\n");
	return { agentDir, sessionsDir, cwd };
}

function ensureFakeModel(llamaSwapDir: string, cacheDir: string): string {
	mkdirSync(cacheDir, { recursive: true });
	const bin = join(cacheDir, "fake-model");
	const source = join(llamaSwapDir, "cmd", "fake-model", "main.go");
	if (!existsSync(source)) {
		throw new Error(`fake-model source not found at ${source}; set LLAMA_SWAP_DIR or pass --llama-swap-dir`);
	}
	execFileSync("go", ["-C", llamaSwapDir, "build", "-o", bin, "./cmd/fake-model"], { stdio: "pipe" });
	return bin;
}

async function startFakeModel(
	llamaSwapDir: string,
	runDir: string,
	tokens: number,
	tps: number,
): Promise<ModelServerHandle> {
	const bin = ensureFakeModel(llamaSwapDir, join(runDir, "cache"));
	const port = await getFreePort();
	const logPath = join(runDir, "fake-model.log");
	const logFd = openSync(logPath, "w");
	const child: ChildProcess = spawn(
		bin,
		["-listen", `127.0.0.1:${port}`, "-tokens", String(tokens), "-tps", String(tps)],
		{ cwd: runDir, stdio: ["ignore", logFd, logFd] },
	);
	try {
		await waitForHttpHealth(port);
	} catch (err) {
		child.kill("SIGTERM");
		throw new Error(`${String(err)}\n${existsSync(logPath) ? readFileSync(logPath, "utf8") : ""}`);
	}
	return {
		port,
		stop: async () => {
			if (!child.killed) child.kill("SIGTERM");
			await sleep(100);
		},
	};
}

function sseWrite(res: ServerResponse, payload: unknown): void {
	res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function chunkPayload(
	model: string,
	delta: Record<string, unknown>,
	finishReason: string | null,
): Record<string, unknown> {
	return {
		id: "chatcmpl-goal-watchdog-test",
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1000),
		model,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
}

async function startScriptedServer(runDir: string, initialMode: ScriptedMode): Promise<ScriptedServerHandle> {
	const port = await getFreePort();
	const logPath = join(runDir, "tool-server.log");
	const logLines: string[] = [];
	let callNumber = 0;
	let mode = initialMode;
	const server: Server = createServer(async (req, res) => {
		if (req.method === "GET" && (req.url === "/health" || req.url === "/v1/models")) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				req.url === "/health"
					? JSON.stringify({ ok: true })
					: JSON.stringify({ data: [{ id: "fake-model", object: "model" }] }),
			);
			return;
		}
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
			res.writeHead(404);
			res.end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			model?: string;
			stream?: boolean;
			messages?: { role?: string; content?: unknown }[];
		};
		const messages = body.messages ?? [];
		const lastRole = messages[messages.length - 1]?.role ?? "";
		const lastUser = [...messages].reverse().find(message => message.role === "user");
		const lastUserText =
			typeof lastUser?.content === "string"
				? lastUser.content
				: Array.isArray(lastUser?.content)
					? lastUser.content
							.map(part =>
								part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "",
							)
							.join("\n")
					: "";
		const model = body.model ?? "fake-model";
		const action =
			mode === "stream-text"
				? "stream"
				: mode === "cycle-complete" || mode === "cycle-drop"
					? lastRole === "user" && lastUserText.includes("[goal-watchdog]")
						? mode === "cycle-drop"
							? "goal-drop"
							: "goal-complete"
						: "text"
					: mode === "goal-complete" && lastRole === "user"
						? "goal-complete"
						: mode === "cap-tool" && lastRole === "user"
							? "read"
							: "text";
		const toolCall =
			action === "read"
				? { name: "read", arguments: '{"path":"note.txt"}' }
				: action === "goal-complete"
					? { name: "goal", arguments: '{"op":"complete"}' }
					: action === "goal-drop"
						? { name: "goal", arguments: '{"op":"drop"}' }
						: undefined;
		callNumber++;
		logLines.push(
			`${new Date().toISOString()} call=${callNumber} mode=${mode} lastRole=${lastRole || "(none)"} action=${action}\n`,
		);
		writeFileSync(logPath, logLines.join(""));
		if (mode === "goal-complete" && action === "text") await sleep(5000);
		if ((mode === "cycle-complete" || mode === "cycle-drop") && lastRole !== "user") await sleep(4000);
		if (res.destroyed) return;
		if (!body.stream) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "chatcmpl-goal-watchdog-test",
					object: "chat.completion",
					created: Math.floor(Date.now() / 1000),
					model,
					choices: [
						{
							index: 0,
							message: toolCall
								? {
										role: "assistant",
										content: null,
										tool_calls: [
											{
												id: `call_${callNumber}`,
												type: "function",
												function: toolCall,
											},
										],
									}
								: { role: "assistant", content: "done" },
							finish_reason: toolCall ? "tool_calls" : "stop",
						},
					],
				}),
			);
			return;
		}
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		sseWrite(res, chunkPayload(model, { role: "assistant" }, null));
		if (action === "stream") {
			for (let i = 0; i < 200 && !res.destroyed; i++) {
				sseWrite(res, chunkPayload(model, { content: `streaming${i} Lorem ` }, null));
				await sleep(100);
			}
			if (res.destroyed) return;
			sseWrite(res, chunkPayload(model, {}, "stop"));
		} else if (toolCall) {
			sseWrite(
				res,
				chunkPayload(
					model,
					{
						tool_calls: [
							{
								index: 0,
								id: `call_${callNumber}`,
								type: "function",
								function: toolCall,
							},
						],
					},
					null,
				),
			);
			sseWrite(res, chunkPayload(model, {}, "tool_calls"));
		} else {
			sseWrite(res, chunkPayload(model, { content: "done" }, null));
			sseWrite(res, chunkPayload(model, {}, "stop"));
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});
	const { promise: listening, resolve: resolveListen, reject: rejectListen } = Promise.withResolvers<void>();
	server.once("error", rejectListen);
	server.listen(port, "127.0.0.1", () => resolveListen());
	await listening;
	return {
		port,
		setMode: next => {
			mode = next;
		},
		stop: async () => {
			const { promise: closed, resolve: resolveClose } = Promise.withResolvers<void>();
			server.close(() => resolveClose());
			await closed;
		},
	};
}

function tmux(socketPath: string, args: string[]): string {
	return execFileSync("tmux", ["-S", socketPath, ...args], { encoding: "utf8" });
}

type LaunchMode = { kind: "goal"; objective: string } | { kind: "resume"; sessionPath: string };

function launchOmp(
	runDir: string,
	agentDir: string,
	sessionsDir: string,
	cwd: string,
	extensionPath: string,
	mode: LaunchMode,
): string {
	const socketPath = join(tmpdir(), `omp-goal-${process.pid}-${process.hrtime.bigint()}.sock`);
	const launchArgs =
		mode.kind === "goal" ? ["--goal", mode.objective] : ["--resume", mode.sessionPath];
	const ompArgs = [
		"--no-extensions",
		"-e",
		extensionPath,
		"--model",
		"fake/fake-model",
		...launchArgs,
		"--session-dir",
		sessionsDir,
		"--no-title",
		"--no-skills",
		"--no-rules",
		"--no-context-files",
		"--no-lsp",
		"--auto-approve",
	];
	execFileSync(
		"tmux",
		[
			"-S",
			socketPath,
			"new-session",
			"-d",
			"-s",
			TMUX_SESSION,
			"-x",
			"200",
			"-y",
			"50",
			"-c",
			cwd,
			"env",
			`PI_CODING_AGENT_DIR=${agentDir}`,
			"omp",
			...ompArgs,
		],
		{ stdio: "pipe" },
	);
	tmux(socketPath, ["set-option", "-t", TMUX_SESSION, "remain-on-exit", "on"]);
	return socketPath;
}

function capturePane(socketPath: string): string {
	try {
		return tmux(socketPath, ["capture-pane", "-p", "-t", TMUX_SESSION]);
	} catch {
		return "";
	}
}

function stopTmux(socketPath: string): void {
	try {
		execFileSync("tmux", ["-S", socketPath, "kill-server"], { stdio: "ignore" });
	} catch {
		// Session already exited.
	}
	try {
		unlinkSync(socketPath);
	} catch {
		// Socket already removed.
	}
}

async function waitForPaneText(socketPath: string, needle: string, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (capturePane(socketPath).includes(needle)) return true;
		await sleep(100);
	}
	return false;
}

function resolveExtensionPath(runDir: string, extensionRef: string | undefined, extensionPath: string | undefined): string {
	if (extensionRef) {
		const content = execFileSync("git", ["-C", REPO_ROOT, "show", `${extensionRef}:${EXTENSION_REL}`], {
			encoding: "utf8",
		});
		const extracted = join(runDir, "goal-watchdog.ts");
		writeFileSync(extracted, content);
		return extracted;
	}
	return resolve(extensionPath ?? join(REPO_ROOT, EXTENSION_REL));
}

function createRunDir(outDir: string | undefined, scenario: Scenario): string {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const runDir = outDir ? resolve(outDir) : join(HARNESS_DIR, "runs", `${stamp}-${scenario}`);
	mkdirSync(runDir, { recursive: true });
	return runDir;
}

async function runBaseline(
	runDir: string,
	extensionPath: string,
	llamaSwapDir: string,
): Promise<ScenarioResult> {
	const model = await startFakeModel(llamaSwapDir, runDir, 30, 30);
	let socketPath = "";
	try {
		const dirs = writeAgentDir(runDir, model.port);
		socketPath = launchOmp(runDir, dirs.agentDir, dirs.sessionsDir, dirs.cwd, extensionPath, {
			kind: "goal",
			objective: "Reproduce goal watchdog behavior",
		});
		const sessionPath = await waitForSessionFile(dirs.sessionsDir);
		await waitFor(
			() => {
				const count = watchdogNudges(readSessionMessages(sessionPath)).length;
				return count >= 1 ? count : undefined;
			},
			15_000,
		);
		const messages = readSessionMessages(sessionPath);
		const nudgeCount = watchdogNudges(messages).length;
		return {
			scenario: "baseline",
			extension: extensionPath,
			status: nudgeCount >= 1 ? "ok" : "inconclusive",
			details: { session: sessionPath, nudgeCount, messageCount: messages.length },
		};
	} catch (err) {
		throw new Error(`${err instanceof Error ? err.message : String(err)}\nPane:\n${capturePane(socketPath)}`);
	} finally {
		if (socketPath) stopTmux(socketPath);
		await model.stop();
	}
}

async function runEsc(
	runDir: string,
	extensionPath: string,
	llamaSwapDir: string,
): Promise<ScenarioResult> {
	const model = await startFakeModel(llamaSwapDir, runDir, 300, 15);
	let socketPath = "";
	try {
		const dirs = writeAgentDir(runDir, model.port);
		socketPath = launchOmp(runDir, dirs.agentDir, dirs.sessionsDir, dirs.cwd, extensionPath, {
			kind: "goal",
			objective: "Reproduce goal watchdog behavior",
		});
		const streaming = await waitForPaneText(socketPath, "Lorem", 15_000);
		if (!streaming) {
			throw new Error(`omp did not start streaming model output.\nPane:\n${capturePane(socketPath)}`);
		}
		await sleep(250);
		tmux(socketPath, ["send-keys", "-t", TMUX_SESSION, "Escape"]);
		const sessionPath = await waitForSessionFile(dirs.sessionsDir, 5_000);
		await sleep(3_500);
		const messages = readSessionMessages(sessionPath);
		const aborted = messages.some(
			m => m.role === "assistant" && m.stopReason === "aborted" && m.errorMessage === "Interrupted by user",
		);
		const afterAbort = postAbortWatchdogNudges(messages);
		const status = !aborted ? "inconclusive" : afterAbort.length > 0 ? "reproduced" : "clean";
		return {
			scenario: "esc",
			extension: extensionPath,
			status,
			details: {
				session: sessionPath,
				aborted,
				postAbortNudges: afterAbort.length,
				totalNudges: watchdogNudges(messages).length,
				messageCount: messages.length,
			},
		};
	} catch (err) {
		throw new Error(`${err instanceof Error ? err.message : String(err)}\nPane:\n${capturePane(socketPath)}`);
	} finally {
		if (socketPath) stopTmux(socketPath);
		await model.stop();
	}
}

async function runCap(runDir: string, extensionPath: string): Promise<ScenarioResult> {
	const model = await startScriptedServer(runDir, "cap-tool");
	let socketPath = "";
	try {
		const dirs = writeAgentDir(runDir, model.port);
		socketPath = launchOmp(runDir, dirs.agentDir, dirs.sessionsDir, dirs.cwd, extensionPath, {
			kind: "goal",
			objective: "Reproduce goal watchdog cap behavior",
		});
		const sessionPath = await waitForSessionFile(dirs.sessionsDir);
		await waitFor(
			() => {
				const count = watchdogNudges(readSessionMessages(sessionPath)).length;
				return count >= 3 ? count : undefined;
			},
			25_000,
		);
		await sleep(2_500);
		const messages = readSessionMessages(sessionPath);
		const nudgeCount = watchdogNudges(messages).length;
		return {
			scenario: "cap",
			extension: extensionPath,
			status: nudgeCount > 3 ? "reproduced" : "clean",
			details: { session: sessionPath, nudgeCount, messageCount: messages.length },
		};
	} catch (err) {
		throw new Error(`${err instanceof Error ? err.message : String(err)}\nPane:\n${capturePane(socketPath)}`);
	} finally {
		if (socketPath) stopTmux(socketPath);
		await model.stop();
	}
}

function lastModeChange(path: string): Record<string, unknown> | undefined {
	return readJsonLines(path)
		.filter(entry => entry.type === "mode_change")
		.at(-1);
}

async function runCycle(
	runDir: string,
	extensionPath: string,
	drop: boolean,
): Promise<ScenarioResult> {
	const scenario = drop ? "cycle-drop" : "cycle-complete";
	const model = await startScriptedServer(runDir, scenario);
	let socketPath = "";
	try {
		const dirs = writeAgentDir(runDir, model.port);
		socketPath = launchOmp(runDir, dirs.agentDir, dirs.sessionsDir, dirs.cwd, extensionPath, {
			kind: "goal",
			objective: "First goal",
		});
		const sessionPath = await waitForSessionFile(dirs.sessionsDir);
		await waitFor(
			() => {
				const count = watchdogNudges(readSessionMessages(sessionPath)).length;
				return count >= 1 ? count : undefined;
			},
			15_000,
		);
		// The nudge turn asks the scripted model to complete the first goal.
		const beforeGoals = new Set(
			readJsonLines(sessionPath)
				.filter(entry => entry.type === "mode_change" && entry.mode === "goal")
				.map(entry => (entry.data as { goal?: { id?: string } } | undefined)?.goal?.id)
				.filter((id): id is string => typeof id === "string"),
		);
		await waitFor(
			() => {
				const mode = lastModeChange(sessionPath);
				const goal = (mode?.data as { goal?: { status?: string } } | undefined)?.goal;
				return goal?.status === "complete" || goal?.status === "dropped" || mode?.mode === "none"
					? true
					: undefined;
			},
			15_000,
		);
		const hasNewGoal = () => {
			const mode = lastModeChange(sessionPath);
			const goal = (mode?.data as { goal?: { id?: string; status?: string } } | undefined)?.goal;
			return mode?.mode === "goal" && goal?.status === "active" && goal.id !== undefined && !beforeGoals.has(goal.id);
		};
		await sleep(200);
		tmux(socketPath, ["send-keys", "-t", TMUX_SESSION, "-l", "/goal Second goal"]);
		await sleep(500);
		tmux(socketPath, ["send-keys", "-t", TMUX_SESSION, "Enter"]);
		await sleep(800);
		if (!hasNewGoal()) tmux(socketPath, ["send-keys", "-t", TMUX_SESSION, "Enter"]);
		await waitFor(() => (hasNewGoal() ? true : undefined), 15_000);
		let secondNudgeCount = 0;
		try {
			secondNudgeCount = await waitFor(
				() => {
					const count = watchdogNudges(readSessionMessages(sessionPath)).length;
					return count >= 2 ? count : undefined;
				},
				8_000,
			);
		} catch {
			secondNudgeCount = watchdogNudges(readSessionMessages(sessionPath)).length;
		}
		const messages = readSessionMessages(sessionPath);
		const nudgeCount = watchdogNudges(messages).length;
		return {
			scenario,
			extension: extensionPath,
			status: nudgeCount >= 2 ? "clean" : "reproduced",
			details: {
				session: sessionPath,
				nudgeCount,
				secondNudgeCount,
				messageCount: messages.length,
				paneTail: capturePane(socketPath).slice(-1000),
			},
		};
	} catch (err) {
		throw new Error(`${err instanceof Error ? err.message : String(err)}\nPane:\n${capturePane(socketPath)}`);
	} finally {
		if (socketPath) stopTmux(socketPath);
		await model.stop();
	}
}

async function runResumed(runDir: string, extensionPath: string): Promise<ScenarioResult> {
	const model = await startScriptedServer(runDir, "goal-complete");
	let socketPath = "";
	try {
		const dirs = writeAgentDir(runDir, model.port);
		socketPath = launchOmp(runDir, dirs.agentDir, dirs.sessionsDir, dirs.cwd, extensionPath, {
			kind: "goal",
			objective: "Reproduce resumed completed goal",
		});
		const sessionPath = await waitForSessionFile(dirs.sessionsDir);
		await waitFor(
			() => {
				const mode = lastModeChange(sessionPath);
				const goal = (mode?.data as { goal?: { status?: string } } | undefined)?.goal;
				return mode?.mode === "goal" && goal?.status === "complete" ? true : undefined;
			},
			15_000,
			50,
		);
		const panePid = Number(tmux(socketPath, ["display-message", "-p", "-t", TMUX_SESSION, "#{pane_pid}"]).trim());
		if (panePid > 1) process.kill(panePid, "SIGKILL");
		stopTmux(socketPath);
		socketPath = "";
		await sleep(300);
		const journalMode = lastModeChange(sessionPath);
		const journalGoal = (journalMode?.data as { goal?: { status?: string } } | undefined)?.goal;
		if (journalMode?.mode !== "goal" || journalGoal?.status !== "complete") {
			throw new Error(`expected journal to end at completed goal, got ${JSON.stringify(journalMode)}`);
		}
		model.setMode("stream-text");
		socketPath = launchOmp(runDir, dirs.agentDir, dirs.sessionsDir, dirs.cwd, extensionPath, {
			kind: "resume",
			sessionPath,
		});
		const resumeDeadline = Date.now() + 4_500;
		let nudgesBeforeEsc = 0;
		while (Date.now() < resumeDeadline) {
			nudgesBeforeEsc = watchdogNudges(readSessionMessages(sessionPath)).length;
			if (nudgesBeforeEsc > 0) break;
			await sleep(100);
		}
		if (nudgesBeforeEsc === 0) {
			return {
				scenario: "resumed",
				extension: extensionPath,
				status: "clean",
				details: {
					session: sessionPath,
					aborted: false,
					nudgesBeforeEsc: 0,
					postAbortNudges: 0,
					totalNudges: 0,
					messageCount: readSessionMessages(sessionPath).length,
				},
			};
		}
		const streaming = await waitForPaneText(socketPath, "streaming", 10_000);
		if (!streaming) {
			throw new Error(`resumed session did not stream output.\nPane:\n${capturePane(socketPath)}`);
		}
		await sleep(250);
		tmux(socketPath, ["send-keys", "-t", TMUX_SESSION, "Escape"]);
		await sleep(3_500);
		const messages = readSessionMessages(sessionPath);
		const aborted = messages.some(
			m => m.role === "assistant" && m.stopReason === "aborted" && m.errorMessage === "Interrupted by user",
		);
		const afterAbort = postAbortWatchdogNudges(messages);
		const status = !aborted ? "inconclusive" : afterAbort.length > 0 ? "reproduced" : "clean";
		return {
			scenario: "resumed",
			extension: extensionPath,
			status,
			details: {
				session: sessionPath,
				aborted,
				nudgesBeforeEsc,
				postAbortNudges: afterAbort.length,
				totalNudges: watchdogNudges(messages).length,
				messageCount: messages.length,
			},
		};
	} catch (err) {
		throw new Error(`${err instanceof Error ? err.message : String(err)}\nPane:\n${capturePane(socketPath)}`);
	} finally {
		if (socketPath) stopTmux(socketPath);
		await model.stop();
	}
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			scenario: { type: "string", default: "esc" },
			extension: { type: "string" },
			"extension-ref": { type: "string" },
			out: { type: "string" },
			"llama-swap-dir": { type: "string" },
			expect: { type: "string" },
			json: { type: "boolean", default: false },
		},
	});
	const scenario = values.scenario as Scenario;
	if (!["baseline", "esc", "cap", "resumed", "cycle-complete", "cycle-drop"].includes(scenario)) {
		throw new Error(`Unknown scenario: ${scenario}`);
	}
	const llamaSwapDir = values["llama-swap-dir"]
		? resolve(values["llama-swap-dir"])
		: process.env.LLAMA_SWAP_DIR
			? resolve(process.env.LLAMA_SWAP_DIR)
			: resolve(homedir(), "repos/llm-inference/llama-swap");
	const runDir = createRunDir(values.out as string | undefined, scenario);
	const extensionPath = resolveExtensionPath(
		runDir,
		values["extension-ref"] as string | undefined,
		values.extension as string | undefined,
	);
	let result: ScenarioResult;
	if (scenario === "baseline") {
		result = await runBaseline(runDir, extensionPath, llamaSwapDir);
	} else if (scenario === "esc") {
		result = await runEsc(runDir, extensionPath, llamaSwapDir);
	} else if (scenario === "cap") {
		result = await runCap(runDir, extensionPath);
	} else if (scenario === "cycle-complete") {
		result = await runCycle(runDir, extensionPath, false);
	} else if (scenario === "cycle-drop") {
		result = await runCycle(runDir, extensionPath, true);
	} else {
		result = await runResumed(runDir, extensionPath);
	}
	const output = { runDir, ...result };
	writeFileSync(join(runDir, "result.json"), `${JSON.stringify(output, null, 2)}\n`);
	console.log(
		values.json
			? JSON.stringify(output, null, 2)
			: `${scenario}: ${result.status}\n${JSON.stringify(result.details, null, 2)}\nrunDir: ${runDir}`,
	);
	const expected = values.expect as string | undefined;
	if (expected && result.status !== expected) {
		process.exitCode = 1;
	}
}

main().catch(err => {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
});
