import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
	AdjudicatorCache,
	OnnxWorkerDecisionClient,
	adjudicateFallbackFindings,
	adjudicateGuardReport,
	adjudicateNewFindings,
	adjudicatorUnavailableReason,
	combineAdjudicatorVerdict,
	defaultAdjudicatorConfig,
	parseAdjudicatorConfig,
	redactCodeSecrets,
	resolveBundledModelDir,
	writeAdjudicatorModeConfig,
	type AdjudicatorConfig,
	type AdjudicatorProbabilities,
	type AdjudicatorRequest,
} from "../omp/.omp/agent/hooks/lib/adjudicator.ts";
import {
	parseFallbackProbabilities,
	resolveDefaultModelDir,
	type AdjudicatorRequest as ClientRequest,
	type DecisionClient,
} from "../omp/.omp/agent/hooks/lib/adjudicator-client.ts";
import {
	diffReports,
	evaluateGateDelta,
	guardAdvisories,
	guardViolations,
	makeQualityReport,
	type QualityReport,
	type RuleFinding,
} from "../omp/.omp/agent/hooks/lib/quality.ts";
import { parseReferenceConfig } from "../omp/.omp/agent/hooks/lib/reference.ts";

function makeTempWorkspace(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "omp-adj-test-"));
	for (const [rel, content] of Object.entries(files)) {
		writeFileSync(join(dir, rel), content, "utf8");
	}
	return dir;
}

function emptyReport(ruleFindings: RuleFinding[] = []): QualityReport {
	return makeQualityReport({
		productionLines: 40,
		functions: [],
		singleUse: [],
		spacedSubtests: [],
		suppressions: [],
		testSkips: [],
		deadPrivate: [],
		ruleFindings,
	});
}

function makeDupFinding(overrides: Partial<RuleFinding> = {}): RuleFinding {
	return {
		file: "a.go",
		line: 1,
		rule: "dup-code",
		source: "astcheck:dup-code:similar-function",
		severity: "advisory",
		symbol: "pair:funcA|funcB",
		value: 1,
		message: "duplicated function logic: funcA (a.go) and funcB (b.go) share 3-gram jaccard=0.55",
		spanA: { file: "a.go", startLine: 1, endLine: 6 },
		spanB: { file: "b.go", startLine: 1, endLine: 6 },
		...overrides,
	};
}

function stubClient(
	responder: (req: ClientRequest) => AdjudicatorProbabilities | Promise<AdjudicatorProbabilities>,
	calls: ClientRequest[] = [],
): DecisionClient {
	return {
		async evaluate(req: ClientRequest) {
			calls.push(req);
			const probabilities = await responder(req);
			return { probabilities, latencyMs: 4 };
		},
	};
}

test("adjudicator-config-defaults-suppress-with-repo-overrides-and-validates-bounds", () => {
	const parsed = parseReferenceConfig({});
	assert.equal(parsed.adjudicator.mode, "suppress");
	assert.equal(parsed.adjudicator.provider, "onnx");
	assert.equal(parsed.adjudicator.promoteAdvisories, false);

	const repoDisabled = parseReferenceConfig({ adjudicator: { mode: "off" } });
	assert.equal(repoDisabled.adjudicator.mode, "off");

	const custom = parseReferenceConfig({
		adjudicator: {
			mode: "shadow",
			provider: "typesafe",
			model: "jev-1.16.0",
			timeoutMs: 1500,
			promoteAdvisories: true,
			thresholds: { sameLogicFpMax: 0.20, modeFlagFpMin: 0.80 },
		},
	});
	assert.equal(custom.adjudicator.mode, "shadow");
	assert.equal(custom.adjudicator.provider, "typesafe");
	assert.equal(custom.adjudicator.timeoutMs, 1500);
	assert.equal(custom.adjudicator.promoteAdvisories, true);
	assert.equal(custom.adjudicator.thresholds.sameLogicFpMax, 0.20);
	assert.equal(custom.adjudicator.thresholds.modeFlagFpMin, 0.80);

	assert.throws(() => parseReferenceConfig({ adjudicator: { mode: "invalid" } }), /adjudicator\.mode/);
	assert.throws(() => parseReferenceConfig({ adjudicator: { timeoutMs: 10 } }), /timeoutMs/);
	assert.throws(
		() => parseReferenceConfig({ adjudicator: { thresholds: { sameLogicFpMax: 1.5 } } }),
		/sameLogicFpMax/,
	);
});

