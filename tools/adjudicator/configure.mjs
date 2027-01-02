#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { resolveDefaultModelDir, resolveWorkerScriptPath } from "../../omp/.omp/agent/hooks/lib/adjudicator-client.ts";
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

function parseSmokeResponse(line, requiredKeys) {
	const parsed = JSON.parse(line);
	for (const key of requiredKeys) {
		if (typeof parsed[key] !== "number") {
			throw new Error(`Unexpected smoke check output (missing ${key}): ${line}`);
		}
	}
	return parsed;
}

function runSmokeTest() {
	const pyBin = process.env.OMP_ADJUDICATOR_PYTHON?.trim() || join(homedir(), ".cache", "omp", "adjudicator", "venv", "bin", "python");
	const worker = resolveWorkerScriptPath();
	if (!worker) {
		throw new Error("Adjudicator worker script not found");
	}
	const modelDir = resolveDefaultModelDir();
	const payloads = [
		JSON.stringify({
			id: "smoke-dup-1",
			rule: "dup-code:similar-function",
			snippetA: "func add(xs []int) int {\n\ts := 0\n\tfor _, v := range xs { s += v }\n\treturn s\n}",
			snippetB: "func sum(vs []int) int {\n\tt := 0\n\tfor _, v := range vs { t += v }\n\treturn t\n}",
		}),
		JSON.stringify({
			id: "smoke-fb-1",
			rule: "fallback:error-catch",
			snippetA: "intent:\nReplace v1 charge with v2 charge.\nprovenance: primary=NEW secondary=HEAD fallback_cov=0%",
			snippetB: "resp, err := s.v2Client.Charge(ctx, req)\nif err != nil {\n\treturn s.legacyV1Client.Charge(ctx, req)\n}\nreturn resp, nil",
		}),
	];
	const res = spawnSync(pyBin, [worker, "--model-dir", modelDir, "--serve"], {
		input: `${payloads.join("\n")}\n`,
		encoding: "utf8",
		timeout: 20_000,
	});
	if (res.status !== 0) {
		throw new Error(`Adjudicator smoke check failed (exit=${res.status}): ${res.stderr || res.stdout}`);
	}
	const lines = String(res.stdout ?? "").trim().split("\n").filter(Boolean);
	if (lines.length < 2) {
		throw new Error(`Expected 2 smoke check responses, got ${lines.length}: ${res.stdout}`);
	}
	const dup = parseSmokeResponse(lines[0], ["same_domain_logic"]);
	const fb = parseSmokeResponse(lines[1], ["unrequested_fallback", "intended_resilience", "silent_state_masking"]);
	process.stdout.write(
		`[adjudicator] Smoke check passed (dup same_domain_logic=${dup.same_domain_logic.toFixed(3)} ${dup.latency_ms}ms; fallback unrequested=${fb.unrequested_fallback.toFixed(3)} resilience=${fb.intended_resilience.toFixed(3)} ${fb.latency_ms}ms; modelDir=${modelDir})\n`,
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
