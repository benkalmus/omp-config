import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { posix } from "node:path";

export type ShellDialect = "bash" | "posix" | "ksh" | "bats";

export interface ShebangInfo {
	dialect: ShellDialect | null;
	isZsh: boolean;
	interpreter: string | null;
}

const EMPTY_SHEBANG: ShebangInfo = { dialect: null, isZsh: false, interpreter: null };
const ZSH_SHEBANG_RE = /^#!\s*(?:\S*\/)?(?:env\s+(?:-S\s+)?)?zsh\b/;
const SHELL_SHEBANG_RE = /^#!\s*(?:\S*\/)?(?:env\s+(?:-S\s+)?)?(bash|dash|ksh|sh|bats)\b/;
const SHELL_EXT_RE = /\.(?:sh|bash|bats)$/i;
const SHEBANG_PROBE_BYTES = 256;

const IGNORED_SEGMENTS: Record<string, true> = {
	".git": true,
	node_modules: true,
	vendor: true,
	dist: true,
	out: true,
	".venv": true,
	venv: true,
	__pycache__: true,
	testdata: true,
};

const NON_SCRIPT_BASENAMES: Record<string, true> = {
	makefile: true,
	dockerfile: true,
	license: true,
	readme: true,
	procfile: true,
	gemfile: true,
	rakefile: true,
	brewfile: true,
	justfile: true,
	vagrantfile: true,
};

const INTERPRETER_DIALECT: Record<string, ShellDialect> = {
	bash: "bash",
	sh: "posix",
	dash: "posix",
	ksh: "ksh",
	bats: "bats",
};

export function parseShellShebang(firstLine: string): ShebangInfo {
	const line = firstLine.split("\n", 1)[0].replace(/\r$/, "");
	if (!line.startsWith("#!")) return { ...EMPTY_SHEBANG };
	if (ZSH_SHEBANG_RE.test(line)) {
		return { dialect: null, isZsh: true, interpreter: "zsh" };
	}
	const match = SHELL_SHEBANG_RE.exec(line);
	if (!match) return { ...EMPTY_SHEBANG };
	const interpreter = match[1];
	return {
		dialect: INTERPRETER_DIALECT[interpreter] ?? null,
		isZsh: false,
		interpreter,
	};
}

export function inspectShellFileShebang(absPath: string): ShebangInfo {
	let fd = -1;
	try {
		fd = openSync(absPath, "r");
		const buf = Buffer.allocUnsafe(SHEBANG_PROBE_BYTES);
		const bytesRead = readSync(fd, buf, 0, SHEBANG_PROBE_BYTES, 0);
		if (bytesRead <= 0) return { ...EMPTY_SHEBANG };
		const slice = buf.subarray(0, bytesRead);
		if (slice.includes(0)) return { ...EMPTY_SHEBANG };
		return parseShellShebang(slice.toString("utf8"));
	} catch {
		return { ...EMPTY_SHEBANG };
	} finally {
		if (fd >= 0) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close failure after read completed or errored.
			}
		}
	}
}

export function hasShellExtension(path: string): boolean {
	return SHELL_EXT_RE.test(path);
}

export function isExtensionlessCandidate(path: string): boolean {
	const norm = path.replace(/\\/g, "/").replace(/^\.\//, "");
	const segments = norm.split("/");
	if (segments.some(seg => IGNORED_SEGMENTS[seg] === true)) return false;
	const base = posix.basename(norm);
	if (!base || base.includes(".")) return false;
	return NON_SCRIPT_BASENAMES[base.toLowerCase()] !== true;
}

export function isShellScriptPath(path: string, resolvedAbsPath?: string): boolean {
	const target = resolvedAbsPath ?? (existsSync(path) ? path : undefined);
	if (target && existsSync(target)) {
		const info = inspectShellFileShebang(target);
		if (info.isZsh) return false;
		if (hasShellExtension(path)) return true;
		if (isExtensionlessCandidate(path)) return info.dialect !== null;
		return false;
	}
	return hasShellExtension(path);
}
