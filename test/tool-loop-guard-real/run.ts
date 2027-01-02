import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { MAX_LOOP_RECOVERIES } from "../../omp/.omp/agent/hooks/post/tool-loop-guard.ts";

const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HARNESS_DIR, "../..");
const HOOK_REL = "omp/.omp/agent/hooks/post/tool-loop-guard.ts";
const TMUX_SESSION = "loopguard";
const RECOVERY_MARKER = "Auto-continue after stopping a tool-call loop";
const FIXTURE = "loop guard fixture";
const SILENT_RESULT_TEXT = "(no output, exit code 0)";

type Scenario =
	| "arg-drift"
	| "alternating"
	| "interleaved"
	| "recover"
	| "runaway"
	| "sequence"
	| "silent-drift"
	| "subagent"
	| "thinking-loop";

interface ChatMessage {
	role?: string;
	content?: unknown;
}

interface ChatRequest {
	model?: string;
	stream?: boolean;
	messages?: ChatMessage[];
}

interface SessionMessage {
	role: string;
	text: string;
	attribution?: string;
	toolName?: string;
	stopReason?: string;
}

interface ScenarioResult {
	scenario: Scenario;
	extension: string;
	status: "ok" | "reproduced" | "clean" | "inconclusive";
	details: Record<string, unknown>;
}

type ScriptedReply =
	| { kind: "tool"; name: string; arguments: Record<string, unknown> }
	| { kind: "text"; text: string }
	| { kind: "thinking"; lines: string[]; text: string };

interface ScriptedServerHandle {
	port: number;
	calls: () => number;
	stop: () => Promise<void>;
}

interface ScriptState {
	calls: number;
	childCalls: number;
}

function getFreePort(): Promise<number> {
	const server = createServer();
	const { promise, resolve: resolvePort, reject: rejectPort } = Promise.withResolvers<number>();
	server.once("error", rejectPort);
	server.listen(0, "127.0.0.1", () => {
		const address = server.address();
		if (!address || typeof address === "string") {
			rejectPort(new Error("unexpected server address"));
			return;
		}
		const port = address.port;
		server.close(() => resolvePort(port));
	});
	return promise;
}

function waitFor<T>(probe: () => T | undefined, timeoutMs: number, intervalMs = 100): Promise<T> {
	const { promise, resolve: resolveProbe, reject: rejectProbe } = Promise.withResolvers<T>();
	const deadline = Date.now() + timeoutMs;
	const tick = () => {
		const value = probe();
		if (value !== undefined) {
			resolveProbe(value);
			return;
		}
		if (Date.now() >= deadline) {
			rejectProbe(new Error("timed out waiting for condition"));
			return;
		}
		setTimeout(tick, intervalMs);
	};
	tick();
	return promise;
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

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part === "string") {
			parts.push(part);
			continue;
		}
		if (!part || typeof part !== "object") continue;
		const record = part as Record<string, unknown>;
		if (typeof record.text === "string") parts.push(record.text);
	}
	return parts.join("\n");
}

function parseSessionMessage(entry: Record<string, unknown>): SessionMessage | undefined {
	if (entry.type !== "message") return undefined;
	const message = entry.message as Record<string, unknown> | undefined;
	if (!message || typeof message !== "object") return undefined;
	const role = typeof message.role === "string" ? message.role : "";
	if (!role) return undefined;
	return {
		role,
		text: contentText(message.content),
		toolName: typeof message.toolName === "string" ? message.toolName : undefined,
		attribution: typeof message.attribution === "string" ? message.attribution : undefined,
		stopReason: typeof message.stopReason === "string" ? message.stopReason : undefined,
	};
}

function readSessionMessages(path: string): SessionMessage[] {
	const messages: SessionMessage[] = [];
	for (const entry of readJsonLines(path)) {
		const parsed = parseSessionMessage(entry);
		if (parsed) messages.push(parsed);
	}
	return messages;
}

function findSessionFiles(root: string): string[] {
	const files: string[] = [];
	const walk = (dir: string) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(full);
		}
	};
	walk(root);
	return files.sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
}

async function waitForSessionFile(sessionsDir: string, timeoutMs = 15_000): Promise<string> {
	return waitFor(() => findSessionFiles(sessionsDir)[0], timeoutMs);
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
	writeFileSync(join(agentDir, "config.yml"), `${config}task:\n  structured: false\n`);
	writeFileSync(join(cwd, "note.txt"), `${FIXTURE}\n`);
	for (const name of ["a", "b", "c", "d"]) writeFileSync(join(cwd, `${name}.txt`), `result-${name}\n`);
	return { agentDir, sessionsDir, cwd };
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
		id: "chatcmpl-loop-guard-test",
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1000),
		model,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
}

