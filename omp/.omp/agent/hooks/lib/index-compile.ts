import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { boundedDeadlineTimeout, isDeadlineBelow } from "./adapters.ts";
import type { GateFinding } from "./quality.ts";

export const INDEX_COMPILE_TIMEOUT_MS = 10_000;
const KILLED_TIMEOUT_RE = /\btimed out\b|ETIMEDOUT|SIGTERM|SIGKILL/i;
const SELF_TIMEOUT_RE = /exceeded analysisTimeoutMs \d+|panic: test timed out after \S+/i;

export interface IndexCompileScope {
	repoRoot: string;
	source: "index" | "worktree";
	deadlineMs?: number;
}

export function isExecTimeout(code: number, detail: string, elapsedMs: number, timeout: number): boolean {
	if (SELF_TIMEOUT_RE.test(detail)) return true;
	if (code >= 0 && code < 128) return false;
	return KILLED_TIMEOUT_RE.test(detail) || (timeout > 0 && elapsedMs >= timeout * 0.8);
}

function skipFinding(pkg: string, reason: string): GateFinding {
	return {
		pkg,
		severity: "advisory",
		category: "index-compile-skipped",
		message: `index Go compile check skipped (${reason})`,
	};
}

async function execGitStep(
	pi: ExtensionAPI,
	cwd: string,
	args: string[],
): Promise<{ ok: boolean; stdout: string; detail: string }> {
	const res = await pi.exec("git", args, { cwd }).catch(err => ({
		code: 1,
		stdout: "",
		stderr: err instanceof Error ? err.message : String(err),
	}));
	if (res.code === 0) return { ok: true, stdout: res.stdout, detail: "" };
	const raw = (res.stderr || res.stdout || `exit code ${res.code}`).trim();
	const detail = raw.split("\n")[0]?.trim() || `exit code ${res.code}`;
	return { ok: false, stdout: res.stdout, detail };
}

function isDirtyGoInPkgs(porcelainLine: string, goPkgs: string[]): boolean {
	if (porcelainLine.length < 4 || porcelainLine[1] === " ") return false;
	const rawPath = porcelainLine.slice(3).trim();
	const target = rawPath.includes(" -> ") ? rawPath.split(" -> ").pop()!.trim() : rawPath;
	if (!target.endsWith(".go")) return false;
	const dir = dirname(target);
	return goPkgs.some(pkg => pkg === "." || dir === pkg || dir.startsWith(`${pkg}/`));
}

async function hasDirtyWorkingGoFiles(
	pi: ExtensionAPI,
	repoRoot: string,
	goPkgs: string[],
): Promise<{ dirty: boolean; skipReason?: string }> {
	const status = await execGitStep(pi, repoRoot, ["status", "--porcelain", "--untracked-files=all"]);
	if (!status.ok) return { dirty: false, skipReason: "git status failed" };
	const lines = status.stdout.trim() ? status.stdout.split("\n") : [];
	return { dirty: lines.some(line => isDirtyGoInPkgs(line, goPkgs)) };
}

async function prepareIndexWorktree(
	pi: ExtensionAPI,
	repoRoot: string,
	tmpDir: string,
	wtDir: string,
): Promise<{ worktreeDir: string | null; skipReason?: string }> {
	const addRes = await execGitStep(pi, repoRoot, ["worktree", "add", "--detach", wtDir, "HEAD"]);
	if (!addRes.ok) return { worktreeDir: null, skipReason: `worktree setup failed: ${addRes.detail}` };
	const diffRes = await execGitStep(pi, repoRoot, ["diff", "--cached", "--binary", "HEAD"]);
	if (!diffRes.ok) return { worktreeDir: null, skipReason: `worktree setup failed: ${diffRes.detail}` };
	if (!diffRes.stdout) return { worktreeDir: wtDir };
	const patchFile = join(tmpDir, "index.patch");
	writeFileSync(patchFile, diffRes.stdout, "utf8");
	const applyRes = await execGitStep(pi, wtDir, ["apply", "--allow-empty", patchFile]);
	if (!applyRes.ok) return { worktreeDir: null, skipReason: `worktree setup failed: ${applyRes.detail}` };
	return { worktreeDir: wtDir };
}

function findGoModuleRelDir(rootDir: string, pkg: string): string | null {
	let cur = pkg === "." ? "" : pkg;
	for (;;) {
		const dir = cur ? join(rootDir, ...cur.split("/")) : rootDir;
		if (existsSync(join(dir, "go.mod"))) return cur;
		if (!cur) return null;
		const slash = cur.lastIndexOf("/");
		cur = slash >= 0 ? cur.slice(0, slash) : "";
	}
}

function resolveGoCompileTarget(wtDir: string, pkg: string): { cwd: string; target: string } | null {
	if (pkg !== "." && !existsSync(join(wtDir, ...pkg.split("/")))) return null;
	const modRel = findGoModuleRelDir(wtDir, pkg);
	if (modRel === null) return null;
	const cwd = modRel ? join(wtDir, ...modRel.split("/")) : wtDir;
	const relPkg = modRel ? (pkg === modRel ? "." : pkg.slice(modRel.length + 1)) : pkg;
	return { cwd, target: relPkg === "." ? "." : `./${relPkg}` };
}

