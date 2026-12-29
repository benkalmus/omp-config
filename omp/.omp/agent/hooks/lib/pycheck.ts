import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAILED_PREFIX = "[pycheck-install]";

function findSourceDir(): string | null {
	let dir: string;
	try {
		dir = dirname(realpathSync(fileURLToPath(import.meta.url)));
	} catch {
		return null;
	}
	for (let depth = 0; depth < 8; depth++) {
		const candidate = join(dir, "tools", "pycheck");
		if (existsSync(join(candidate, "pycheck.py"))) return candidate;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

function newestSourceMtime(dir: string): number {
	let newest = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile() || (!entry.name.endsWith(".py") && !entry.name.endsWith(".pyi"))) continue;
		const mtime = statSync(join(dir, entry.name)).mtimeMs;
		if (mtime > newest) newest = mtime;
	}
	return newest;
}

function destinationFor(binary: string | null): string | null {
	if (binary && binary.includes(join("go", "bin"))) return binary;
	for (const dir of (process.env.PATH ?? "").split(":")) {
		if (!dir) continue;
		const candidate = join(dir, "pycheck");
		if (existsSync(candidate)) return candidate;
	}
	const goBin = process.env.GOBIN;
	if (goBin) return join(goBin, "pycheck");
	const gopath = process.env.GOPATH;
	if (gopath) return join(gopath, "bin", "pycheck");
	return null;
}

function ensureCopied(source: string, destination: string): string | null {
	try {
		mkdirSync(dirname(destination), { recursive: true });
		copyFileSync(source, destination);
		chmodSync(destination, 0o755);
	} catch (err) {
		return `${FAILED_PREFIX} failed to install pycheck: ${err instanceof Error ? err.message : String(err)}. Run "make -C <repo> install-tools".`;
	}
	return null;
}

export async function ensurePycheck(_pi: ExtensionAPI): Promise<string | null> {
	const sourceDir = findSourceDir();
	if (!sourceDir) return null;

	const source = join(sourceDir, "pycheck.py");
	const binary = destinationFor(null);
	const newest = newestSourceMtime(sourceDir);
	if (binary) {
		try {
			if (statSync(binary).mtimeMs >= newest) return null;
		} catch {
			// Fall through and try to copy below.
		}
	}
	const destination = binary ?? destinationFor(binary);
	if (!destination) {
		return `${FAILED_PREFIX} cannot find a tools directory on PATH. Add "$(go env GOPATH)/bin" to PATH or set GOBIN.`;
	}
	return ensureCopied(source, destination);
}