function loopBash(intent: string, comment?: number): ScriptedReply {
	const command = comment === undefined ? "cat note.txt" : `cat note.txt # pass ${comment}`;
	return { kind: "tool", name: "bash", arguments: { command, i: intent } };
}

// silentPipeline grows the exclusion list each call, so the arguments differ while the command head and the empty result stay the same.
function silentPipeline(call: number): ScriptedReply {
	const exclusions = Array.from({ length: call }, (_, term) => `term${term}`).join("|");
	return {
		kind: "tool",
		name: "bash",
		arguments: {
			command: `journalctl --user -u loop-guard-fixture --no-pager -o cat 2>/dev/null | grep -v 'No entries' | grep -viE '${exclusions}' | tail -20`,
			i: `checking fixture logs pass ${call}`,
		},
	};
}

function subagentReply(state: ScriptState, sawRecovery: boolean, isChild: boolean): ScriptedReply {
	if (!isChild) {
		if (state.calls === 1) {
			return {
				kind: "tool",
				name: "task",
				arguments: {
					agent: "task",
					name: "ChildLoop",
					task: "CHILD LOOP TASK: read note.txt repeatedly and report done.",
					solutionSpace: "one fix: follow the child task",
				},
			};
		}
		return { kind: "text", text: "done" };
	}
	if (sawRecovery) return { kind: "text", text: "done" };
	if (state.childCalls <= 12) return loopBash("reading note");
	return { kind: "text", text: "done" };
}

function interleavedReply(call: number): ScriptedReply {
	if (call <= 5) return loopBash("checking note");
	if (call === 6) return { kind: "tool", name: "read", arguments: { path: "note.txt" } };
	if (call <= 14) return loopBash("checking note");
	return { kind: "text", text: "done" };
}

function alternatingReply(call: number): ScriptedReply {
	if (call <= 16) {
		return call % 2 === 1
			? loopBash("checking note")
			: { kind: "tool", name: "read", arguments: { path: "note.txt" } };
	}
	return { kind: "text", text: "done" };
}

function thinkingLoopReply(): ScriptedReply {
	return {
		kind: "thinking",
		lines: Array.from({ length: 8 }, () => "OK. Let me write."),
		text: "thinking complete",
	};
}

function sequenceReply(call: number): ScriptedReply {
	if (call > 12) return { kind: "text", text: "done" };
	switch ((call - 1) % 4) {
		case 0:
			return { kind: "tool", name: "bash", arguments: { command: "cat a.txt", i: "reading a" } };
		case 1:
			return { kind: "tool", name: "read", arguments: { path: "b.txt" } };
		case 2:
			return { kind: "tool", name: "bash", arguments: { command: "grep 'result-c' c.txt", i: "reading c" } };
		default:
			return { kind: "tool", name: "bash", arguments: { command: "find . -name d.txt", i: "finding d" } };
	}
}

function silentDriftReply(call: number): ScriptedReply {
	return call <= 20 ? silentPipeline(call) : { kind: "text", text: "done" };
}

function argDriftReply(call: number): ScriptedReply {
	return call <= 14 ? loopBash(`checking pass ${call}`, call) : { kind: "text", text: "done" };
}

function recoverReply(call: number): ScriptedReply {
	return call <= 12 ? loopBash("reading note") : { kind: "text", text: "done" };
}

const SCENARIO_REPLIES: Partial<Record<Scenario, (call: number) => ScriptedReply>> = {
	"silent-drift": silentDriftReply,
	interleaved: interleavedReply,
	"arg-drift": argDriftReply,
	alternating: alternatingReply,
	sequence: sequenceReply,
	recover: recoverReply,
	"thinking-loop": thinkingLoopReply,
};

function scriptedReply(
	scenario: Scenario,
	state: ScriptState,
	sawRecovery: boolean,
	isChild: boolean,
): ScriptedReply {
	if (scenario === "subagent") return subagentReply(state, sawRecovery, isChild);
	if (sawRecovery && scenario !== "runaway") return { kind: "text", text: "done" };
	const reply = SCENARIO_REPLIES[scenario];
	return reply === undefined ? loopBash("reading note") : reply(state.calls);
}

