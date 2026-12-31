import { isExtensionlessCandidate, parseShellShebang } from "./shebang.ts";

export interface RationaleComment {
	line: number;
	preview: string;
	words: Set<string>;
}

interface RawCommentBlock {
	line: number;
	indent: string;
	rawFirst: string;
	bodies: string[];
}

const CODE_FILE_RE = /\.(?:go|py|[cm]?[jt]s|[jt]sx|sh|bash)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.(?:py|sh|bash)|[^/]+_test\.(?:go|py|sh|bash)|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|[^/]+\.bats)$/i;
const HASH_COMMENT_EXT_RE = /\.(?:py|sh|bash)$/i;
const SLASH_COMMENT_RE = /^([ \t]*)\/\/(.*)$/;
const HASH_COMMENT_RE = /^([ \t]*)#(.*)$/;
const TAGGED_RATIONALE_RE = /^\s*(?:\/\/|#)\s*(?:NOTE|WARN|WARNING|IMPORTANT|INVARIANT|WHY)\s*:/i;
const DIRECTIVE_OR_TODO_RE = /\b(?:TODO|FIXME|nolint|noqa|ts-ignore)\b|\bshellcheck\s+disable=/i;
const CODE_LINE_RE = /;\s*$|:=\s*|\bfunc\s+\w+\(|\bif\s+.*\{\s*$|\breturn\s+\w+\(/;

const STOPWORDS = new Set([
	"that", "this", "with", "from", "have", "been", "will", "when", "where", "what",
	"which", "while", "into", "onto", "over", "under", "only", "also", "just", "more",
	"most", "some", "such", "than", "then", "them", "they", "their", "there", "these",
	"those", "very", "does", "done", "make", "made", "must", "should", "could", "would",
	"cannot", "here", "each", "both", "same", "other", "after", "before", "because",
	"about", "above", "below", "between", "through", "during", "without", "within",
	"since", "until", "still", "even", "ever", "never", "always", "already", "being",
	"note", "warn", "warning", "important", "invariant",
]);

export function isRationaleCodeFile(filePath: string, src?: unknown): boolean {
	const normalized = filePath.replace(/\\/g, "/");
	if (TEST_FILE_RE.test(normalized)) return false;
	const text = typeof src === "string" ? src : undefined;
	if (text !== undefined && parseShellShebang(text).isZsh) return false;
	if (CODE_FILE_RE.test(normalized)) return true;
	if (text !== undefined && isExtensionlessCandidate(normalized)) {
		return parseShellShebang(text).dialect !== null;
	}
	return false;
}

function flushBlock(blocks: RawCommentBlock[], current: RawCommentBlock | null): null {
	if (current) blocks.push(current);
	return null;
}

function extractCommentBlocks(filePath: string, src: string): RawCommentBlock[] {
	const re = HASH_COMMENT_EXT_RE.test(filePath) || src.startsWith("#!") ? HASH_COMMENT_RE : SLASH_COMMENT_RE;
	const lines = src.split(/\r?\n/);
	const blocks: RawCommentBlock[] = [];
	let current: RawCommentBlock | null = null;
	const startIdx = lines.length > 0 && lines[0].startsWith("#!") ? 1 : 0;
	for (let i = startIdx; i < lines.length; i++) {
		const match = re.exec(lines[i]);
		if (!match) {
			current = flushBlock(blocks, current);
			continue;
		}
		if (current?.indent === match[1]) {
			current.bodies.push(match[2]);
			continue;
		}
		flushBlock(blocks, current);
		current = { line: i + 1, indent: match[1], rawFirst: lines[i], bodies: [match[2]] };
	}
	flushBlock(blocks, current);
	return blocks;
}

function countAlphaChars(text: string): number {
	return (text.match(/[A-Za-z]/g) ?? []).length;
}

function isRationaleBlock(block: RawCommentBlock): boolean {
	const text = block.bodies.map(b => b.trim()).join(" ");
	const alpha = countAlphaChars(text);
	if (TAGGED_RATIONALE_RE.test(block.rawFirst)) {
		return alpha >= 30 && !DIRECTIVE_OR_TODO_RE.test(text);
	}
	if (block.indent.length < 1 || block.bodies.length < 2 || alpha < 90) {
		return false;
	}
	if (DIRECTIVE_OR_TODO_RE.test(text)) {
		return false;
	}
	return !block.bodies.some(line => CODE_LINE_RE.test(line));
}

function significantWords(text: string): Set<string> {
	const out = new Set<string>();
	const matches = text.toLowerCase().match(/[a-z]{4,}/g) ?? [];
	for (const word of matches) {
		if (!STOPWORDS.has(word)) out.add(word);
	}
	return out;
}

function formatPreview(text: string): string {
	const compact = text.replace(/\s+/g, " ").trim();
	return compact.length <= 80 ? compact : `${compact.slice(0, 77)}...`;
}

export function extractAllCommentWordSets(filePath: string, src: string): Set<string>[] {
	return extractCommentBlocks(filePath, src).map(block => significantWords(block.bodies.join(" ")));
}

export function extractRationaleComments(filePath: string, src: string): RationaleComment[] {
	if (!isRationaleCodeFile(filePath, src)) return [];
	const out: RationaleComment[] = [];
	for (const block of extractCommentBlocks(filePath, src)) {
		if (!isRationaleBlock(block)) continue;
		const text = block.bodies.map(b => b.trim()).join(" ");
		const words = significantWords(text);
		if (words.size === 0) continue;
		out.push({ line: block.line, preview: formatPreview(text), words });
	}
	return out;
}

function isPreservedIn(comment: RationaleComment, candidateWordSets: readonly Set<string>[]): boolean {
	const minOverlap = Math.min(comment.words.size, Math.max(3, Math.ceil(comment.words.size * 0.5)));
	for (const words of candidateWordSets) {
		let shared = 0;
		for (const word of comment.words) {
			if (words.has(word)) shared++;
		}
		if (shared >= minOverlap) return true;
	}
	return false;
}

export function findDroppedRationaleComments(
	filePath: string,
	baseSrc: string,
	currentCommentWordSets: readonly Set<string>[],
): RationaleComment[] {
	return extractRationaleComments(filePath, baseSrc).filter(comment => !isPreservedIn(comment, currentCommentWordSets));
}
