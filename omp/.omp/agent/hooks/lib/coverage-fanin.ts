import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FindingSpan, GateFinding, RuleFinding } from "./quality.ts";

const MIN_BLOAT_TEST_LINES = 80;
const MAX_TLOC_PER_BLOCK = 10.0;
const MIN_HELPER_DIFF_BLOCKS = 2;
const MIN_REPLAY_SUBTESTS = 2;
const MIN_REFACTOR_COG_DROP = -25;
const MIN_REFACTOR_TEST_LINES = 25;

export interface CoverBlock extends FindingSpan {
	numStmt: number;
	count: number;
}

export interface PrivateHelperSpan {
	id: string;
	pkg: string;
	name: string;
	file: string;
	startLine: number;
	endLine: number;
	cognitive: number;
}

export interface RootTestCoverage {
	pkg: string;
	name: string;
	testFile: string;
	leaves: string[];
	newLeaves: Set<string>;
	coveredByLeaf: Map<string, Set<string>>;
	unionCov: Set<string>;
}

export interface CoverageFindingPair {
	finding: GateFinding;
	ruleFinding: RuleFinding;
}

export interface HelperTestCandidate {
	pkg: string;
	name: string;
	testFile: string;
	isNew: boolean;
	cov: Set<string>;
}

interface OwnerCandidate {
	rt: RootTestCoverage;
	cov: number;
	direct: boolean;
}

export function blockKey(block: CoverBlock): string {
	return `${block.file}:${block.startLine}-${block.endLine}`;
}

function countUntrackedTestLines(workDir: string, testFiles: string[], seen: Set<string>): number {
	let total = 0;
	for (const rel of testFiles) {
		if (seen.has(rel)) continue;
		const abs = join(workDir, ...rel.split("/"));
		if (existsSync(abs)) total += readFileSync(abs, "utf8").split("\n").length;
	}
	return total;
}

export function countAddedTestLines(diffText: string, workDir: string, testFiles: string[]): number {
	let added = 0;
	let inTestFile = false;
	const testSet = new Set(testFiles);
	const seen = new Set<string>();
	for (const line of diffText.split("\n")) {
		if (line.startsWith("+++ ")) {
			const rel = line.startsWith("+++ b/") ? line.slice(6).trim() : "";
			inTestFile = testSet.has(rel) || rel.endsWith("_test.go");
			if (inTestFile) seen.add(rel);
			continue;
		}
		if (inTestFile && line.startsWith("+")) added += 1;
	}
	return added + countUntrackedTestLines(workDir, testFiles, seen);
}

export function evaluateLowYieldTestBloat(
	pkg: string,
	addedTestLines: number,
	coveredDiffBlocks: number,
	testFile: string,
): CoverageFindingPair | null {
	if (addedTestLines < MIN_BLOAT_TEST_LINES || coveredDiffBlocks <= 0) return null;
	const ratio = addedTestLines / coveredDiffBlocks;
	if (ratio <= MAX_TLOC_PER_BLOCK) return null;
	const message = `+${addedTestLines} added test lines for ${coveredDiffBlocks} covered diff block(s) (${ratio.toFixed(1)} TLOC/Blk > ${MAX_TLOC_PER_BLOCK.toFixed(1)}); collapse repetitive setup/rows into one table or trim redundant assertions`;
	const ruleFinding: RuleFinding = {
		rule: "low-yield-test-bloat",
		file: testFile,
		line: 1,
		message,
		source: "coverage-gate:low-yield-test-bloat",
		severity: "advisory",
		symbol: pkg,
		value: Math.round(ratio * 10) / 10,
	};
	const finding: GateFinding = {
		pkg,
		severity: "advisory",
		category: "rule-advisory",
		message: `[84%] low-yield-test-bloat: ${message}`,
		details: [`${testFile}:1 +${addedTestLines} lines / ${coveredDiffBlocks} blocks`],
	};
	return { finding, ruleFinding };
}

