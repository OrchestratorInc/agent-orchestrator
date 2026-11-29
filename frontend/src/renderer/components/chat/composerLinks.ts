import { isWebLink } from "../../lib/external-link-policy";

export type ComposerLinkSegment = {
	text: string;
	href?: string;
	start: number;
	end: number;
};

/**
 * Candidate http(s) URLs in inline text. Delimiters and trailing sentence
 * punctuation are trimmed afterward so `(https://example.com).` yields
 * `https://example.com` while balanced parens like Wikipedia URLs stay intact.
 */
const RAW_WEB_URL = /https?:\/\/[^\s<>"'`]+/gi;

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
	if (text.endsWith("](")) return true;
	return !ALLOWED_BEFORE.test(last);
}

/** Fast pre-check before running the full splitter. */
export function mayContainComposerUrl(text: string): boolean {
	return /https?:\/\//i.test(text);
}

/**
 * Closed Markdown inline code spans on a single line, matching opening and
 * closing backtick runs of identical length (CommonMark code span rules).
 */
function inlineCodeRanges(line: string): Array<readonly [number, number]> {
	const ranges: Array<readonly [number, number]> = [];
	let i = 0;
	while (i < line.length) {
		if (line[i] !== "`") {
			i += 1;
			continue;
		}
		let openLen = 0;
		while (i + openLen < line.length && line[i + openLen] === "`") openLen += 1;
		let j = i + openLen;
		let closeEnd = -1;
		while (j < line.length) {
			if (line[j] !== "`") {
				j += 1;
				continue;
			}
			let runLen = 0;
			while (j + runLen < line.length && line[j + runLen] === "`") runLen += 1;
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
 * Splits one line (or text run) into plain text and standalone web-link segments,
 * skipping inline backtick code spans and markdown `[label](url)` link targets.
 */
export function splitComposerLinks(text: string): ComposerLinkSegment[] {
	if (!text || !mayContainComposerUrl(text)) return [{ text, start: 0, end: text.length }];

	const codeRanges = inlineCodeRanges(text);

	const segments: ComposerLinkSegment[] = [];
	let cursor = 0;

	for (const match of text.matchAll(RAW_WEB_URL)) {
		const start = match.index;
		const before = start > 0 ? text.slice(0, start) : "";
		if (before && precedesComposerUrlInvalidly(before)) continue;
		if (codeRanges.some(([from, to]) => start >= from && start < to)) continue;

		const trimmed = trimUrlCandidate(match[0]);
		if (!trimmed || !isComposerWebUrl(trimmed)) continue;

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
