import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

export type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

export interface FakePiResult {
	pi: unknown;
	handlers: Map<string, Handler>;
	commands: Map<string, (args: string, ctx: unknown) => Promise<void>>;
	calls: Array<{ cmd: string; args: string[]; cwd: string }>;
}

export function runCommand(cwd: string, cmd: string, args: string[]): ExecResult {
	try {
		const stdout = execFileSync(cmd, args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { code: 0, stdout: String(stdout), stderr: "" };
	} catch (err) {
		const failure = err as {
			status?: number;
			stdout?: string | Buffer;
			stderr?: string | Buffer;
			message?: string;
		};
		return {
			code: failure.status ?? 1,
			stdout: failure.stdout ? String(failure.stdout) : "",
			stderr: failure.stderr ? String(failure.stderr) : (failure.message ?? ""),
		};
	}
}

export function gitRun(cwd: string, args: string[]): string {
	const res = runCommand(cwd, "git", args);
	if (res.code !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
	}
	return res.stdout;
}

export function initRepo(files: Record<string, string>): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "quality-harness-")));
	gitRun(root, ["init", "-q"]);
	gitRun(root, ["config", "user.email", "test@example.com"]);
	gitRun(root, ["config", "user.name", "Test"]);
	gitRun(root, ["config", "commit.gpgsign", "false"]);
	for (const [rel, content] of Object.entries(files)) {
		writeRepoFile(root, rel, content);
	}
	if (Object.keys(files).length > 0) {
		gitRun(root, ["add", "-A"]);
		gitRun(root, ["commit", "-q", "-m", "init"]);
	}
	return root;
}

export function writeRepoFile(root: string, rel: string, content: string): void {
	const file = join(root, ...rel.split("/"));
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content, "utf8");
}

export function stageRepoFile(root: string, rel: string, content: string): void {
	writeRepoFile(root, rel, content);
	gitRun(root, ["add", "--", rel]);
}

export function makePi(
	options: {
		astcheck?: (args: string[], cwd: string) => ExecResult;
		exec?: (cmd: string, args: string[], cwd: string) => ExecResult | undefined;
	} = {},
): FakePiResult {
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const calls: Array<{ cmd: string; args: string[]; cwd: string }> = [];
	const pi = {
		registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			commands.set(name, def.handler);
		},
		on(name: string, fn: Handler) {
			handlers.set(name, fn);
		},
		async exec(cmd: string, args: string[], opts?: { cwd?: string }): Promise<ExecResult> {
			const cwd = opts?.cwd ?? "";
			calls.push({ cmd, args, cwd });
			if (options.exec) {
				const handled = options.exec(cmd, args, cwd);
				if (handled) return handled;
			}
			if (cmd === "astcheck") {
				if (options.astcheck) return options.astcheck(args, cwd);
				return { code: 0, stdout: JSON.stringify(astReport()), stderr: "" };
			}
			return runCommand(cwd, cmd, args);
		},
	};
	return { pi, handlers, commands, calls };
}

export interface RawAstReportOptions {
	production_lines?: number;
	prod_types?: Array<Record<string, unknown>>;
	functions?: Array<Record<string, unknown>>;
	single_use_structs?: Array<Record<string, unknown>>;
	spaced_subtests?: Array<Record<string, unknown>>;
	nolints?: Array<Record<string, unknown>>;
	test_skips?: Array<Record<string, unknown>>;
	dead_unexported?: Array<Record<string, unknown>>;
	rule_findings?: Array<Record<string, unknown>>;
}

export function astReport(options: RawAstReportOptions = {}): Record<string, unknown> {
	return {
		production_lines: options.production_lines ?? 0,
		...(options.prod_types ? { prod_types: options.prod_types } : {}),
		functions: options.functions ?? [],
		single_use_structs: options.single_use_structs ?? [],
		spaced_subtests: options.spaced_subtests ?? [],
		nolints: options.nolints ?? [],
		test_skips: options.test_skips ?? [],
		dead_unexported: options.dead_unexported ?? [],
		rule_findings: options.rule_findings ?? [],
	};
}