export function evaluateZeroDiffCoverageTests(
	pkg: string,
	testNames: string[],
	totalDiffBlocks: number,
	coveredByTouchedTests: number,
	testFile: string,
	mode: "off" | "advisory" | "strict",
): CoverageFindingPair | null {
	if (mode === "off" || testNames.length === 0 || totalDiffBlocks < 8 || coveredByTouchedTests > 0) {
		return null;
	}
	const shown = testNames.slice(0, 4).join(", ");
	const message = `added/updated test(s) (${shown}) in ${pkg} executed 0/${totalDiffBlocks} modified production block(s); add falsifiable table cases that exercise the refactored code paths directly`;
	const isStrict = mode === "strict";
	return {
		finding: {
			pkg,
			severity: isStrict ? "universal" : "advisory",
			category: isStrict ? "rule" : "rule-advisory",
			message: isStrict ? message : `[89%] zero-diff-coverage-test: ${message}`,
			details: [`${testFile}:1 0/${totalDiffBlocks} modified blocks covered by ${shown}`],
		},
		ruleFinding: {
			rule: "zero-diff-coverage-test",
			file: testFile,
			line: 1,
			message,
			source: "coverage-gate:zero-diff-coverage-test",
			severity: isStrict ? "error" : "advisory",
			symbol: `${pkg}:${testNames[0]}`,
			value: totalDiffBlocks,
		},
	};
}

export function evaluateUnderTestedRefactor(
	pkg: string,
	totalCogDelta: number,
	addedTestLines: number,
	hasExistingPkgTests: boolean,
	mode: "off" | "advisory" | "strict",
): CoverageFindingPair | null {
	if (mode === "off" || !hasExistingPkgTests) return null;
	if (totalCogDelta > MIN_REFACTOR_COG_DROP || addedTestLines >= MIN_REFACTOR_TEST_LINES) return null;
	const details = [`${pkg}: cog_delta=${totalCogDelta}, added_test_lines=${addedTestLines}`];
	if (mode === "strict" && addedTestLines === 0) {
		const message = `package ${pkg} refactored ${totalCogDelta} cognitive complexity with 0 added test lines despite existing package tests; add focused table-driven boundary/precedence tests`;
		return {
			finding: { pkg, severity: "universal", category: "rule", message, details },
			ruleFinding: {
				rule: "under-tested-refactor",
				file: pkg,
				line: 1,
				message,
				source: "coverage-gate:under-tested-refactor",
				severity: "error",
				symbol: pkg,
				value: Math.abs(totalCogDelta),
			},
		};
	}
	const message = `package ${pkg} refactored ${totalCogDelta} cognitive complexity with only ${addedTestLines} added test line(s); double-check that every refactored file and precedence/error path has focused table test coverage`;
	return {
		finding: { pkg, severity: "advisory", category: "rule-advisory", message: `[88%] under-tested-refactor: ${message}`, details },
		ruleFinding: {
			rule: "under-tested-refactor",
			file: pkg,
			line: 1,
			message,
			source: "coverage-gate:under-tested-refactor",
			severity: "advisory",
			symbol: pkg,
			value: Math.abs(totalCogDelta),
		},
	};
}

export function countIntersection(a: Set<string>, b: Set<string>): number {
	let n = 0;
	for (const item of a) {
		if (b.has(item)) n += 1;
	}
	return n;
}

function partitionHelperDiffBlocks(
	diffBlocks: CoverBlock[],
	helpers: PrivateHelperSpan[],
): { byHelper: Map<string, Set<string>>; allHelper: Set<string>; caller: Set<string> } {
	const byHelper = new Map<string, Set<string>>();
	const allHelper = new Set<string>();
	const caller = new Set<string>();
	for (const h of helpers) byHelper.set(h.id, new Set<string>());
	for (const block of diffBlocks) {
		const key = blockKey(block);
		let matchedHelper = false;
		for (const h of helpers) {
			if (block.file === h.file && block.endLine >= h.startLine && block.startLine <= h.endLine) {
				byHelper.get(h.id)!.add(key);
				allHelper.add(key);
				matchedHelper = true;
			}
		}
		if (!matchedHelper) caller.add(key);
	}
	return { byHelper, allHelper, caller };
}

function compareOwnerCandidates(cand: OwnerCandidate, best: OwnerCandidate, helperSize: number): number {
	const candNearFull = cand.direct && cand.cov >= helperSize - 1 ? 1 : 0;
	const bestNearFull = best.direct && best.cov >= helperSize - 1 ? 1 : 0;
	if (candNearFull !== bestNearFull) return candNearFull - bestNearFull;
	if (cand.cov !== best.cov) return cand.cov - best.cov;
	if (cand.direct !== best.direct) return cand.direct ? 1 : -1;
	return best.rt.name.localeCompare(cand.rt.name);
}