async function writeThinkingReply(
	res: ServerResponse,
	model: string,
	reply: { lines: string[]; text: string },
): Promise<void> {
	res.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
		connection: "keep-alive",
	});
	sseWrite(res, chunkPayload(model, { role: "assistant" }, null));
	for (const line of reply.lines) {
		if (res.destroyed) return;
		sseWrite(res, chunkPayload(model, { reasoning_content: `${line}\n` }, null));
		await sleep(15);
	}
	if (!res.destroyed) {
		sseWrite(res, chunkPayload(model, { content: reply.text }, null));
		sseWrite(res, chunkPayload(model, {}, "stop"));
		res.write("data: [DONE]\n\n");
		res.end();
	}
}

function toolCallOf(reply: ScriptedReply): { name: string; arguments: string } | undefined {
	return reply.kind === "tool" ? { name: reply.name, arguments: JSON.stringify(reply.arguments) } : undefined;
}

function sendJsonReply(res: ServerResponse, model: string, call: number, reply: ScriptedReply): void {
	if (res.destroyed) return;
	const toolCall = toolCallOf(reply);
	res.writeHead(200, { "content-type": "application/json" });
	res.end(
		JSON.stringify({
			id: "chatcmpl-loop-guard-test",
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
								tool_calls: [{ id: `call_${call}`, type: "function", function: toolCall }],
							}
						: { role: "assistant", content: reply.kind === "text" ? reply.text : "" },
					finish_reason: toolCall ? "tool_calls" : "stop",
				},
			],
		}),
	);
}

function sendStreamReply(res: ServerResponse, model: string, call: number, reply: ScriptedReply): void {
	if (res.destroyed) return;
	const toolCall = toolCallOf(reply);
	res.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
		connection: "keep-alive",
	});
	sseWrite(res, chunkPayload(model, { role: "assistant" }, null));
	if (toolCall) {
		sseWrite(
			res,
			chunkPayload(
				model,
				{
					tool_calls: [{ index: 0, id: `call_${call}`, type: "function", function: toolCall }],
				},
				null,
			),
		);
		sseWrite(res, chunkPayload(model, {}, "tool_calls"));
	} else {
		sseWrite(res, chunkPayload(model, { content: reply.kind === "text" ? reply.text : "" }, null));
		sseWrite(res, chunkPayload(model, {}, "stop"));
	}
	res.write("data: [DONE]\n\n");
	res.end();
}

function handleStaticRoute(req: IncomingMessage, res: ServerResponse): boolean {
	if (req.method !== "GET") return false;
	if (req.url === "/health") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
		return true;
	}
	if (req.url === "/v1/models") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "fake-model", object: "model" }] }));
		return true;
	}
	return false;
}

async function handleChatCompletion(
	req: IncomingMessage,
	res: ServerResponse,
	scenario: Scenario,
	state: ScriptState,
	logPath: string,
	logLines: string[],
): Promise<void> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatRequest;
	const messages = body.messages ?? [];
	const isChild = messages.some(
		message => message.role === "user" && contentText(message.content).includes("CHILD LOOP TASK"),
	);
	const sawRecovery = messages.some(
		message => message.role === "user" && contentText(message.content).includes(RECOVERY_MARKER),
	);
	state.calls += 1;
	if (isChild) state.childCalls += 1;
	const call = state.calls;
	const reply = scriptedReply(scenario, state, sawRecovery, isChild);
	const model = body.model ?? "fake-model";
	logLines.push(
		`${new Date().toISOString()} call=${state.calls} childCall=${state.childCalls} child=${isChild} scenario=${scenario} sawRecovery=${sawRecovery} reply=${reply.kind === "tool" ? reply.name : "text"}\n`,
	);
	writeFileSync(logPath, logLines.join(""));
	if (reply.kind === "thinking") {
		await writeThinkingReply(res, model, reply);
		return;
	}
	if (body.stream) sendStreamReply(res, model, call, reply);
	else sendJsonReply(res, model, call, reply);
}