async function compileWorktreeGoPkg(
	pi: ExtensionAPI,
	wtDir: string,
	pkg: string,
	outBin: string,
	failureMessage: string,
	deadlineMs?: number,
): Promise<GateFinding | null> {
	const resolved = resolveGoCompileTarget(wtDir, pkg);
	if (!resolved) return null;
	const timeout = boundedDeadlineTimeout(deadlineMs, INDEX_COMPILE_TIMEOUT_MS);
	const startedAt = Date.now();
	const res = await pi.exec("go", ["test", "-c", "-o", outBin, resolved.target], {
		cwd: resolved.cwd,
		timeout,
	}).catch(err => ({
		code: -1,
		stdout: "",
		stderr: err instanceof Error ? err.message : String(err),
	}));
	if (res.code === 0) return null;
	const detail = (res.stderr || res.stdout || "").trim();
	if (isExecTimeout(res.code, detail, Date.now() - startedAt, timeout)) {
		return skipFinding(pkg, "go test -c timed out");
	}
	const lines = detail.split("\n").map(l => l.trim()).filter(Boolean);
	return {
		pkg,
		severity: "universal",
		category: "compile",
		message: failureMessage,
		details: lines.length > 0 ? lines.slice(0, 8) : [`go test -c ${resolved.target} exited with code ${res.code}`],
	};
}

async function compileWorktreePkgs(
	pi: ExtensionAPI,
	wtDir: string,
	tmpDir: string,
	goPkgs: string[],
	failureMessage: string,
	deadlineMs?: number,
): Promise<GateFinding[]> {
	const findings: GateFinding[] = [];
	for (const pkg of goPkgs) {
		if (isDeadlineBelow(deadlineMs, 2_000)) {
			findings.push(skipFinding(pkg, "commit gate deadline reached"));
			continue;
		}
		const finding = await compileWorktreeGoPkg(
			pi,
			wtDir,
			pkg,
			join(tmpDir, "pkg.test"),
			failureMessage,
			deadlineMs,
		);
		if (finding) findings.push(finding);
	}
	return findings;
}

async function removeTempWorktree(pi: ExtensionAPI, repoRoot: string, tmpDir: string, wtDir: string): Promise<void> {
	await pi.exec("git", ["worktree", "remove", "--force", wtDir], { cwd: repoRoot }).catch(() => {});
	rmSync(tmpDir, { recursive: true, force: true });
}

export async function checkIndexGoCompile(
	pi: ExtensionAPI,
	scope: IndexCompileScope,
	goPkgs: string[],
): Promise<GateFinding[]> {
	const validPkgs = scope.source === "index" ? goPkgs.filter(pkg => findGoModuleRelDir(scope.repoRoot, pkg) !== null) : [];
	if (validPkgs.length === 0) return [];
	const dirtyStatus = await hasDirtyWorkingGoFiles(pi, scope.repoRoot, validPkgs);
	if (dirtyStatus.skipReason) return [skipFinding(validPkgs[0], dirtyStatus.skipReason)];
	if (!dirtyStatus.dirty) return [];
	if (isDeadlineBelow(scope.deadlineMs, 2_000)) return [skipFinding(validPkgs[0], "commit gate deadline reached")];
	const tmpDir = mkdtempSync(join(tmpdir(), "qg-idx-compile-"));
	const wtDir = join(tmpDir, "wt");
	try {
		const prepared = await prepareIndexWorktree(pi, scope.repoRoot, tmpDir, wtDir);
		if (!prepared.worktreeDir) {
			return [skipFinding(validPkgs[0], prepared.skipReason ?? "worktree setup failed")];
		}
		return await compileWorktreePkgs(
			pi,
			prepared.worktreeDir,
			tmpDir,
			validPkgs,
			"staged index snapshot fails to compile (unstaged/untracked .go changes remain in working tree)",
			scope.deadlineMs,
		);
	} finally {
		await removeTempWorktree(pi, scope.repoRoot, tmpDir, wtDir);
	}
}

export async function checkHeadGoCompile(
	pi: ExtensionAPI,
	repoRoot: string,
	goPkgs: string[],
): Promise<GateFinding[]> {
	const validPkgs = goPkgs.filter(pkg => findGoModuleRelDir(repoRoot, pkg) !== null);
	if (validPkgs.length === 0) return [];
	const tmpDir = mkdtempSync(join(tmpdir(), "qg-head-compile-"));
	const wtDir = join(tmpDir, "wt");
	try {
		const addRes = await execGitStep(pi, repoRoot, ["worktree", "add", "--detach", wtDir, "HEAD"]);
		if (!addRes.ok) return [];
		const findings = await compileWorktreePkgs(
			pi,
			wtDir,
			tmpDir,
			validPkgs,
			"committed HEAD snapshot fails to compile after partial commit",
		);
		return findings.filter(f => f.severity === "universal");
	} finally {
		await removeTempWorktree(pi, repoRoot, tmpDir, wtDir);
	}
}