function selectHelperOwner(
	helperBlocks: Set<string>,
	callerBlocks: Set<string>,
	rootTests: RootTestCoverage[],
): RootTestCoverage | null {
	let best: OwnerCandidate | null = null;
	for (const rt of rootTests) {
		const cov = countIntersection(rt.unionCov, helperBlocks);
		if (cov === 0) continue;
		const cand: OwnerCandidate = { rt, cov, direct: countIntersection(rt.unionCov, callerBlocks) === 0 };
		if (!best || compareOwnerCandidates(cand, best, helperBlocks.size) > 0) best = cand;
	}
	return best ? best.rt : null;
}

function isPureHelperReplay(
	leafCov: Set<string>,
	seenCov: Set<string>,
	helperBlocks: Set<string>,
	allHelperBlocks: Set<string>,
	ownerCov: Set<string>,
	allDiffKeys: Set<string>,
): boolean {
	let marginalCount = 0;
	let hitsTargetHelper = false;
	for (const key of leafCov) {
		if (seenCov.has(key) || !allDiffKeys.has(key)) continue;
		marginalCount += 1;
		if (!allHelperBlocks.has(key) || !ownerCov.has(key)) return false;
		if (helperBlocks.has(key)) hitsTargetHelper = true;
	}
	return marginalCount > 0 && hitsTargetHelper;
}

function seedBaselineCoverage(other: RootTestCoverage): Set<string> {
	const seenCov = new Set<string>(other.coveredByLeaf.get(other.leaves[0]) ?? []);
	for (const leaf of other.leaves) {
		if (other.newLeaves.has(leaf)) continue;
		const cov = other.coveredByLeaf.get(leaf);
		if (cov) {
			for (const key of cov) seenCov.add(key);
		}
	}
	return seenCov;
}

function findHelperReplayLeaves(
	other: RootTestCoverage,
	helperBlocks: Set<string>,
	allHelperBlocks: Set<string>,
	ownerCov: Set<string>,
	allDiffKeys: Set<string>,
): string[] {
	if (!other.coveredByLeaf.has(other.leaves[0])) return [];
	const seenCov = seedBaselineCoverage(other);
	const replays: string[] = [];
	for (let i = 1; i < other.leaves.length; i += 1) {
		const leaf = other.leaves[i];
		const leafCov = other.coveredByLeaf.get(leaf);
		if (!leafCov) continue;
		if (other.newLeaves.has(leaf) && isPureHelperReplay(leafCov, seenCov, helperBlocks, allHelperBlocks, ownerCov, allDiffKeys)) {
			replays.push(leaf);
		}
		for (const key of leafCov) seenCov.add(key);
	}
	return replays;
}

function buildFaninFinding(
	other: RootTestCoverage,
	helper: PrivateHelperSpan,
	ownerName: string,
	replayLeaves: string[],
	strict: boolean,
): CoverageFindingPair {
	const sample = replayLeaves.slice(0, 3).join(", ");
	const message = `test ${other.name} (${other.testFile}) replays ${replayLeaves.length} subtests (${sample}) that add 0 caller-specific diff blocks and only re-exercise private helper ${helper.name} already covered by ${ownerName}; keep 1-2 caller wiring cases on ${other.name} and test ${helper.name}'s edge-case matrix in one place (${ownerName})`;
	const ruleFinding: RuleFinding = {
		rule: "redundant-helper-fanin",
		file: other.testFile,
		line: 1,
		message,
		source: "coverage-gate:redundant-helper-fanin",
		severity: strict ? "error" : "advisory",
		symbol: `${other.pkg}:${other.name}:${helper.name}`,
		value: replayLeaves.length,
	};
	const finding: GateFinding = {
		pkg: other.pkg,
		severity: strict ? "universal" : "advisory",
		category: strict ? "rule" : "rule-advisory",
		message: strict ? message : `[89%] redundant-helper-fanin: ${message}`,
		details: replayLeaves.slice(0, 5),
	};
	return { finding, ruleFinding };
}