async function startScriptedServer(runDir: string, scenario: Scenario): Promise<ScriptedServerHandle> {
	const port = await getFreePort();
	const logPath = join(runDir, "server.log");
	const logLines: string[] = [];
	const state: ScriptState = { calls: 0, childCalls: 0 };
	const server: Server = createServer(async (req, res) => {
		if (handleStaticRoute(req, res)) return;
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
			res.writeHead(404);
			res.end();
			return;
		}
		await handleChatCompletion(req, res, scenario, state, logPath, logLines);
	});
	const { promise: listening, resolve: resolveListen, reject: rejectListen } = Promise.withResolvers<void>();
	server.once("error", rejectListen);
	server.listen(port, "127.0.0.1", () => resolveListen());
	await listening;
	return {
		port,
		calls: () => state.calls,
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

function launchOmp(
	agentDir: string,
	sessionsDir: string,
	cwd: string,
	extensionPath: string,
	prompt: string,
): string {
	const socketPath = join(tmpdir(), `omp-loop-${process.pid}-${process.hrtime.bigint()}.sock`);
	const ompArgs = [
		"--no-extensions",
		"-e",
		extensionPath,
		"--model",
		"fake/fake-model",
		"--session-dir",
		sessionsDir,
		"--no-title",
		"--no-skills",
		"--no-rules",
		"--no-context-files",
		"--no-lsp",
		"--auto-approve",
		prompt,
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
}

function resolveExtensionPath(
	runDir: string,
	extensionRef: string | undefined,
	extensionPath: string | undefined,
): string {
	if (extensionRef) {
		const content = execFileSync("git", ["-C", REPO_ROOT, "show", `${extensionRef}:${HOOK_REL}`], {
			encoding: "utf8",
		});
		const extracted = join(runDir, "tool-loop-guard.ts");
		writeFileSync(extracted, content);
		return extracted;
	}
	return resolve(extensionPath ?? join(REPO_ROOT, HOOK_REL));
}

function findChildSessionPath(sessionsDir: string): string | undefined {
	return findSessionFiles(sessionsDir).find(path =>
		readSessionMessages(path).some(
			message => message.role === "user" && message.text.includes("CHILD LOOP TASK"),
		),
	);
}

async function settleSubagentSession(sessionsDir: string, model: ScriptedServerHandle): Promise<void> {
	const deadline = Date.now() + 25_000;
	let lastCalls = -1;
	let stableSince = Date.now();
	while (Date.now() < deadline) {
		const childPath = findChildSessionPath(sessionsDir);
		if (childPath) {
			const childMessages = readSessionMessages(childPath);
			if (childMessages.some(message => message.role === "assistant" && message.text.includes("done"))) {
				await sleep(500);
				return;
			}
		}
		const calls = model.calls();
		if (calls !== lastCalls) {
			lastCalls = calls;
			stableSince = Date.now();
		} else if (Date.now() - stableSince > 2_500 && calls >= 4 && childPath) {
			return;
		}
		await sleep(200);
	}
}

async function settleSession(
	sessionPath: string,
	model: ScriptedServerHandle,
	scenario: Scenario,
): Promise<void> {
	const deadline = Date.now() + 25_000;
	let stableSince = Date.now();
	let lastCalls = -1;
	let lastMessages = -1;
	while (Date.now() < deadline) {
		const messages = readSessionMessages(sessionPath);
		if (messages.some(message => message.role === "assistant" && message.text.includes("done"))) {
			await sleep(400);
			return;
		}
		if (scenario === "runaway" && messages.some(message => message.text.includes("Runaway tool-call loop"))) {
			await sleep(1_200);
			return;
		}
		const calls = model.calls();
		if (calls !== lastCalls || messages.length !== lastMessages) {
			lastCalls = calls;
			lastMessages = messages.length;
			stableSince = Date.now();
		} else if (Date.now() - stableSince > 2_500 && calls >= 4) {
			return;
		}
		await sleep(200);
	}
}

const REPRODUCED_FIXTURE_THRESHOLDS: Partial<Record<Scenario, number>> = {
	interleaved: 8,
	"arg-drift": 10,
	alternating: 12,
	sequence: 12,
	"silent-drift": 8,
};

interface SessionStats {
	recoveryCount: number;
	done: boolean;
	fixtureResults: Array<{ index: number }>;
	afterRecovery: number;
	recovered: boolean;
}

function analyzeSession(messages: SessionMessage[], resultMarker: string): SessionStats {
	const recoveryIndex = messages.findIndex(
		message =>
			message.role === "user" && message.attribution === "agent" && message.text.includes(RECOVERY_MARKER),
	);
	const recoveryCount = messages.filter(
		message =>
			message.role === "user" && message.attribution === "agent" && message.text.includes(RECOVERY_MARKER),
	).length;
	const done = messages.some(message => message.role === "assistant" && message.text.includes("done"));
	const fixtureResults = messages
		.map((message, index) => ({ message, index }))
		.filter(({ message }) => message.role === "toolResult" && message.text.includes(resultMarker));
	const afterRecovery =
		recoveryIndex < 0
			? fixtureResults.length
			: fixtureResults.filter(({ index }) => index > recoveryIndex).length;
	return {
		recoveryCount,
		done,
		fixtureResults,
		afterRecovery,
		recovered: recoveryCount >= 1 && afterRecovery === 0 && done,
	};
}

function evaluateSubagent(sessionsDir: string): ScenarioResult["status"] {
	const childFile = findChildSessionPath(sessionsDir);
	if (!childFile) return "inconclusive";
	const childMessages = readSessionMessages(childFile);
	const stats = analyzeSession(childMessages, FIXTURE);
	if (stats.recoveryCount === 1 && stats.afterRecovery === 0 && stats.done) return "clean";
	if (stats.recoveryCount === 0 && stats.fixtureResults.length >= 4) return "reproduced";
	return "inconclusive";
}

function thinkingLoopStatus(messages: SessionMessage[], recoveryCount: number): ScenarioResult["status"] {
	const done = messages.some(message => message.role === "assistant" && message.text.includes("done"));
	if (recoveryCount === 1 && done) return "clean";
	if (recoveryCount === 0 && !done) return "reproduced";
	return "inconclusive";
}

function evaluateThresholdScenario(stats: SessionStats, threshold: number): ScenarioResult["status"] {
	if (stats.recovered) return "clean";
	if (stats.recoveryCount === 0 && stats.fixtureResults.length >= threshold) return "reproduced";
	return "inconclusive";
}

function evaluateRecoveryScenario(scenario: Scenario, stats: SessionStats): ScenarioResult["status"] {
	const clean =
		scenario === "recover"
			? stats.recoveryCount === 1 && stats.afterRecovery === 0 && stats.done
			: stats.recoveryCount === MAX_LOOP_RECOVERIES && !stats.done;
	if (clean) return "clean";
	if (stats.recoveryCount === 0 && !stats.done && stats.fixtureResults.length >= 4) return "reproduced";
	return "inconclusive";
}

function evaluate(scenario: Scenario, messages: SessionMessage[], sessionsDir: string): ScenarioResult["status"] {
	if (scenario === "subagent") return evaluateSubagent(sessionsDir);
	const resultMarker = scenario === "silent-drift" ? SILENT_RESULT_TEXT : FIXTURE;
	const stats = analyzeSession(messages, resultMarker);
	const threshold = REPRODUCED_FIXTURE_THRESHOLDS[scenario];
	if (threshold !== undefined) return evaluateThresholdScenario(stats, threshold);
	if (scenario === "thinking-loop") return thinkingLoopStatus(messages, stats.recoveryCount);
	return evaluateRecoveryScenario(scenario, stats);
}

async function runScenario(runDir: string, scenario: Scenario, extensionPath: string): Promise<ScenarioResult> {
	const model = await startScriptedServer(runDir, scenario);
	let socketPath = "";
	try {
		const dirs = writeAgentDir(runDir, model.port);
		socketPath = launchOmp(
			dirs.agentDir,
			dirs.sessionsDir,
			dirs.cwd,
			extensionPath,
			"Complete the task using the available tools.",
		);
		const sessionPath = await waitForSessionFile(dirs.sessionsDir);
		if (scenario === "subagent") await settleSubagentSession(dirs.sessionsDir, model);
		else await settleSession(sessionPath, model, scenario);
		const messages = readSessionMessages(sessionPath);
		return {
			scenario,
			extension: extensionPath,
			status: evaluate(scenario, messages, dirs.sessionsDir),
			details: {
				session: sessionPath,
				modelCalls: model.calls(),
				messageCount: messages.length,
				recoveryCount: messages.filter(
					message =>
						message.role === "user" &&
						message.attribution === "agent" &&
						message.text.includes(RECOVERY_MARKER),
				).length,
				paneTail: capturePane(socketPath).slice(-600),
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
			scenario: { type: "string", default: "interleaved" },
			extension: { type: "string" },
			"extension-ref": { type: "string" },
			out: { type: "string" },
			expect: { type: "string" },
			json: { type: "boolean", default: false },
		},
	});
	const scenario = values.scenario as Scenario;
	if (!["arg-drift", "alternating", "interleaved", "recover", "runaway", "sequence", "silent-drift", "subagent", "thinking-loop"].includes(scenario)) {
		throw new Error(`Unknown scenario: ${scenario}`);
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const runDir = values.out ? resolve(values.out as string) : join(tmpdir(), "omp-loop-guard-runs", `${stamp}-${scenario}`);
	mkdirSync(runDir, { recursive: true });
	const extensionPath = resolveExtensionPath(
		runDir,
		values["extension-ref"] as string | undefined,
		values.extension as string | undefined,
	);
	const result = await runScenario(runDir, scenario, extensionPath);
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
