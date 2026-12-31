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

function siblingModules(sourceDir: string): string[] {
	return readdirSync(sourceDir, { withFileTypes: true })
		.filter(e => e.isFile() && e.name.endsWith(".py") && e.name !== "pycheck.py" && !e.name.startsWith("test_"))
		.map(e => e.name);
}

function isDestinationFresh(destination: string, sourceDir: string, newest: number): boolean {
	try {
		if (statSync(destination).mtimeMs < newest) return false;
		const dstDir = dirname(destination);
		return siblingModules(sourceDir).every(name => statSync(join(dstDir, name)).mtimeMs >= newest);
	} catch {
		return false;
	}
}

function ensureCopied(sourceDir: string, destination: string): string | null {
	try {
		const dstDir = dirname(destination);
		mkdirSync(dstDir, { recursive: true });
		copyFileSync(join(sourceDir, "pycheck.py"), destination);
		chmodSync(destination, 0o755);
		for (const name of siblingModules(sourceDir)) {
			copyFileSync(join(sourceDir, name), join(dstDir, name));
		}
	} catch (err) {
		return `${FAILED_PREFIX} failed to install pycheck: ${err instanceof Error ? err.message : String(err)}. Run "make -C <repo> install-tools".`;
	}
	return null;
}

export async function ensurePycheck(_pi: ExtensionAPI): Promise<string | null> {
	const sourceDir = findSourceDir();
	if (!sourceDir) return null;

	const binary = destinationFor(null);
	const newest = newestSourceMtime(sourceDir);
	if (binary && isDestinationFresh(binary, sourceDir, newest)) return null;
	const destination = binary ?? destinationFor(binary);
	if (!destination) {
		return `${FAILED_PREFIX} cannot find a tools directory on PATH. Add "$(go env GOPATH)/bin" to PATH or set GOBIN.`;
	}
	return ensureCopied(sourceDir, destination);
}
