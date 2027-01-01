#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAdjudicatorModeConfig } from "../../omp/.omp/agent/hooks/lib/adjudicator.ts";

const VALID_MODES = new Set(["off", "shadow", "suppress"]);

function parseCliArgs(argv) {
	let dir = process.cwd();
	let mode = "suppress";
	let smokeTest = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--dir" && argv[i + 1]) {
			dir = resolve(argv[i + 1]);
			i += 1;
		} else if (arg === "--mode" && argv[i + 1]) {
			mode = argv[i + 1].trim().toLowerCase();
			i += 1;
		} else if (arg === "--smoke-test") {
			smokeTest = true;
		}
	}
	return { dir, mode, smokeTest };
}

function runSmokeTest() {
	const here = dirname(fileURLToPath(import.meta.url));
	const cacheDir = join(homedir(), ".cache", "omp", "adjudicator");
	const pyBin = join(cacheDir, "venv", "bin", "python");
	const worker = existsSync(join(cacheDir, "adjudicator_worker.py"))
		? join(cacheDir, "adjudicator_worker.py")
		: join(here, "adjudicator_worker.py");
	const modelDir = existsSync(join(cacheDir, "adjudicator_int8.onnx")) ? cacheDir : join(here, "model");
	const payload = JSON.stringify({
		id: "smoke-1",
		rule: "dup-code:similar-function",
		snippetA: "func add(xs []int) int {\n\ts := 0\n\tfor _, v := range xs { s += v }\n\treturn s\n}",
		snippetB: "func sum(vs []int) int {\n\tt := 0\n\tfor _, v := range vs { t += v }\n\treturn t\n}",
	});
	const res = spawnSync(pyBin, [worker, "--model-dir", modelDir], {
		input: `${payload}\n`,
		encoding: "utf8",
		timeout: 15_000,
	});
	if (res.status !== 0) {
		throw new Error(`Adjudicator smoke check failed (exit=${res.status}): ${res.stderr || res.stdout}`);
	}
	const line = (res.stdout || "").trim().split("\n")[0] ?? "";
	const parsed = JSON.parse(line);
	const sameLogic = parsed.same_domain_logic ?? parsed.probabilities?.same_domain_logic;
	if (typeof sameLogic !== "number") {
		throw new Error(`Unexpected smoke check output: ${line}`);
	}
	process.stdout.write(
		`[adjudicator] Smoke check passed (same_domain_logic=${sameLogic.toFixed(3)}, latency=${parsed.latency_ms ?? "?"}ms, modelDir=${modelDir})\n`,
	);
}

function main() {
	const { dir, mode, smokeTest } = parseCliArgs(process.argv.slice(2));
	if (smokeTest) {
		runSmokeTest();
		return;
	}
	if (!VALID_MODES.has(mode)) {
		throw new Error(`Invalid adjudicator mode "${mode}". Expected: suppress | shadow | off`);
	}
	const cfgPath = writeAdjudicatorModeConfig(dir, mode);
	process.stdout.write(`[adjudicator] Set adjudicator.mode="${mode}" in ${cfgPath}\n`);
}

main();
