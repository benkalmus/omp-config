import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAILED_PREFIX = "[astcheck-install]";

function findSourceDir(): string | null {
	let dir: string;
	try {
		dir = dirname(realpathSync(fileURLToPath(import.meta.url)));
	} catch {
		return null;
	}
	for (let depth = 0; depth < 8; depth++) {
		const candidate = join(dir, "tools", "astcheck");
		if (existsSync(join(candidate, "go.mod"))) return candidate;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

function newestSourceMtime(dir: string): number {
	let newest = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile() || (!entry.name.endsWith(".go") && entry.name !== "go.mod")) continue;
		const mtime = statSync(join(dir, entry.name)).mtimeMs;
		if (mtime > newest) newest = mtime;
	}
	return newest;
}

function findOnPath(): string | null {
	for (const dir of (process.env.PATH ?? "").split(":")) {
		if (!dir) continue;
		const candidate = join(dir, "astcheck");
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

export async function ensureAstcheck(pi: ExtensionAPI): Promise<string | null> {
	const sourceDir = findSourceDir();
	if (!sourceDir) return null;

	const sourceMtime = newestSourceMtime(sourceDir);
	const binary = findOnPath();
	if (binary) {
		try {
			if (statSync(binary).mtimeMs >= sourceMtime) return null;
		} catch {
			// Rebuild below when the binary cannot be inspected.
		}
	}

	const res = await pi.exec("go", ["-C", sourceDir, "install", "."], { cwd: dirname(sourceDir) }).catch(err => ({
		code: 1,
		stdout: "",
		stderr: err instanceof Error ? err.message : String(err),
	}));
	if (res.code !== 0) {
		const stderr = "stderr" in res && typeof res.stderr === "string" ? res.stderr.trim() : "";
		const detail = stderr ? stderr.split("\n")[0] : `exit code ${res.code}`;
		const repoRoot = dirname(dirname(sourceDir));
		return `${FAILED_PREFIX} failed to install astcheck: ${detail}. Run "make -C ${repoRoot} install-tools".`;
	}
	if (!findOnPath()) {
		return `${FAILED_PREFIX} installed astcheck but it is not on PATH. Add "$(go env GOPATH)/bin" to PATH.`;
	}
	return null;
}
