import { isWebLink } from "../../lib/external-link-policy";
import { isAoLink } from "../../lib/session-links";

export type ComposerLinkSegment = {
	text: string;
	href?: string;
	start: number;
	end: number;
};

/**
 * Candidate http(s) URLs and in-app `ao://` links in inline text. Delimiters and trailing sentence
 * punctuation are trimmed afterward so `(https://example.com).` yields
 * `https://example.com` while balanced parens like Wikipedia URLs stay intact.
 */
const RAW_URL = /(?:https?|ao):\/\/[^\s<>"'`]+/gi;

/** Characters that may immediately precede a standalone URL. */
const ALLOWED_BEFORE = /^[\s([{<"'“‘«‹]$/;

const TRAILING_PUNCTUATION = /[.,;:!?]+$/;
const TRAILING_QUOTES = /["'`”’»›>]+$/;
const PAIRED_DELIMITERS: ReadonlyArray<readonly [open: string, close: string]> = [
	["(", ")"],
	["[", "]"],
	["{", "}"],
];

function trimUrlCandidate(raw: string): string {
	let value = raw;
	while (value.length > 0) {
		const prev = value;
		value = value.replace(TRAILING_PUNCTUATION, "").replace(TRAILING_QUOTES, "");
		for (const [open, close] of PAIRED_DELIMITERS) {
			while (value.endsWith(close)) {
				let opens = 0;
				let closes = 0;
				for (const ch of value) {
					if (ch === open) opens += 1;
					else if (ch === close) closes += 1;
				}
				if (closes > opens) value = value.slice(0, -1);
				else break;
			}
		}
		if (value === prev) break;
	}
	return value;
}

/**
 * Whether a trimmed candidate is a complete web URL worth turning into a link.
 * Requires a real host (either `localhost`, an IPv6 literal, or a dotted host
 * with a non-empty last label) so half-typed prefixes like `https://a` stay text.
 */
export function isComposerWebUrl(candidate: string): boolean {
	if (!isWebLink(candidate)) return false;
	try {
		const url = new URL(candidate);
		const host = url.hostname.toLowerCase();
		if (!host || host.endsWith(".")) return false;
		if (host === "localhost" || (host.startsWith("[") && host.endsWith("]"))) return true;
		const lastDot = host.lastIndexOf(".");
		return lastDot > 0 && lastDot < host.length - 1;
	} catch {
		return false;
	}
}

/**
 * Characters typed right after a link chip that continue the URL rather than
 * punctuating prose. `?` and `:` are trimmed as trailing sentence punctuation
 * when alone, so they only continue a URL once followed by a URL-body character
 * (e.g. `?q=1`, `:8080`)—preventing a merge/split transform cycle on bare `?` or `:`.
 */
export function continuesComposerUrl(text: string): boolean {
	if (!text) return false;
	return /^(?:[A-Za-z0-9/#&=_%~+\-@]|[?:][A-Za-z0-9/#&=_%~+\-@])/.test(text);
}

/** Characters typed right before a link chip that break its leading word boundary. */
export function precedesComposerUrlInvalidly(text: string): boolean {
	if (!text) return false;
	const last = text[text.length - 1]!;
	if (!ALLOWED_BEFORE.test(last)) return true;
	let end = text.length - (last === "<" ? 1 : 0);
	while (text[end - 1] === " " || text[end - 1] === "\t") end -= 1;
	return text.endsWith("](", end);
}

/** Fast pre-check before running the full splitter. */
export function mayContainComposerUrl(text: string): boolean {
	return /(?:https?|ao):\/\//i.test(text);
}

/**
 * Fenced code blocks and closed Markdown inline code spans in single- or
 * multi-line text, matching opening and closing backtick runs of identical
 * length (CommonMark rules: inline code spans may cross single line breaks
 * within a paragraph, but not blank lines).
 */
export function codeRangesInText(text: string): Array<readonly [number, number]> {
	const ranges: Array<readonly [number, number]> = [];
	const len = text.length;
	let i = 0;
	while (i < len) {
		if (i === 0 || text[i - 1] === "\n") {
			const lineEnd = text.indexOf("\n", i);
			const endOfLine = lineEnd < 0 ? len : lineEnd;
			const fenceMatch = /^\s*(`{3,})/.exec(text.slice(i, endOfLine));
			if (fenceMatch) {
				const fenceLen = fenceMatch[1]!.length;
				const fenceStart = i;
				let pos = lineEnd < 0 ? len : lineEnd + 1;
				let closeEnd = len;
				while (pos < len) {
					const nextNl = text.indexOf("\n", pos);
					const nextEnd = nextNl < 0 ? len : nextNl;
					const closeMatch = /^\s*(`{3,})\s*$/.exec(text.slice(pos, nextEnd));
					if (closeMatch && closeMatch[1]!.length >= fenceLen) {
						closeEnd = nextNl < 0 ? len : nextNl + 1;
						break;
					}
					pos = nextNl < 0 ? len : nextNl + 1;
				}
				ranges.push([fenceStart, closeEnd]);
				i = closeEnd;
				continue;
			}
		}
		if (text[i] !== "`") {
			i += 1;
			continue;
		}
		let openLen = 0;
		while (i + openLen < len && text[i + openLen] === "`") openLen += 1;
		const blankLine = text.indexOf("\n\n", i + openLen);
		const searchEnd = blankLine < 0 ? len : blankLine;
		let j = i + openLen;
		let closeEnd = -1;
		while (j < searchEnd) {
			if (text[j] !== "`") {
				j += 1;
				continue;
			}
			let runLen = 0;
			while (j + runLen < searchEnd && text[j + runLen] === "`") runLen += 1;
			if (runLen === openLen) {
				closeEnd = j + runLen;
				break;
			}
			j += runLen;
		}
		if (closeEnd >= 0) {
			ranges.push([i, closeEnd]);
			i = closeEnd;
		} else {
			i += openLen;
		}
	}
	return ranges;
}

/**
 * Splits single- or multi-line text into plain text and standalone link
 * segments, skipping fenced code blocks, inline backtick code spans (including
 * multi-line spans), and markdown `[label](url)` link targets.
 * Pass `precomputedCodeRanges` when splitting a substring of a larger document
 * whose code spans may start or end outside this slice.
 */
export function splitComposerLinks(
	text: string,
	precomputedCodeRanges?: ReadonlyArray<readonly [number, number]>,
): ComposerLinkSegment[] {
	if (!text || !mayContainComposerUrl(text)) return [{ text, start: 0, end: text.length }];

	const codeRanges = precomputedCodeRanges ?? codeRangesInText(text);

	const segments: ComposerLinkSegment[] = [];
	let cursor = 0;

	for (const match of text.matchAll(RAW_URL)) {
		const start = match.index;
		const before = start > 0 ? text.slice(0, start) : "";
		if (before && precedesComposerUrlInvalidly(before)) continue;
		if (codeRanges.some(([from, to]) => start >= from && start < to)) continue;

		const trimmed = trimUrlCandidate(match[0]);
		if (!trimmed || !(isComposerWebUrl(trimmed) || isAoLink(trimmed))) continue;

		const end = start + trimmed.length;
		if (codeRanges.some(([from, to]) => start < to && end > from)) continue;

		if (start > cursor) {
			segments.push({ text: text.slice(cursor, start), start: cursor, end: start });
		}
		segments.push({ text: trimmed, href: trimmed, start, end });
		cursor = end;
	}

	if (segments.length === 0) return [{ text, start: 0, end: text.length }];
	if (cursor < text.length) {
		segments.push({ text: text.slice(cursor), start: cursor, end: text.length });
	}
	return segments;
}

/** Whether a line toggles a triple-backtick fenced code block. */
export function isCodeFenceLine(line: string): boolean {
	return /^\s*```/.test(line);
}

/** Whether `offset` inside a single line sits inside an unclosed inline backtick span. */
export function isInsideInlineCode(line: string, offset: number): boolean {
	const limit = Math.min(offset, line.length);
	let openLen: number | null = null;
	let i = 0;
	while (i < limit) {
		if (line[i] !== "`") {
			i += 1;
			continue;
		}
		let runLen = 0;
		while (i + runLen < limit && line[i + runLen] === "`") runLen += 1;
		if (openLen === null) openLen = runLen;
		else if (runLen === openLen) openLen = null;
		i += runLen;
	}
	return openLen !== null;
}