test("adjudicator-fail-preserving-on-timeout-error-and-uncertain-middle", async () => {
	const dir = makeTempWorkspace({
		"a.go": "package p\nfunc funcA() int { return 1 }\n",
		"b.go": "package p\nfunc funcB() int { return 2 }\n",
	});
	try {
		const cfg: AdjudicatorConfig = { ...defaultAdjudicatorConfig(), mode: "suppress" };
		const errFinding = makeDupFinding({ severity: "error", source: "astcheck:dup-code:parallel-method" });
		const advFinding = makeDupFinding({ severity: "advisory", symbol: "pair:funcC|funcD" });

		const failingClient: DecisionClient = {
			async evaluate() {
				throw new Error("HTTP 500 timeout");
			},
		};
		const onFailure = await adjudicateNewFindings([errFinding, advFinding], {
			config: cfg,
			snapshotDir: dir,
			client: failingClient,
			cache: new AdjudicatorCache(),
		});
		assert.equal(onFailure.length, 2);
		assert.equal(onFailure[0].severity, "error");
		assert.equal(onFailure[1].severity, "advisory");
		assert.equal(onFailure[0].message.includes("[adjudicator:"), false);

		const uncertainClient = stubClient(() => ({
			sameDomainLogic: 0.55,
			mergeNeedsModeFlag: 0.40,
			crossesLayerBoundary: 0.35,
		}));
		const onUncertain = await adjudicateNewFindings([errFinding, advFinding], {
			config: cfg,
			snapshotDir: dir,
			client: uncertainClient,
			cache: new AdjudicatorCache(),
		});
		assert.equal(onUncertain.length, 2);
		assert.equal(onUncertain[0].severity, "error");
		assert.equal(onUncertain[1].severity, "advisory");
		assert.match(onUncertain[0].message, /\[adjudicator:uncertain logic=0\.55 mode=0\.40 layer=0\.35\]/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("adjudicator-shadow-preserves-exact-output-while-suppress-filters-and-downgrades", async () => {
	const dir = makeTempWorkspace({
		"a.go": "package p\nfunc funcA() int { return 1 }\n",
		"b.go": "package p\nfunc funcB() int { return 2 }\n",
	});
	try {
		const shadowLog = join(dir, "shadow.jsonl");
		const errModeTension = makeDupFinding({
			severity: "error",
			source: "astcheck:dup-code:parallel-method",
			symbol: "pair:Primary|Fallback",
		});
		const advBoilerplate = makeDupFinding({
			severity: "advisory",
			symbol: "pair:Open|Close",
		});

		const client = stubClient(req => {
			if (req.rule === "dup-code:parallel-method") {
				return { sameDomainLogic: 0.85, mergeNeedsModeFlag: 0.88, crossesLayerBoundary: 0.10 };
			}
			return { sameDomainLogic: 0.12, mergeNeedsModeFlag: 0.05, crossesLayerBoundary: 0.05 };
		});

		const shadowCfg: AdjudicatorConfig = {
			...defaultAdjudicatorConfig(),
			mode: "shadow",
			shadowLogPath: shadowLog,
		};
		const shadowOut = await adjudicateNewFindings([errModeTension, advBoilerplate], {
			config: shadowCfg,
			snapshotDir: dir,
			client,
			cache: new AdjudicatorCache(),
		});
		assert.deepEqual(shadowOut, [errModeTension, advBoilerplate]);

		const logLines = readFileSync(shadowLog, "utf8").trim().split("\n").map(l => JSON.parse(l));
		assert.equal(logLines.length, 2);
		assert.equal(logLines[0].wouldAction, "downgrade");
		assert.equal(logLines[1].wouldAction, "suppress");
		assert.equal(readFileSync(shadowLog, "utf8").includes("funcA"), false);

		const suppressCfg: AdjudicatorConfig = { ...defaultAdjudicatorConfig(), mode: "suppress" };
		const suppressOut = await adjudicateNewFindings([errModeTension, advBoilerplate], {
			config: suppressCfg,
			snapshotDir: dir,
			client,
			cache: new AdjudicatorCache(),
		});
		// Boilerplate advisory is suppressed; error with mode-flag tension is downgraded to advisory.
		assert.equal(suppressOut.length, 1);
		assert.equal(suppressOut[0].severity, "advisory");
		assert.match(suppressOut[0].message, /\[adjudicator:fp mode-flag-tension p=0\.88\]/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("adjudicator-never-calls-client-on-exact-clones-or-preexisting-baseline-errors", async () => {
	const dir = makeTempWorkspace({
		"a.go": "package p\nfunc preErrA() {}\nfunc newErrA() {}\n",
		"b.go": "package p\nfunc preErrB() {}\nfunc newErrB() {}\n",
	});
	try {
		const preExistingErr = makeDupFinding({
			severity: "error",
			source: "astcheck:dup-code:parallel-method",
			symbol: "pair:preErrA|preErrB",
		});
		const exactCloneErr = makeDupFinding({
			severity: "error",
			source: "astcheck:dup-code:exact-body",
			symbol: "pair:exact1|exact2",
		});
		const newAddedErr = makeDupFinding({
			severity: "error",
			source: "astcheck:dup-code:parallel-method",
			symbol: "pair:newErrA|newErrB",
		});
		const newAdvisoryTp = makeDupFinding({
			severity: "advisory",
			source: "astcheck:dup-code:similar-function",
			symbol: "pair:tp1|tp2",
		});

		const base = emptyReport([preExistingErr]);
		const current = emptyReport([preExistingErr, exactCloneErr, newAddedErr, newAdvisoryTp]);

		const calls: ClientRequest[] = [];
		const client = stubClient(req => {
			if (req.rule === "dup-code:parallel-method") {
				// Confident layer-boundary FP -> downgrade newAddedErr to advisory
				return { sameDomainLogic: 0.50, mergeNeedsModeFlag: 0.10, crossesLayerBoundary: 0.90 };
			}
			// High TP on advisory with promoteAdvisories=false -> must stay advisory!
			return { sameDomainLogic: 0.99, mergeNeedsModeFlag: 0.02, crossesLayerBoundary: 0.01 };
		}, calls);

		const cfg: AdjudicatorConfig = { ...defaultAdjudicatorConfig(), mode: "suppress", promoteAdvisories: false };
		const adjReport = await adjudicateGuardReport(base, current, {
			config: cfg,
			snapshotDir: dir,
			client,
			cache: new AdjudicatorCache(),
		});

		// Client must ONLY be called for newAddedErr and newAdvisoryTp (2 calls; never preExistingErr or exact-body!).
		assert.equal(calls.length, 2);
		assert.deepEqual(calls.map(c => c.rule).sort(), ["dup-code:parallel-method", "dup-code:similar-function"]);

		const violations = guardViolations(base, adjReport, false);
		// Only exact-body blocks; preExistingErr cancelled against base, newAddedErr downgraded, newAdvisoryTp not promoted!
		assert.equal(violations.length, 1);
		assert.match(violations[0], /exact-body/);

		const advisories = guardAdvisories(base, adjReport);
		// Pre-existing error must NOT leak into advisories; downgraded newAddedErr and kept newAdvisoryTp appear.
		assert.equal(advisories.some(a => a.includes("preErrA")), false);
		assert.equal(advisories.some(a => a.includes("layer-boundary")), true);
		assert.equal(advisories.some(a => a.includes("[adjudicator:tp logic=0.99")), true);

		// Also verify evaluateGateDelta unit gate path respects downgraded finding.
		const delta = diffReports(base, current);
		delta.added_rule_findings = await adjudicateNewFindings(delta.added_rule_findings, {
			config: cfg,
			snapshotDir: dir,
			client,
			cache: new AdjudicatorCache(),
		});
		const gateFindings = evaluateGateDelta("pkg/p", delta);
		const ruleBlocks = gateFindings.filter(f => f.severity === "universal" && f.category === "rule");
		assert.equal(ruleBlocks.length, 1);
		assert.equal(ruleBlocks[0].details?.length, 1);
		assert.match(ruleBlocks[0].details![0], /exact-body/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("adjudicator-redacts-secrets-before-client-and-persists-hash-only-cache", async () => {
	const rawSecret = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
	const awsKey = "AKIAIOSFODNN7EXAMPLE";
	const dir = makeTempWorkspace({
		"a.go": `package p\nconst apiKey = "${rawSecret}"\nconst aws = "${awsKey}"\n`,
		"b.go": `package p\nconst token = "sk-proj-1234567890abcdefghijklmnop"\n`,
	});
	try {
		const redactedSample = redactCodeSecrets(`token = "${rawSecret}" Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlMTIz`);
		assert.equal(redactedSample.includes(rawSecret), false);
		assert.match(redactedSample, /\[REDACTED/);

		const cacheFile = join(dir, "cache", "verdicts.json");
		const cache = new AdjudicatorCache(cacheFile);
		const calls: ClientRequest[] = [];
		const client = stubClient(() => ({
			sameDomainLogic: 0.91,
			mergeNeedsModeFlag: 0.05,
			crossesLayerBoundary: 0.04,
		}), calls);

		const cfg: AdjudicatorConfig = { ...defaultAdjudicatorConfig(), mode: "suppress", cachePath: cacheFile };
		const finding = makeDupFinding();

		// 1st call -> hits client with redacted snippets and writes hash cache.
		await adjudicateNewFindings([finding], { config: cfg, snapshotDir: dir, client, cache });
		assert.equal(calls.length, 1);
		assert.equal(calls[0].snippetA.includes(rawSecret), false);
		assert.equal(calls[0].snippetA.includes(awsKey), false);
		assert.equal(calls[0].snippetB.includes("sk-proj-"), false);

		// 2nd call -> hits durable cache (0 new client calls) and disk cache has zero raw code or secrets.
		const reloadedCache = new AdjudicatorCache(cacheFile);
		await adjudicateNewFindings([finding], { config: cfg, snapshotDir: dir, client, cache: reloadedCache });
		assert.equal(calls.length, 1);

		const persisted = readFileSync(cacheFile, "utf8");
		assert.equal(persisted.includes("package p"), false);
		assert.equal(persisted.includes(rawSecret), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("adjudicator-broken-worker-exit-2-preserves-finding-and-logs-failure-without-epipe", async () => {
	const dir = makeTempWorkspace({
		"a.go": "package p\nfunc brokenA() int { return 1 }\n",
		"b.go": "package p\nfunc brokenB() int { return 2 }\n",
		"fail_worker.py": "import sys\nsys.stderr.write('simulated worker init crash\\n')\nsys.exit(2)\n",
	});
	const brokenClient = new OnnxWorkerDecisionClient({
		pythonBin: "python3",
		scriptPath: join(dir, "fail_worker.py"),
		modelDir: dir,
	});
	try {
		const shadowLog = join(dir, "shadow-errors.jsonl");
		const cfg: AdjudicatorConfig = {
			...defaultAdjudicatorConfig(),
			mode: "suppress",
			shadowLogPath: shadowLog,
		};
		const errFinding = makeDupFinding({ severity: "error", source: "astcheck:dup-code:parallel-method" });
		const out = await adjudicateNewFindings([errFinding], {
			config: cfg,
			snapshotDir: dir,
			client: brokenClient,
			cache: new AdjudicatorCache(),
		});
		assert.deepEqual(out, [errFinding]);

		const records = readFileSync(shadowLog, "utf8").trim().split("\n").map(l => JSON.parse(l));
		assert.equal(records.length, 1);
		assert.equal(records[0].wouldAction, "keep");
		assert.match(String(records[0].error), /simulated worker init crash|exited \(2\)|EPIPE/);
	} finally {
		brokenClient.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("adjudicator-blank-span-keeps-finding-and-logs-skip", async () => {
	const dir = makeTempWorkspace({
		"a.go": "package p\n",
		"b.go": "package p\n",
	});
	try {
		const shadowLog = join(dir, "shadow-blank.jsonl");
		const cfg: AdjudicatorConfig = { ...defaultAdjudicatorConfig(), mode: "suppress", shadowLogPath: shadowLog };
		const finding = makeDupFinding({
			spanA: { file: "a.go", startLine: 40, endLine: 60 },
			spanB: { file: "b.go", startLine: 40, endLine: 60 },
		});
		const calls: ClientRequest[] = [];
		const client = stubClient(() => {
			throw new Error("blank span must not reach the client");
		}, calls);
		const out = await adjudicateNewFindings([finding], {
			config: cfg,
			snapshotDir: dir,
			client,
			cache: new AdjudicatorCache(),
		});
		assert.deepEqual(out, [finding]);
		assert.equal(calls.length, 0);
		const records = readFileSync(shadowLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
		assert.equal(records.length, 1);
		assert.equal(records[0].wouldAction, "keep");
		assert.equal(records[0].error, "empty-snippet");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("adjudicator-default-model-dir-prefers-bundled-over-cache", () => {
	const origHome = process.env.HOME;
	const fakeHome = mkdtempSync(join(tmpdir(), "adj-home-"));
	try {
		const cacheDir = join(fakeHome, ".cache", "omp", "adjudicator");
		mkdirSync(cacheDir, { recursive: true });
		writeFileSync(join(cacheDir, "adjudicator_int8.onnx"), "stale v1 copy");
		process.env.HOME = fakeHome;
		const bundled = resolveBundledModelDir();
		assert.ok(bundled, "expected a bundled tools/adjudicator/model directory");
		assert.equal(resolveDefaultModelDir(), bundled);
	} finally {
		if (origHome === undefined) delete process.env.HOME;
		else process.env.HOME = origHome;
		rmSync(fakeHome, { recursive: true, force: true });
	}
});

const liveSkipReason = adjudicatorUnavailableReason(defaultAdjudicatorConfig()) ?? false;

test("adjudicator-live-int8-onnx-worker-roundtrip", { skip: liveSkipReason }, async () => {
	const modelDir = resolveDefaultModelDir();
	const onnxFile = join(modelDir, "adjudicator_int8.onnx");
	assert.equal(existsSync(onnxFile), true, `expected quantized ONNX model at ${onnxFile}`);

	const client = new OnnxWorkerDecisionClient({ modelDir });
	try {
		const tpRes = await client.evaluate({
			rule: "dup-code:similar-function",
			snippetA: "func sumPositive(xs []int) int {\n\ttotal := 0\n\tfor _, x := range xs {\n\t\tif x > 0 { total += x }\n\t}\n\treturn total\n}",
			snippetB: "func addPositiveInts(vals []int) int {\n\ts := 0\n\tfor _, v := range vals {\n\t\tif v > 0 { s += v }\n\t}\n\treturn s\n}",
			timeoutMs: 5_000,
		});
		assert.ok(tpRes.probabilities.sameDomainLogic > 0.5, `expected TP > 0.5, got ${JSON.stringify(tpRes)}`);

		const warmRes = await client.evaluate({
			rule: "dup-code:parallel-method",
			snippetA: "func (c *MemCache) Put(k string, v Rule) error {\n\tc.mu.Lock()\n\tc.m[k] = v\n\tc.mu.Unlock()\n\treturn nil\n}",
			snippetB: "func (s *SqlStore) Put(k string, v Rule) error {\n\t_, err := s.db.Exec(\"INSERT INTO rules VALUES ($1, $2)\", k, v.Limit)\n\treturn err\n}",
			timeoutMs: 5_000,
		});
		assert.ok(warmRes.probabilities.crossesLayerBoundary > 0.5, `expected layer > 0.5, got ${JSON.stringify(warmRes)}`);
		assert.ok(warmRes.latencyMs < 1_000, `expected warm CPU ONNX inference < 1000ms under parallel suite load, got ${warmRes.latencyMs}ms`);
	} finally {
		client.close();
	}
});

test("adjudicator-supports-bash-shcheck-dup-code-spans", async () => {
	const dir = mkdtempSync(join(tmpdir(), "adj-shcheck-"));
	try {
		writeFileSync(
			join(dir, "deploy.sh"),
			"#!/usr/bin/env bash\nset -euo pipefail\n_check_a() {\n\tif [[ -z \"${ENV:-}\" ]]; then return 1; fi\n}\n_check_b() {\n\tif [[ -z \"${ENV:-}\" ]]; then return 1; fi\n}\n",
			"utf8",
		);
		const findings: RuleFinding[] = [
			{
				file: "deploy.sh",
				line: 3,
				rule: "dup-code",
				severity: "advisory",
				source: "shcheck:dup-code:repeated-guard",
				message: "guard condition repeated 3 times in deploy.sh",
				spanA: { file: "deploy.sh", startLine: 4, endLine: 4 },
				spanB: { file: "deploy.sh", startLine: 7, endLine: 7 },
			},
		];
		const cfg = parseAdjudicatorConfig({ mode: "suppress" });
		const stubClient: DecisionClient = {
			async evaluate() {
				return {
					probabilities: { sameDomainLogic: 0.08, mergeNeedsModeFlag: 0.05, crossesLayerBoundary: 0.02 },
					latencyMs: 3,
				};
			},
			close() {},
		};
		const kept = await adjudicateNewFindings(findings, {
			config: cfg,
			snapshotDir: dir,
			client: stubClient,
			cache: new AdjudicatorCache(),
		});
		assert.equal(kept.length, 0, "expected low-domain-logic shcheck repeated-guard advisory to be suppressed");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("adjudicator-disables-when-artifacts-missing", async () => {
	const dir = makeTempWorkspace({
		"a.go": "package p\nfunc funcA() int { return 1 }\n",
		"b.go": "package p\nfunc funcB() int { return 2 }\n",
	});
	const emptyModelDir = mkdtempSync(join(tmpdir(), "adj-empty-model-"));
	try {
		const cfg: AdjudicatorConfig = { ...defaultAdjudicatorConfig(), mode: "suppress", modelDir: emptyModelDir };
		assert.match(adjudicatorUnavailableReason(cfg) ?? "", /adjudicator model missing/);
		const finding = makeDupFinding({ severity: "error", source: "astcheck:dup-code:parallel-method" });
		const untouched = await adjudicateNewFindings([finding], {
			config: cfg,
			snapshotDir: dir,
			cache: new AdjudicatorCache(),
		});
		assert.equal(untouched.length, 2);
		assert.deepEqual(untouched[0], finding);
		assert.equal(untouched[1].severity, "advisory");
		assert.match(untouched[1].message, /adjudicator disabled: adjudicator model missing at/);
		assert.ok(untouched[1].message.includes(emptyModelDir), "note names the missing model directory");

		const repeated = await adjudicateNewFindings([finding], {
			config: cfg,
			snapshotDir: dir,
			cache: new AdjudicatorCache(),
		});
		assert.deepEqual(repeated, [finding]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(emptyModelDir, { recursive: true, force: true });
	}
});

test("adjudicator-bundled-model-matches-manifest-sha256-and-config-helper-merges-cleanly", () => {
	const bundledDir = resolveBundledModelDir();
	assert.ok(bundledDir, "expected bundled tools/adjudicator/model directory");
	const manifestPath = resolve(bundledDir, "../model-manifest.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
		onnx_sha256: string;
		tokenizer_sha256: string;
		calibration_sha256: string;
	};
	const sha256Of = (fileName: string) =>
		createHash("sha256").update(readFileSync(join(bundledDir, fileName))).digest("hex");
	assert.equal(sha256Of("adjudicator_int8.onnx"), manifest.onnx_sha256);
	assert.equal(sha256Of("tokenizer.json"), manifest.tokenizer_sha256);
	assert.equal(sha256Of("calibration.json"), manifest.calibration_sha256);
	assert.equal(existsSync(join(bundledDir, "eval_summary.json")), false);

	const repoDir = realpathSync(mkdtempSync(join(tmpdir(), "adj-cfg-")));
	try {
		execFileSync("git", ["init", "-q"], { cwd: repoDir });
		const nestedDir = join(repoDir, "services", "api");
		mkdirSync(nestedDir, { recursive: true });
		writeFileSync(join(repoDir, ".omp-quality.json"), JSON.stringify({ dupInterfaces: false }, null, 2), "utf8");
		const cfgPath = writeAdjudicatorModeConfig(nestedDir, "suppress");
		assert.equal(cfgPath, join(repoDir, ".omp-quality.json"));
		assert.equal(existsSync(join(nestedDir, ".omp-quality.json")), false);
		const merged = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
		assert.equal(merged.dupInterfaces, false);
		assert.deepEqual(merged.adjudicator, { mode: "suppress" });
		writeAdjudicatorModeConfig(nestedDir, "off");
		const disabled = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
		assert.deepEqual(disabled.adjudicator, { mode: "off" });
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
	}
});

test("diff-provenance-gate-preserves-newly-minted-pairs-while-suppressing-preexisting-pairs", async () => {
	const dir = makeTempWorkspace({
		"main.go": "package p\ntype MainSearch struct { a, b int }\ntype mainScope struct { a, b int }\nfunc runMain() int { return 1 }\n",
		"injected.go": "package p\ntype injectedScope struct { a, b int }\nfunc runInjected() int { return 1 }\n",
	});
	try {
		const cfg: AdjudicatorConfig = { ...defaultAdjudicatorConfig(), mode: "suppress" };
		const boilerplateClient: DecisionClient = {
			async evaluate(_req: ClientRequest) {
				return {
					probabilities: { sameDomainLogic: 0.12, mergeNeedsModeFlag: 0.1, crossesLayerBoundary: 0.1 },
					latencyMs: 2,
				};
			},
		};
		const modeTensionClient: DecisionClient = {
			async evaluate(_req: ClientRequest) {
				return {
					probabilities: { sameDomainLogic: 0.72, mergeNeedsModeFlag: 0.88, crossesLayerBoundary: 0.1 },
					latencyMs: 2,
				};
			},
		};

		const legacyVsNew = makeDupFinding({
			file: "main.go",
			source: "astcheck:dup-code:similar-struct",
			severity: "advisory",
			symbol: "pair:MainSearch|mainScope",
			spanA: { file: "main.go", startLine: 2, endLine: 2 },
			spanB: { file: "main.go", startLine: 3, endLine: 3 },
		});
		const bothNewStructs = makeDupFinding({
			file: "injected.go",
			source: "astcheck:dup-code:similar-struct",
			severity: "advisory",
			symbol: "pair:mainScope|injectedScope",
			spanA: { file: "main.go", startLine: 3, endLine: 3 },
			spanB: { file: "injected.go", startLine: 2, endLine: 2 },
		});
		const bothNewFuncs = makeDupFinding({
			file: "injected.go",
			source: "astcheck:dup-code:similar-function",
			severity: "advisory",
			symbol: "pair:runMain|runInjected",
			spanA: { file: "main.go", startLine: 4, endLine: 4 },
			spanB: { file: "injected.go", startLine: 3, endLine: 3 },
		});

		const addedSymbols = new Set(["mainScope", "injectedScope", "runMain", "runInjected"]);
		const res1 = await adjudicateNewFindings([legacyVsNew, bothNewStructs], {
			config: cfg,
			snapshotDir: dir,
			client: boilerplateClient,
			cache: new AdjudicatorCache(),
			addedSymbols,
		});
		assert.equal(res1.length, 1, "MainSearch|mainScope should be suppressed while mainScope|injectedScope is preserved");
		assert.equal(res1[0].symbol, "pair:mainScope|injectedScope");
		assert.match(res1[0].message, /\[adjudicator:diff-minted-pair/);

		const res2 = await adjudicateNewFindings([bothNewStructs, bothNewFuncs], {
			config: cfg,
			snapshotDir: dir,
			client: modeTensionClient,
			cache: new AdjudicatorCache(),
			addedSymbols,
		});
		assert.equal(res2.length, 2, "same-dir newly minted pairs with mode tension stay as tension-guided advisories");
		assert.match(res2[0].message, /\[adjudicator:diff-split-hooks/);
		assert.match(res2[1].message, /\[adjudicator:extract-shared-steps/);

		const highTpClient: DecisionClient = {
			async evaluate(_req: ClientRequest) {
				return {
					probabilities: { sameDomainLogic: 0.91, mergeNeedsModeFlag: 0.08, crossesLayerBoundary: 0.05 },
					latencyMs: 2,
				};
			},
		};
		const bothNewSharedBlock = makeDupFinding({
			file: "injected.go",
			source: "astcheck:dup-code:shared-block",
			severity: "advisory",
			symbol: "pair:runMain|runInjected",
			spanA: { file: "main.go", startLine: 4, endLine: 4 },
			spanB: { file: "injected.go", startLine: 3, endLine: 3 },
		});
		const newDupOfExisting = makeDupFinding({
			file: "injected.go",
			source: "astcheck:dup-code:similar-function",
			severity: "advisory",
			symbol: "pair:existingHelper|runInjected",
			spanA: { file: "main.go", startLine: 4, endLine: 4 },
			spanB: { file: "injected.go", startLine: 3, endLine: 3 },
		});
		const resDefault = await adjudicateNewFindings([bothNewFuncs, newDupOfExisting, bothNewSharedBlock], {
			config: cfg,
			snapshotDir: dir,
			client: highTpClient,
			cache: new AdjudicatorCache(),
			addedSymbols,
		});
		assert.equal(resDefault.length, 3);
		assert.equal(resDefault[0].severity, "advisory", "promoteAdvisories=false keeps diff-minted similar-function advisory");
		assert.match(resDefault[0].message, /\[adjudicator:diff-duplicate-fn/);
		assert.equal(resDefault[1].severity, "advisory", "promoteAdvisories=false keeps sibling-dup similar-function advisory");
		assert.match(resDefault[1].message, /reuse existing sibling helper/);
		assert.equal(resDefault[2].severity, "advisory");

		const resPromoted = await adjudicateNewFindings([bothNewFuncs, newDupOfExisting, bothNewSharedBlock], {
			config: { ...cfg, promoteAdvisories: true },
			snapshotDir: dir,
			client: highTpClient,
			cache: new AdjudicatorCache(),
			addedSymbols,
		});
		assert.equal(resPromoted.length, 3);
		assert.equal(resPromoted[0].severity, "error", "promoteAdvisories=true promotes diff-minted similar-function to error");
		assert.equal(resPromoted[1].severity, "error", "promoteAdvisories=true promotes sibling-dup similar-function to error");
		assert.equal(resPromoted[2].severity, "error", "promoteAdvisories=true also promotes high-TP shared-block");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("structural-dup-rules-skip-boilerplate-suppression-while-preserving-tension-downgrades", () => {
	// Setup
	const cfg: AdjudicatorConfig = { ...defaultAdjudicatorConfig(), mode: "suppress" };
	const lowLogicProbs = { sameDomainLogic: 0.01, mergeNeedsModeFlag: 0.05, crossesLayerBoundary: 0.05 };
	const modeFlagProbs = { sameDomainLogic: 0.02, mergeNeedsModeFlag: 0.85, crossesLayerBoundary: 0.05 };
	const layerProbs = { sameDomainLogic: 0.02, mergeNeedsModeFlag: 0.05, crossesLayerBoundary: 0.88 };

	// Action
	const fnSuppressed = combineAdjudicatorVerdict(lowLogicProbs, "error", cfg, "dup-code:similar-function");
	const oneSidedSimilarStruct = combineAdjudicatorVerdict(lowLogicProbs, "advisory", cfg, "dup-code:similar-struct");
	const structKept = combineAdjudicatorVerdict(lowLogicProbs, "error", cfg, "dup-code:duplicate-struct");
	const methodKept = combineAdjudicatorVerdict(lowLogicProbs, "advisory", cfg, "dup-code:parallel-method");
	const structModeDowngraded = combineAdjudicatorVerdict(modeFlagProbs, "error", cfg, "dup-code:duplicate-struct");
	const methodLayerDowngraded = combineAdjudicatorVerdict(layerProbs, "error", cfg, "dup-code:parallel-method");

	// Assert
	assert.equal(fnSuppressed.action, "suppress", "non-structural function rule still suppresses low-logic boilerplate");
	assert.equal(oneSidedSimilarStruct.action, "suppress", "1-sided legacy-vs-new similar-struct allows scope extraction");
	assert.equal(structKept.action, "keep", "duplicate-struct must not be suppressed by low sameDomainLogic");
	assert.equal(methodKept.action, "keep", "parallel-method must not be suppressed by low sameDomainLogic");
	assert.equal(structModeDowngraded.action, "downgrade", "mode-flag tension downgrade remains intact");
	assert.equal(methodLayerDowngraded.action, "downgrade", "layer-boundary tension downgrade remains intact");
});

test("adjudicate-fallback-findings-promotes-suppresses-and-guards-empty-intent", async () => {
	// Setup
	const dir = mkdtempSync(join(tmpdir(), "fallback-adj-"));
	try {
		writeFileSync(
			join(dir, "svc.go"),
			[
				"package svc",
				"func fetch(id string) string {",
				"  res, err := fetchV2(id)",
				"  if err != nil {",
				"    return fetchLegacy(id)",
				"  }",
				"  return res",
				"}",
			].join("\n"),
		);
		const shadowCfg: AdjudicatorConfig = { ...defaultAdjudicatorConfig(), mode: "suppress" };
		assert.equal(shadowCfg.fallbackMode, "shadow", "fallback ONNX defaults to shadow mode until v2 clears generalization gates");
		const cfg: AdjudicatorConfig = { ...shadowCfg, fallbackMode: "enforce" };
		const finding: RuleFinding = {
			file: "svc.go",
			line: 4,
			rule: "fallback-error-catch",
			source: "astcheck:fallback:error-catch",
			severity: "advisory",
			symbol: "fetch->fetchLegacy",
			message: "catches error and calls fetchLegacy [provenance: primary=NEW secondary=HEAD]",
			spanA: { file: "svc.go", startLine: 4, endLine: 6 },
		};
		const parsedSnake = parseFallbackProbabilities({
			unrequested_fallback: 0.91,
			intended_resilience: 0.05,
			silent_state_masking: 0.82,
		});
		assert.deepEqual(parsedSnake, {
			unrequestedFallback: 0.91,
			intendedResilience: 0.05,
			silentStateMasking: 0.82,
		});

		const seenRequests: ClientRequest[] = [];
		const makeClient = (fb: { unrequestedFallback: number; intendedResilience: number; silentStateMasking: number }): DecisionClient => ({
			async evaluate(req) {
				seenRequests.push(req);
				return {
					probabilities: { sameDomainLogic: 0, mergeNeedsModeFlag: 0, crossesLayerBoundary: 0 },
					fallbackProbabilities: fb,
					latencyMs: 5,
				};
			},
		});

		// Action
		const shadowLogFile = join(dir, "telemetry", "fallback_shadow.jsonl");
		const prevShadowEnv = process.env.OMP_ADJUDICATOR_SHADOW_LOG;
		process.env.OMP_ADJUDICATOR_SHADOW_LOG = shadowLogFile;
		const envMergedCfg = parseAdjudicatorConfig({ mode: "suppress" });
		if (prevShadowEnv === undefined) delete process.env.OMP_ADJUDICATOR_SHADOW_LOG;
		else process.env.OMP_ADJUDICATOR_SHADOW_LOG = prevShadowEnv;
		assert.equal(envMergedCfg.shadowLogPath, shadowLogFile, "parseAdjudicatorConfig preserves OMP_ADJUDICATOR_SHADOW_LOG");

		const shadowKept = await adjudicateFallbackFindings([finding], {
			config: envMergedCfg,
			snapshotDir: dir,
			trustedIntentText: "Cut over directly to fetchV2.",
			client: makeClient({ unrequestedFallback: 0.95, intendedResilience: 0.02, silentStateMasking: 0.50 }),
			cache: new AdjudicatorCache(),
		});
		assert.equal(shadowKept.length, 1);
		assert.equal(shadowKept[0]!.severity, "advisory", "default shadow fallbackMode must never promote or suppress live findings");
		const shadowRow = JSON.parse(readFileSync(shadowLogFile, "utf8").trim()) as Record<string, unknown>;
		assert.equal(shadowRow.rule, "fallback:error-catch");
		assert.equal(shadowRow.mode, "shadow");
		seenRequests.length = 0;

		const promoted = await adjudicateFallbackFindings([finding], {
			config: cfg,
			snapshotDir: dir,
			trustedIntentText: "Cut over directly to fetchV2.",
			fallbackCoverageTag: "fallback_cov=0",
			client: makeClient({ unrequestedFallback: 0.88, intendedResilience: 0.06, silentStateMasking: 0.40 }),
			cache: new AdjudicatorCache(),
		});
		const suppressed = await adjudicateFallbackFindings([finding], {
			config: cfg,
			snapshotDir: dir,
			trustedIntentText: "Keep legacy fallback if fetchV2 fails.",
			client: makeClient({ unrequestedFallback: 0.12, intendedResilience: 0.85, silentStateMasking: 0.10 }),
			cache: new AdjudicatorCache(),
		});
		const emptyIntentKept = await adjudicateFallbackFindings([finding], {
			config: cfg,
			snapshotDir: dir,
			trustedIntentText: "",
			client: makeClient({ unrequestedFallback: 0.10, intendedResilience: 0.92, silentStateMasking: 0.05 }),
			cache: new AdjudicatorCache(),
		});
		const errorKept = await adjudicateFallbackFindings([finding], {
			config: cfg,
			snapshotDir: dir,
			trustedIntentText: "Keep legacy fallback.",
			client: {
				async evaluate() {
					throw new Error("fallback-model-unavailable");
				},
			},
			cache: new AdjudicatorCache(),
		});

		// Assert
		assert.equal(seenRequests[0]?.rule, "fallback:error-catch");
		assert.match(seenRequests[0]?.snippetA ?? "", /fallback_cov=0/);
		assert.equal(promoted.length, 1);
		assert.equal(promoted[0]!.severity, "error");
		assert.match(promoted[0]!.message, /\[fallback-adjudicator:unrequested p=0\.88\]/);
		assert.equal(suppressed.length, 0, "intended resilience with trusted intent suppresses advisory");
		assert.equal(emptyIntentKept.length, 1, "empty trustedIntentText must never suppress fallback advisory");
		assert.equal(emptyIntentKept[0]!.severity, "advisory");
		assert.equal(errorKept.length, 1, "worker error preserves advisory fail-safely");
		assert.equal(errorKept[0]!.severity, "advisory");

		// Pre-existing HEAD/relocated findings must never be promoted to error even at p=0.999, while NEW->HEAD still promotes.
		const headFinding = { ...finding, message: "swallowed error invokes UserParams [provenance: primary=HEAD secondary=HEAD]" };
		const relocatedFinding = { ...finding, message: "swallowed error invokes UserParams [provenance: primary=NEW secondary=HEAD relocated=HEAD]" };
		const newToHeadFinding = { ...finding, message: "swallowed error invokes legacyV1 [provenance: primary=NEW secondary=HEAD]" };
		const highRiskClient = makeClient({ unrequestedFallback: 0.999, intendedResilience: 0.001, silentStateMasking: 0.09 });
		const headKept = await adjudicateFallbackFindings([headFinding], {
			config: cfg,
			snapshotDir: dir,
			trustedIntentText: "Refactor rule evaluation across packages.",
			client: highRiskClient,
			cache: new AdjudicatorCache(),
		});
		const relocatedKept = await adjudicateFallbackFindings([relocatedFinding], {
			config: cfg,
			snapshotDir: dir,
			trustedIntentText: "Refactor rule evaluation across packages.",
			client: highRiskClient,
			cache: new AdjudicatorCache(),
		});
		const newToHeadPromoted = await adjudicateFallbackFindings([newToHeadFinding], {
			config: cfg,
			snapshotDir: dir,
			trustedIntentText: "Cut over directly to v2.",
			client: highRiskClient,
			cache: new AdjudicatorCache(),
		});
		assert.equal(headKept[0]!.severity, "advisory", "primary=HEAD secondary=HEAD must not be promoted to hard error");
		assert.equal(relocatedKept[0]!.severity, "advisory", "relocated=HEAD branch must not be promoted to hard error");
		assert.equal(newToHeadPromoted[0]!.severity, "error", "primary=NEW secondary=HEAD must still promote to hard error");

		// End-to-end through diffReports -> annotateFallbackFindings -> adjudicateFallbackFindings (no hand-written tags).
		const baseFallback: RuleFinding = {
			rule: "fallback-error-catch",
			file: "svc.go",
			line: 2,
			severity: "advisory",
			source: "astcheck:fallback-error-catch",
			symbol: "oldFn->parseV1",
			value: 1,
			message: "swallowed error invokes parseV1",
			spanA: { file: "svc.go", startLine: 1, endLine: 6 },
		};
		const newFallback: RuleFinding = {
			...baseFallback,
			symbol: "newFn->parseV1",
		};
		const fnMetric = (name: string) => ({
			file: "svc.go",
			name,
			line: 1,
			cyclomatic: 2,
			cognitive: 1,
			paramCount: 1,
			exported: false,
			passThrough: false,
		});
		const mkRep = (fns: string[], rules: RuleFinding[]) =>
			makeQualityReport({
				productionLines: 20,
				functions: fns.map(fnMetric),
				singleUse: [],
				spacedSubtests: [],
				suppressions: [],
				testSkips: [],
				deadPrivate: [],
				ruleFindings: rules,
			});
		const relocationCases = [
			{
				name: "moved-branch-is-relocated",
				afterRules: [newFallback],
				wantSeverity: "advisory" as const,
				wantRelocatedTag: true,
			},
			{
				name: "added-branch-beside-surviving-one-is-not-relocated",
				afterRules: [baseFallback, newFallback],
				wantSeverity: "error" as const,
				wantRelocatedTag: false,
			},
		];
		for (const tc of relocationCases) {
			const diff = diffReports(mkRep(["oldFn", "parseV1"], [baseFallback]), mkRep(["oldFn", "newFn", "parseV1"], tc.afterRules));
			const adjudicated = await adjudicateFallbackFindings(diff.added_rule_findings, {
				config: cfg,
				snapshotDir: dir,
				trustedIntentText: "Cut over directly to parseV2.",
				client: highRiskClient,
				cache: new AdjudicatorCache(),
			});
			assert.equal(adjudicated.length, 1, tc.name);
			assert.equal(adjudicated[0]!.severity, tc.wantSeverity, tc.name);
			assert.equal(adjudicated[0]!.message.includes("relocated=HEAD"), tc.wantRelocatedTag, tc.name);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