function collectFaninForHelper(
	helper: PrivateHelperSpan,
	helperBlocks: Set<string>,
	allHelperBlocks: Set<string>,
	owner: RootTestCoverage,
	rootTests: RootTestCoverage[],
	allDiffKeys: Set<string>,
): Array<{ other: RootTestCoverage; replays: string[] }> {
	const hits: Array<{ other: RootTestCoverage; replays: string[] }> = [];
	for (const other of rootTests) {
		if (other.name === owner.name && other.pkg === owner.pkg) continue;
		if (other.leaves.length < MIN_REPLAY_SUBTESTS) continue;
		const replays = findHelperReplayLeaves(other, helperBlocks, allHelperBlocks, owner.unionCov, allDiffKeys);
		if (replays.length >= MIN_REPLAY_SUBTESTS) hits.push({ other, replays });
	}
	return hits;
}

export function evaluateRedundantHelperFanin(
	helpers: PrivateHelperSpan[],
	diffBlocks: CoverBlock[],
	rootTests: RootTestCoverage[],
	strict: boolean,
): { findings: GateFinding[]; advisoryRules: RuleFinding[] } {
	const findings: GateFinding[] = [];
	const advisoryRules: RuleFinding[] = [];
	const { byHelper, allHelper, caller } = partitionHelperDiffBlocks(diffBlocks, helpers);
	const allDiffKeys = new Set(diffBlocks.map(blockKey));
	for (const helper of helpers) {
		const helperBlocks = byHelper.get(helper.id);
		if (!helperBlocks || helperBlocks.size < MIN_HELPER_DIFF_BLOCKS) continue;
		const owner = selectHelperOwner(helperBlocks, caller, rootTests);
		if (!owner) continue;
		for (const hit of collectFaninForHelper(helper, helperBlocks, allHelper, owner, rootTests, allDiffKeys)) {
			const pair = buildFaninFinding(hit.other, helper, owner.name, hit.replays, strict);
			findings.push(pair.finding);
			if (!strict) advisoryRules.push(pair.ruleFinding);
		}
	}
	return { findings, advisoryRules };
}

function countRedundantDiffBlocks(
	candCov: Set<string>,
	allDiffKeys: Set<string>,
	exportedCallerCov: Set<string>,
): number {
	let coveredCount = 0;
	for (const key of candCov) {
		if (!allDiffKeys.has(key)) continue;
		if (!exportedCallerCov.has(key)) return 0;
		coveredCount += 1;
	}
	return coveredCount;
}

function buildRedundantHelperTestFinding(
	cand: HelperTestCandidate,
	coveredCount: number,
): CoverageFindingPair {
	const message = `newly added internal test ${cand.name} (${cand.testFile}) covers 0 blocks in exported entrypoints and adds 0 unique diff blocks — all ${coveredCount} covered private-helper block(s) are already exercised by exported caller test(s); delete ${cand.name} or fold any distinct contract assertion into the caller table test`;
	const ruleFinding: RuleFinding = {
		rule: "redundant-helper-test",
		file: cand.testFile,
		line: 1,
		message,
		source: "coverage-gate:redundant-helper-test",
		severity: "advisory",
		symbol: `${cand.pkg}:${cand.name}`,
		value: coveredCount,
	};
	const finding: GateFinding = {
		pkg: cand.pkg,
		severity: "advisory",
		category: "rule-advisory",
		message: `[87%] redundant-helper-test: ${message}`,
		details: [`${cand.testFile}:1 ${cand.name} (${coveredCount} block(s))`],
	};
	return { finding, ruleFinding };
}

export function evaluateRedundantHelperTests(
	candidates: HelperTestCandidate[],
	exportedBlocks: Set<string>,
	diffBlocks: CoverBlock[],
): { findings: GateFinding[]; advisoryRules: RuleFinding[] } {
	const allDiffKeys = new Set(diffBlocks.map(blockKey));
	const exportedCallerCov = new Set<string>();
	for (const cand of candidates) {
		if (countIntersection(cand.cov, exportedBlocks) === 0) continue;
		for (const key of cand.cov) exportedCallerCov.add(key);
	}
	if (exportedCallerCov.size === 0) return { findings: [], advisoryRules: [] };
	const findings: GateFinding[] = [];
	const advisoryRules: RuleFinding[] = [];
	for (const cand of candidates) {
		if (!cand.isNew || countIntersection(cand.cov, exportedBlocks) > 0) continue;
		const coveredCount = countRedundantDiffBlocks(cand.cov, allDiffKeys, exportedCallerCov);
		if (coveredCount === 0) continue;
		const pair = buildRedundantHelperTestFinding(cand, coveredCount);
		findings.push(pair.finding);
		advisoryRules.push(pair.ruleFinding);
	}
	return { findings, advisoryRules };
}
