import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { findExecutableIn, findRepoToolSourceDir, goInstallDirs } from "./adapters.ts";

const FAILED_PREFIX = "[astcheck-install]";

function newestSourceMtime(dir: string): number {
	const dirs = [dir];
	const sharedDir = join(dirname(dir), "endpointcheck");
	if (existsSync(sharedDir)) dirs.push(sharedDir);
	let newest = 0;
	for (const cur of dirs) {
		for (const entry of readdirSync(cur, { withFileTypes: true })) {
			if (!entry.isFile() || (!entry.name.endsWith(".go") && entry.name !== "go.mod")) continue;
			const mtime = statSync(join(cur, entry.name)).mtimeMs;
			if (mtime > newest) newest = mtime;
		}
	}
	return newest;
}

function isBinaryFresh(binary: string | null, sourceMtime: number): boolean {
	if (!binary) return false;
	try {
		return statSync(binary).mtimeMs >= sourceMtime;
	} catch {
		return false;
	}
}

function formatInstallError(toolName: string, sourceDir: string, res: { code: number; stderr?: unknown }): string {
	const stderr = typeof res.stderr === "string" ? res.stderr.trim() : "";
	const detail = stderr ? stderr.split("\n")[0] : `exit code ${res.code}`;
	return `${FAILED_PREFIX} failed to install ${toolName}: ${detail}. Run "make -C ${dirname(dirname(sourceDir))} install-tools".`;
}

export async function ensureGoTool(pi: ExtensionAPI, toolName: "astcheck" | "shcheck"): Promise<string | null> {
	const sourceDir = findRepoToolSourceDir(toolName, "go.mod");
	if (!sourceDir) return null;

	const searchDirs = [...(process.env.PATH ?? "").split(":"), ...goInstallDirs()];
	if (isBinaryFresh(findExecutableIn(searchDirs, toolName), newestSourceMtime(sourceDir))) return null;

	const res = await pi.exec("go", ["-C", sourceDir, "install", "."], { cwd: dirname(sourceDir) }).catch(err => ({
		code: 1,
		stdout: "",
		stderr: err instanceof Error ? err.message : String(err),
	}));
	if (res.code !== 0) return formatInstallError(toolName, sourceDir, res);
	if (!findExecutableIn(searchDirs, toolName)) {
		return `${FAILED_PREFIX} installed ${toolName} but neither PATH nor the Go bin directory holds it.`;
	}
	return null;
}

export async function ensureAstcheck(pi: ExtensionAPI): Promise<string | null> {
	return ensureGoTool(pi, "astcheck");
}
