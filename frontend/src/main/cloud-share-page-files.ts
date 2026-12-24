/**
 * The files a shared HTML page uses: the images and other files it refers to
 * by relative path, which its share link serves beside it, each at the path
 * the browser asks for once it resolves the page's relative URL. A page is
 * served at its link's root, so "images/a.png" in the page is served at
 * /images/a.png and read from images/a.png next to the page in the session's
 * artifacts folder.
 *
 * What those files use goes too: a stylesheet's url() and @import, a
 * script's module imports, new URL(..., import.meta.url) and fetch() of a
 * fixed path, and what a framed or linked page uses, each resolved as the
 * browser would, from the file that names it (fetch() from the page the
 * script runs in). Paths a script builds at run time are guessed
 * (scriptBuiltReferences).
 *
 * Files anywhere in the session's artifacts can be included, the page's own
 * folder or beside it ("../shared/site.css"). The link serves them at their
 * paths under the deepest folder they and the page share, and serves the page
 * at its own path there (entryPath), so each relative URL is asked for at the
 * path its file has. A page whose files are all in its own folder is served
 * at the link's root, as before. A control plane too old to serve a page at
 * its own path gets the page's folder alone. One a page reaches by an
 * absolute path, or that leaves the session's artifacts, is never included.
 * A video goes to the control plane, which
 * serves it from its video CDN, and refuses it while that CDN is off.
 * Anything not included is reported, so the person knows the shared page
 * will miss it.
 * A URL on another site (https://, http:// or //) is reported as an external
 * load (PageFilesFound.external): the shared page cannot load it as it is,
 * since the share host lets a page load only its own link's files, so a
 * library from a known CDN is copied into the link (cloud-share-libraries.ts)
 * and anything else is said to be left out. data:, blob: and the like are
 * left alone: they load nothing from elsewhere.
 */

import path from "node:path";
import { type CloudSharePageFileSkipReason, isStreamingPlaylist, isUnplayableShareVideo } from "../shared/cloud-share";
import { CloudShareError, MAX_SCANNED_PAGE, readShareFileScan, resolveShareFile, type ResolvedShareFile } from "./cloud-share";

/**
 * The most files a link serves beside its own on a control plane that takes
 * them in one list only (no pageFileBatches): its limit.
 */
export const MAX_PAGE_FILES = 200;

/**
 * The most files a page's lookups ask about, found or not: each may be a
 * request to a remote host, so a page naming thousands of missing images
 * stops here rather than asking about every one.
 */
export const MAX_PAGE_LOOKUPS = 1000;

/** How many files a page includes, and how many it looks up to find them. */
export interface PageFileLimits {
	files: number;
	lookups: number;
}

/** A control plane that takes a page's files in one list: MAX_PAGE_FILES. */
export const LISTED_PAGE_FILE_LIMITS: PageFileLimits = { files: MAX_PAGE_FILES, lookups: MAX_PAGE_LOOKUPS };

/**
 * A control plane that takes a page's files in batches (pageFileBatches)
 * serves any number: a page includes every file it uses, bounded only by
 * what it and the files it reads name (MAX_SCANNED_PAGE_FILES_BYTES).
 */
export const BATCHED_PAGE_FILE_LIMITS: PageFileLimits = { files: Number.POSITIVE_INFINITY, lookups: Number.POSITIVE_INFINITY };

/** Why a file the page uses is not included; "limit" is past the files or lookups a page has (PageFileLimits). */
export type PageFileSkipReason = CloudSharePageFileSkipReason;

export interface PageFile<T = ResolvedShareFile> {
	/** Where the link serves it, relative to its root. */
	path: string;
	/**
	 * The path the page names it by in the session's artifacts, before any
	 * symlink is followed: file is what it resolves to now.
	 */
	referencedPath: string;
	file: T;
	/**
	 * The version it was read at to find what it uses (a stylesheet, script
	 * or page): a copy published at another version may use files not looked for.
	 */
	scannedFingerprint?: string;
	/** The SHA-256 of the bytes read then, when the reader gave one: catches a rewrite that keeps the version. */
	scannedSha256?: string;
}

export interface PageFileSkip {
	/** The reference as the page writes it. */
	reference: string;
	reason: PageFileSkipReason;
	/**
	 * For a missing file, or one on an outdated host, its path in the
	 * session's artifacts: a later change to it offers the page again.
	 */
	relativePath?: string;
}

/** A URL the page loads a file from, and whether an SVG <use> names it. */
export interface PageReference {
	url: string;
	svgUse?: true;
	/**
	 * Resolved from the page a script runs in, not from the script: a
	 * fetch() path, which the browser reads against the document's URL.
	 */
	fromDocument?: true;
	/** The integrity attribute of the <script> or <link> that names it, checked on a library's copy. */
	integrity?: string;
	/**
	 * A module import by a bare specifier ("three", "three/addons/x.js"),
	 * which loads a file only through the page's import map.
	 */
	bare?: true;
	/** Read as data, not run: new URL(x, import.meta.url) passed straight to fetch(). It resolves from the script. */
	data?: true;
	/** Put together from a script's strings: one that doesn't exist is not reported. */
	guessed?: true;
	/** The built paths a guess fills, as shown ("icons/…"). With an empty url, it only names the path. */
	patterns?: string[];
	/** A cap left some guesses for this built path untried. */
	cut?: true;
}

/** Whether a file is shared as a page whose files go with it. */
export function isSharePage(name: string): boolean {
	return /\.html?$/i.test(name);
}

const ENTITIES: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };

function decodeEntities(value: string): string {
	return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
		if (name[0] === "#") {
			const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return ENTITIES[name.toLowerCase()] ?? whole;
	});
}

/** Runs of what a tag's name, an attribute's name or an unquoted value holds, and of HTML's spaces. */
const TAG_NAME = /[^\t\n\f\r />]*/y;
const ATTRIBUTE_NAME = /[^\t\n\f\r />=]*/y;
const UNQUOTED_VALUE = /[^\t\n\f\r >]*/y;
const SPACES = /[\t\n\f\r ]*/y;
const SPACES_OR_SLASHES = /[\t\n\f\r /]*/y;

/** The index just past what pattern (sticky, matching any run, an empty one too) matches in text at index. */
function pastRun(pattern: RegExp, text: string, index: number): number {
	pattern.lastIndex = index;
	pattern.exec(text);
	return pattern.lastIndex;
}

/**
 * The tag whose name starts at start in html, as a browser reads it: its
 * name, lowercased, its attributes, the first of each name winning, each
 * value with its entities decoded, and the index just past its ">". A quoted
 * value is opaque, so markup written in one is not a tag. Null for a tag the
 * file ends inside, which a browser drops with the rest of the file.
 */
function readTag(html: string, start: number): { name: string; attrs: Map<string, string>; end: number } | null {
	let j = pastRun(TAG_NAME, html, start);
	const name = html.slice(start, j).toLowerCase();
	const attrs = new Map<string, string>();
	for (;;) {
		j = pastRun(SPACES_OR_SLASHES, html, j);
		if (j >= html.length) return null;
		if (html[j] === ">") return { name, attrs, end: j + 1 };
		const nameStart = j;
		// A name's first character may be "=".
		j = pastRun(ATTRIBUTE_NAME, html, j + 1);
		const attribute = html.slice(nameStart, j).toLowerCase();
		let value = "";
		const equals = pastRun(SPACES, html, j);
		if (html[equals] === "=") {
			j = pastRun(SPACES, html, equals + 1);
			const quote = html[j];
			if (quote === '"' || quote === "'") {
				const close = html.indexOf(quote, j + 1);
				if (close === -1) return null;
				value = html.slice(j + 1, close);
				j = close + 1;
			} else {
				const valueStart = j;
				j = pastRun(UNQUOTED_VALUE, html, j);
				value = html.slice(valueStart, j);
			}
		}
		if (!attrs.has(attribute)) attrs.set(attribute, decodeEntities(value));
	}
}

/**
 * An element the page's markup opens: its name, its attributes, and what a
 * <script> or <style> holds; where its tag starts and ends, and where what
 * it holds ends (textEnd).
 */
export interface PageElement {
	name: string;
	attrs: Map<string, string>;
	text?: string;
	start: number;
	end: number;
	textEnd?: number;
}

/** Elements whose content a browser reads as text, never as markup: a tag written in one loads nothing. */
const TEXT_ELEMENTS = new Set(["textarea", "title", "xmp", "noembed", "noframes", "iframe"]);

const HTML_COMMENT = /<!--(?:-?>|[\s\S]*?--!?>)/y;

/** Where the end tag of a <script>, <style> or text element named name starts, from from on; -1 when the file ends first. */
function endTagAt(html: string, name: string, from: number): number {
	const pattern = new RegExp(`</${name}[\\t\\n\\f\\r />]`, "gi");
	pattern.lastIndex = from;
	return pattern.exec(html)?.index ?? -1;
}

/**
 * The elements the page's markup opens, in order, read left to right as a
 * browser reads them: a comment, a quoted attribute value, and what a
 * <script>, a <style> or a text element (<textarea>, <title>, ...) holds are
 * not markup, so a tag written in one is no element. Each character is read
 * once, so a page that never closes a tag or comment takes time in step with
 * its size: what follows one the file ends inside is dropped, as a browser
 * drops it.
 */
export function pageElements(html: string): PageElement[] {
	const elements: PageElement[] = [];
	let i = 0;
	while (i < html.length) {
		const open = html.indexOf("<", i);
		if (open === -1) break;
		if (html.startsWith("<!--", open)) {
			HTML_COMMENT.lastIndex = open;
			if (!HTML_COMMENT.exec(html)) break;
			i = HTML_COMMENT.lastIndex;
			continue;
		}
		const next = html[open + 1];
		// A doctype, CDATA section or processing instruction runs to the next ">".
		if (next === "!" || next === "?") {
			const close = html.indexOf(">", open + 2);
			if (close === -1) break;
			i = close + 1;
			continue;
		}
		const nameAt = next === "/" ? open + 2 : open + 1;
		if (!/[a-z]/i.test(html[nameAt] ?? "")) {
			i = open + 1;
			continue;
		}
		const tag = readTag(html, nameAt);
		if (!tag) break;
		i = tag.end;
		if (next === "/") continue;
		const element: PageElement = { name: tag.name, attrs: tag.attrs, start: open, end: tag.end };
		elements.push(element);
		if (tag.name === "plaintext") break;
		if (tag.name !== "script" && tag.name !== "style" && !TEXT_ELEMENTS.has(tag.name)) continue;
		const end = endTagAt(html, tag.name, i);
		if (tag.name === "script" || tag.name === "style") {
			element.textEnd = end === -1 ? html.length : end;
			element.text = html.slice(i, element.textEnd);
		}
		if (end === -1) break;
		i = end;
	}
	return elements;
}

/** The URLs a srcset lists, without their width or density descriptors. */
function srcsetURLs(value: string): string[] {
	return value.split(",").map((candidate) => candidate.trim().split(/\s+/)[0]).filter(Boolean);
}

const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s(]*))\s*\)/gi;
const CSS_IMPORT = /@import\s+(?:"([^"]*)"|'([^']*)')/gi;

/** A "/" after one of these starts a regular expression, not a division. */
const REGEX_AFTER = new Set("(,=:[!&|?{};+-*%<>~^".split(""));
/** Nor after one of these words. */
const REGEX_AFTER_WORD = /(?:^|[^\w$.])(?:return|typeof|instanceof|in|new|delete|void|throw|case|do|else|yield|await)$/;
/** Nor after "of" that follows a name, "]", "}" or ")", as in for (x of /a/g); "of" alone is a name, as in of / 2. */
const REGEX_AFTER_OF = /(?:[\w$]\s+|[\])}]\s*)of$/;
/** A "(" after one of these holds a condition: a "/" after its ")" starts a regular expression, as in if (x) /a/.test(s). */
const CONDITION_BEFORE = /(?:^|[^\w$.])(?:if|while|for|with|for\s+await)$/;
/** A postfix "++" or "--", after a name, "]" or ")" on its line: a "/" after it divides, as in n++ / 2. */
const POSTFIX_UPDATE = /[\w$)\]][^\S\n\r\u2028\u2029]*(?:\+\+|--)$/;
/** How deep template literals nest in each other's ${} before the rest of a script is taken as one's text. */
const MAX_TEMPLATE_DEPTH = 256;

/** Whether a "/" at index in a script's code, read from from on, starts a regular expression: last is the code's last character that is not a space. */
function startsRegex(text: string, index: number, from: number, last: string): boolean {
	const before = (length: number) => text.slice(Math.max(from, index - length), index).trimEnd();
	if ((last === "+" || last === "-") && POSTFIX_UPDATE.test(before(40)) && !REGEX_AFTER_WORD.test(before(40).slice(0, -2).trimEnd())) return false;
	return last === "" || REGEX_AFTER.has(last) || REGEX_AFTER_WORD.test(before(12)) || REGEX_AFTER_OF.test(before(40));
}

/** From a regular expression's "/" at start, the index just past its closing "/", or its line's end; a "/" escaped or in a [...] class does not close it. */
function endOfRegex(text: string, start: number, to: number): number {
	let j = start + 1;
	let inClass = false;
	while (j < to && text[j] !== "\n") {
		const c = text[j];
		if (c === "\\") {
			j += 2;
			continue;
		}
		if (c === "[") inClass = true;
		else if (c === "]") inClass = false;
		else if (c === "/" && !inClass) break;
		j += 1;
	}
	return Math.min(j + 1, to);
}

/** What a script's code last reads as after char at index: the ")" closing if (...), while (...), for (...) or with (...) reads as "{", as a statement starts after it. */
function codeAfter(text: string, index: number, from: number, char: string, parens: boolean[]): string {
	if (char === "(") parens.push(CONDITION_BEFORE.test(text.slice(Math.max(from, index - 16), index).trimEnd()));
	return char === ")" && parens.pop() === true ? "{" : char;
}

/**
 * text as long as it is, with what is not code blanked to spaces (line breaks
 * kept), so a pattern matched in it finds only code, and what it captured
 * reads from text at the same place. Comments are blanked. In a script, so is
 * what each string, template literal and regular expression holds, its quotes
 * kept: a call written inside a string ('fetch("x")') is not code, and a
 * comment opener inside one (an Accept header of "*\/*", a pattern such as
 * /\/*$/, a URL built as `${base}//x`) is not taken for a comment. A template
 * literal that holds a ${} is filled with "$" instead, so it never reads as a
 * fixed path, and the code in each ${} is masked as code, so what it calls is
 * found. Past MAX_TEMPLATE_DEPTH nested templates, the rest is template text.
 * In a stylesheet, an unquoted url() is kept whole, and a string only as
 * url("x")'s or @import "x"'s argument: any other (content: "url(x)") is text.
 */
export function maskedSource(text: string, kind: "js" | "css"): string {
	const out: string[] = [];
	const n = text.length;
	const fill = (from: number, to: number, char: string) => text.slice(from, to).replace(/[^\n]/g, char);
	// Where each template literal, and the code in each ${}, ends, by where it starts: each is found once, however deep.
	const templateEnds = new Map<number, number>();
	const codeEnds = new Map<number, number>();
	// The template literals that hold a ${}, by where they start.
	const substituted = new Set<number>();
	// From a quote at start, the index just past its string; a template's "${" holds code, nested templates included.
	const endOfQuoted = (start: number, depth: number): number => {
		const quote = text[start];
		const known = quote === "`" ? templateEnds.get(start) : undefined;
		if (known !== undefined) return known;
		let j = start + 1;
		let end = n;
		while (j < n) {
			const char = text[j];
			if (char === "\\") {
				j += 2;
				continue;
			}
			if (char === quote) {
				end = j + 1;
				break;
			}
			// A string that a line ends unclosed ends there, so one stray quote cannot swallow the file.
			if (quote !== "`" && char === "\n") {
				end = j;
				break;
			}
			if (quote === "`" && char === "$" && text[j + 1] === "{") {
				substituted.add(start);
				if (depth >= MAX_TEMPLATE_DEPTH) break;
				j = endOfCode(j + 2, depth + 1);
				continue;
			}
			j += 1;
		}
		if (quote === "`") templateEnds.set(start, end);
		return end;
	};
	// From inside a template's "${", the index just past its closing "}"; a "}" in a comment does not close it.
	const endOfCode = (start: number, depth: number): number => {
		const known = codeEnds.get(start);
		if (known !== undefined) return known;
		let braces = 1;
		let j = start;
		let last = "";
		const parens: boolean[] = [];
		while (j < n && braces > 0) {
			const char = text[j];
			if (char === '"' || char === "'" || char === "`") {
				j = endOfQuoted(j, depth);
				last = char;
				continue;
			}
			if (char === "/" && (text[j + 1] === "*" || text[j + 1] === "/")) {
				const block = text[j + 1] === "*";
				const close = block ? text.indexOf("*/", j + 2) : text.indexOf("\n", j + 2);
				j = close === -1 ? n : block ? close + 2 : close;
				continue;
			}
			// A regular expression's "{", "}" or quote is not code (mask reads it the same way).
			if (char === "/" && startsRegex(text, j, start, last)) {
				j = endOfRegex(text, j, n);
				last = ")";
				continue;
			}
			if (char === "{") braces += 1;
			else if (char === "}") braces -= 1;
			if (char !== " " && char !== "\n" && char !== "\t" && char !== "\r") last = codeAfter(text, j, start, char, parens);
			j += 1;
		}
		codeEnds.set(start, j);
		return j;
	};
	// text from from to to, code depth templates deep: copied as it is, a run at a time from kept, the rest blanked.
	const mask = (from: number, to: number, depth: number): void => {
		let i = from;
		let kept = from;
		// The code's last character that is not a space, and where it is, to tell a regular expression from a division.
		let last = "";
		let lastAt = -1;
		// For each "(" still open, whether it holds a condition (CONDITION_BEFORE).
		const parens: boolean[] = [];
		// A literal from i to end: its delimiters kept, what it holds blanked.
		const literal = (end: number, closing: boolean) => {
			const inner = end - (closing ? 1 : 0);
			out.push(text.slice(kept, i));
			if (text[i] === "`" && substituted.has(i)) {
				out.push("`");
				template(i + 1, inner, depth);
			} else {
				out.push(text[i], fill(i + 1, inner, " "));
			}
			out.push(text.slice(inner, end));
			kept = end;
			i = end;
		};
		while (i < to) {
			const char = text[i];
			const next = i + 1 < to ? text[i + 1] : "";
			if (char === "/" && (next === "*" || (kind === "js" && next === "/"))) {
				const close = next === "*" ? text.indexOf("*/", i + 2) : text.indexOf("\n", i + 2);
				const end = close === -1 ? to : Math.min(next === "*" ? close + 2 : close, to);
				out.push(text.slice(kept, i), fill(i, end, " "));
				kept = end;
				i = end;
				continue;
			}
			if (char === '"' || char === "'" || (kind === "js" && char === "`")) {
				const end = Math.min(endOfQuoted(i, depth), to);
				const closing = end > i + 1 && text[end - 1] === char;
				// A stylesheet's string loads a file only as url("x")'s or @import "x"'s, a comment between them or not; any other (content: "url(x)") is text.
				if (kind === "js" || !/(?:url\(|@import)$/i.test(text.slice(Math.max(from, lastAt - 6), lastAt + 1))) literal(end, closing);
				else i = end;
				last = char;
				lastAt = end - 1;
				continue;
			}
			if (kind === "js" && char === "/" && startsRegex(text, i, from, last)) {
				const end = endOfRegex(text, i, to);
				literal(end, text[end - 1] === "/" && end > i + 1);
				// A "/" right after a regular expression divides.
				last = ")";
				lastAt = end - 1;
				continue;
			}
			if (kind === "css" && (char === "u" || char === "U") && /^url\(\s*[^"'\s)]/i.test(text.slice(i, i + 6))) {
				const close = text.indexOf(")", i);
				i = close === -1 || close >= to ? to : close + 1;
				last = ")";
				lastAt = i - 1;
				continue;
			}
			if (char !== " " && char !== "\n" && char !== "\t" && char !== "\r") {
				last = kind === "js" ? codeAfter(text, i, from, char, parens) : char;
				lastAt = i;
			}
			i += 1;
		}
		out.push(text.slice(kept, to));
	};
	// A template literal's text from from to to, when it holds a ${}: filled with "$", so it never
	// reads as a fixed path, and each ${}'s code masked as code is, so a call in one (`${fetch("x")}`) is found.
	const template = (from: number, to: number, depth: number): void => {
		let j = from;
		let run = from;
		while (j < to) {
			if (text[j] === "\\") {
				j += 2;
				continue;
			}
			if (text[j] === "$" && text[j + 1] === "{" && depth < MAX_TEMPLATE_DEPTH) {
				out.push(fill(run, j, "$"), "${");
				const end = Math.min(endOfCode(j + 2, depth + 1), to);
				const closed = text[end - 1] === "}";
				mask(j + 2, closed ? end - 1 : end, depth + 1);
				if (closed) out.push("}");
				j = end;
				run = end;
				continue;
			}
			j += 1;
		}
		out.push(fill(run, Math.min(j, to), "$"));
	};
	mask(0, n, 0);
	return out.join("");
}

function cssURLs(css: string): string[] {
	const text = maskedSource(css, "css");
	return [...text.matchAll(CSS_IMPORT), ...text.matchAll(CSS_URL)]
		.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
		.map((match) => match[1] ?? match[2] ?? match[3] ?? "")
		.filter(Boolean);
}

/** The files a stylesheet loads: url() (fonts, images, @import url()) and @import "x.css". */
export function stylesheetReferences(css: string): PageReference[] {
	return cssURLs(css).map((url) => ({ url }));
}

const QUOTED = String.raw`(?:"([^"\n]*)"|'([^'\n]*)'|\x60([^\x60$\n]*)\x60)`;
/** import ... from "x", export ... from "x", and import "x": a default name, * or * as name, or {...}, before from. */
// "d": each capture's place, to read the path from the script itself (see maskedSource).
const STATIC_IMPORT = new RegExp(
	String.raw`(?:^|[;\s})])(?:import|export)\b\s*(?:(?:[\w$]+\s*,?\s*)?(?:\*\s*(?:as\s+[\w$]+\s*)?|\{[^{}]*\}\s*)?from)?\s*` + QUOTED,
	"dg",
);
const DYNAMIC_IMPORT = new RegExp(String.raw`\bimport\s*\(\s*` + QUOTED + String.raw`\s*[,)]`, "dg");
const META_URL = new RegExp(String.raw`\bnew\s+URL\s*\(\s*` + QUOTED + String.raw`\s*,\s*import\.meta\.url\s*\)`, "dg");
const FETCH = new RegExp(String.raw`\bfetch\s*\(\s*` + QUOTED + String.raw`\s*[,)]`, "dg");

/** The objects whose fetch is the browser's own. */
const GLOBAL_OBJECTS = new Set(["window", "self", "globalThis"]);

/**
 * Whether the fetch( at index in code calls the browser's fetch: bare, or as
 * window.fetch, self.fetch or globalThis.fetch. Another object's method of
 * that name (client.fetch("x")) loads no file of the page's.
 */
function callsGlobalFetch(code: string, index: number): boolean {
	if (code[index - 1] === "$") return false;
	let j = index;
	while (j > 0 && /\s/.test(code[j - 1])) j -= 1;
	if (code[j - 1] !== ".") return true;
	j -= 1;
	while (j > 0 && /\s/.test(code[j - 1])) j -= 1;
	let start = j;
	while (start > 0 && /[\w$]/.test(code[start - 1])) start -= 1;
	if (!GLOBAL_OBJECTS.has(code.slice(start, j))) return false;
	while (start > 0 && /\s/.test(code[start - 1])) start -= 1;
	return code[start - 1] !== ".";
}

/** Whether the import( at index is a dynamic import, not a method like loader.import("x"). */
function callsImport(code: string, index: number): boolean {
	if (code[index - 1] === "$") return false;
	let j = index;
	while (j > 0 && /\s/.test(code[j - 1])) j -= 1;
	return code[j - 1] !== "." || code.slice(j - 3, j) === "...";
}

/** Whether what is at index in code is the browser's fetch()'s first argument. */
function passedToFetch(code: string, index: number): boolean {
	const from = Math.max(0, index - 64);
	const call = /\bfetch\s*\(\s*$/.exec(code.slice(from, index));
	return call !== null && callsGlobalFetch(code, from + call.index);
}

const JS_ESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "0": "\0" };

/** A JavaScript string's value from what its quotes hold, escapes decoded: "data.json" is "data.json". */
function decodeJSString(raw: string): string {
	if (!raw.includes("\\")) return raw;
	return raw.replace(
		/\\(?:u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2})|(\r\n|[\s\S]))/gi,
		(whole: string, braced?: string, four?: string, two?: string, other?: string) => {
			const hex = braced ?? four ?? two;
			if (hex !== undefined) {
				const code = Number.parseInt(hex, 16);
				return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
			}
			// An escaped line break continues the line.
			if (other === undefined || /^(?:\r\n|[\r\n\u2028\u2029])$/.test(other)) return "";
			return JS_ESCAPES[other] ?? other;
		},
	);
}

/**
 * The files a script loads by a fixed path: module imports and
 * new URL(..., import.meta.url), resolved from the script, and fetch(),
 * resolved from the page it runs in. A bare import ("lodash") names a
 * package, not a file: it is marked bare, and loads a file only through the
 * page's import map (pageImportMap). Only code is matched (see
 * maskedSource): a commented-out import, or a call written inside a string,
 * is not looked for.
 */
export function scriptReferences(js: string): PageReference[] {
	const found: PageReference[] = [];
	for (const { url, how, data } of scriptLoads(js)) {
		if (how === "url") found.push({ url, ...(data ? { data } : {}) });
		else if (how === "fetch") found.push({ url, fromDocument: true });
		// A path, or a URL on another site; a bare specifier loads only through the page's import map.
		else if (/^(\.{1,2}\/|\/|https?:\/\/)/i.test(url)) found.push({ url });
		else if (!SCHEME.test(url)) found.push({ url, bare: true });
	}
	return found;
}

/** A string a script loads a file by: where it is in the script (its quotes excluded), what it says, and how it loads it. */
export interface ScriptLoad {
	start: number;
	end: number;
	url: string;
	how: "module" | "url" | "fetch";
	/** A "url" passed straight to fetch(): its file is read, not run. */
	data?: true;
}

/**
 * Each string a script loads a file by, in order: a module import or
 * export from, import(), new URL(x, import.meta.url) and the browser's
 * fetch(). scriptReferences reads these, and a library's copy rewrites them.
 */
export function scriptLoads(js: string): ScriptLoad[] {
	const code = maskedSource(js, "js");
	const found: ScriptLoad[] = [];
	const take = (pattern: RegExp, how: ScriptLoad["how"], calls: (index: number) => boolean = () => true) => {
		for (const match of code.matchAll(pattern)) {
			if (!calls(match.index ?? 0)) continue;
			const place = match.indices?.[1] ?? match.indices?.[2] ?? match.indices?.[3];
			const url = place ? decodeJSString(js.slice(place[0], place[1])) : "";
			if (place && url) found.push({ start: place[0], end: place[1], url, how, ...(how === "url" && passedToFetch(code, match.index ?? 0) ? { data: true as const } : {}) });
		}
	};
	take(STATIC_IMPORT, "module");
	take(DYNAMIC_IMPORT, "module", (index) => callsImport(code, index));
	take(META_URL, "url");
	take(FETCH, "fetch", (index) => callsGlobalFetch(code, index));
	return found.sort((a, b) => a.start - b.start);
}

const GUESSED_TYPES = /\.(?:png|jpe?g|gif|svg|webp|avif|ico|bmp|apng|mp4|webm|m4v|mov|ogv|mp3|wav|ogg|oga|m4a|aac|flac|opus|woff2?|ttf|otf)$/i;
export const MAX_SCRIPT_GUESSES = 1000;
export const MAX_BARE_GUESSES = 1000;
const MAX_SCRIPT_GUESS_TRIES = 20_000;
const MAX_SCRIPT_GUESS_WORK = 4_000_000;
const BUILT_PATH_WORK = 400;
const MAX_PATH_PART = 200;
const MAX_EXPRESSION = 1000;
const MAX_CONTEXT = 200;
const PATH_CHAR = /[\w\-.~%@+/\u0080-\uffff]/;
/** Takes every quote as a possible opening one, so a string it can't use never hides the next. */
const QUOTED_NAME = /(["'`])(?=([^"'`\t\r\n\\<>{}$|;]{1,200})\\?\1)/g;
/** Words a path's ending completes: "logo" for icons/….png. */
const FILL_WORD = /^[\w@%\u0080-\uffff](?:[\w\-./~%@+\u0080-\uffff]*[\w\-~%@\u0080-\uffff])?$/;
const CONCATENATED = /["'`][ \t\r\n]*\+(?![+=])/g;
const COMMENTED_OUT = /\n[ \t]*\/\/[^\n]*$/;
/** href counts only on tags that load a file: a link's href opens a page. */
const LOADS_BEFORE = /(?:\b(?:src|poster|srcset)["']?\s*[=:]\s*\{?\s*|<(?:link|image|feImage)\b[^<>]*\bhref\s*=\s*\{?\s*|url\(\s*|setAttribute\(\s*["'](?:src|poster)["']\s*,\s*)\\?["'`]?$/i;

function guessable(relative: string): boolean {
	let decoded: string;
	try {
		decoded = decodeURIComponent(relative).replaceAll("\\", "/");
	} catch {
		return false;
	}
	return decoded !== "" && !/[?#]/.test(relative) && !decoded.startsWith("/") && !decoded.split("/").includes("..") && !SCHEME.test(decoded);
}

type GuessWork = { left: number };

function closingBrace(js: string, from: number, work: GuessWork): number {
	let depth = 1;
	for (let i = from; i < Math.min(js.length, from + MAX_EXPRESSION) && work.left > 0; i += 1) {
		work.left -= 1;
		if (js[i] === "{") depth += 1;
		else if (js[i] === "}" && --depth === 0) return i;
	}
	return -1;
}

function pathBefore(js: string, at: number): string {
	let start = at;
	while (start > 0 && at - start <= MAX_PATH_PART && PATH_CHAR.test(js[start - 1])) start -= 1;
	return js.slice(start, at);
}

function pathAfter(js: string, at: number): string {
	let end = at;
	while (end < js.length && end - at <= MAX_PATH_PART && PATH_CHAR.test(js[end])) end += 1;
	return js.slice(at, end);
}

/** Reads from just past the "+" in "icons/" + name + ".png" to the ".png". */
function concatSuffix(js: string, from: number, work: GuessWork): string {
	const end = Math.min(js.length, from + MAX_EXPRESSION);
	let depth = 0;
	let last = "";
	for (let i = from; i < end && work.left > 0; i += 1) {
		work.left -= 1;
		const char = js[i];
		if (" \t\r\n".includes(char)) continue;
		if ("\"'`".includes(char)) {
			if (depth === 0 && last === "+") return pathAfter(js, i + 1);
			if (last === "") return "";
			for (i += 1; i < end && js[i] !== char; i += 1) {
				work.left -= 1;
				if (js[i] === "\\") i += 1;
			}
		} else if ("([{".includes(char)) depth += 1;
		else if (")]}".includes(char)) {
			depth -= 1;
			if (depth < 0) return "";
		} else if (depth === 0 && (",;:=<>&|".includes(char) || (char === "?" && js[i + 1] !== "."))) return "";
		last = char;
	}
	return "";
}

type BuiltPath = { prefix: string; suffix: string; shown: string; at: number; loads: boolean };

function builtPaths(js: string): BuiltPath[] {
	const found = new Map<string, BuiltPath>();
	const work: GuessWork = { left: MAX_SCRIPT_GUESS_WORK };
	const add = (at: number, suffix: string) => {
		const prefix = pathBefore(js, at);
		if (prefix.length > MAX_PATH_PART || suffix.length > MAX_PATH_PART || (!prefix.includes("/") && !GUESSED_TYPES.test(suffix))) return;
		work.left -= BUILT_PATH_WORK;
		if (!guessable(`${prefix}x${suffix}`)) return;
		const shown = `${prefix}…${suffix}`;
		const built = found.get(shown) ?? { prefix, suffix, shown, at, loads: false };
		found.set(shown, built);
		const start = at - prefix.length;
		const ahead = js.slice(Math.max(0, start - MAX_CONTEXT), start);
		// ${CDN}/logo.png is as likely on another site, so it is guessed but never reported.
		built.loads ||= !shown.startsWith("…/") && LOADS_BEFORE.test(ahead) && !COMMENTED_OUT.test(ahead);
	};
	for (let at = js.indexOf("${"); at !== -1 && work.left > 0; at = js.indexOf("${", at + 2)) {
		const close = closingBrace(js, at + 2, work);
		if (close !== -1) add(at, pathAfter(js, close + 1));
	}
	for (const match of js.matchAll(CONCATENATED)) {
		if (work.left <= 0) break;
		add(match.index, concatSuffix(js, match.index + match[0].length, work));
	}
	return [...found.values()];
}

type QuotedName = { text: string; at: number };

/** Picks up to limit distinct names, those closest to at first, and returns them in the script's order. */
function nearest(names: QuotedName[], at: number, limit: number, tries: GuessWork): { picked: QuotedName[]; cut: boolean } {
	let after = 0;
	for (let high = names.length; after < high; ) {
		const middle = (after + high) >> 1;
		if (names[middle].at < at) after = middle + 1;
		else high = middle;
	}
	let before = after - 1;
	const picked = new Map<string, QuotedName>();
	let cut = false;
	while (before >= 0 || after < names.length) {
		const back = after >= names.length || (before >= 0 && at - names[before].at <= names[after].at - at);
		const name = back ? names[before--] : names[after++];
		if (tries.left <= 0) {
			cut = true;
			break;
		}
		tries.left -= 1;
		if (picked.has(name.text)) continue;
		if (picked.size >= limit) {
			cut = true;
			break;
		}
		picked.set(name.text, name);
	}
	return { picked: [...picked.values()].sort((a, b) => a.at - b.at), cut };
}

/** Must match scriptGuesses in backend/pkg/sharepage/scriptguess.go: testdata/script_guesses.json there holds both to it. */
export function scriptBuiltReferences(js: string): PageReference[] {
	const quoted = Array.from(js.matchAll(QUOTED_NAME), (match): QuotedName => ({ text: match[2], at: match.index }));
	const media = quoted.filter(({ text }) => GUESSED_TYPES.test(text) && text.trim() === text && guessable(text));
	const words = quoted.filter(({ text }) => FILL_WORD.test(text));
	const guesses = new Map<string, PageReference & { patterns: string[] }>();
	const loaded: PageReference[] = [];
	const load = (shown: string, cut: boolean) => loaded.push({ url: "", fromDocument: true, guessed: true, patterns: [shown], ...(cut ? { cut: true as const } : {}) });
	const tries: GuessWork = { left: MAX_SCRIPT_GUESS_TRIES };
	// What the page loads is guessed first, and whole names before words, so a library's strings use up neither's tries.
	const order: BuiltPath[][] = [[], [], [], []];
	for (const built of builtPaths(js)) {
		if (built.suffix === "" || GUESSED_TYPES.test(built.suffix)) order[(built.loads ? 0 : 2) + (built.suffix === "" ? 0 : 1)].push(built);
		else if (built.loads) load(built.shown, false);
	}
	for (const group of order) {
		for (const [i, built] of group.entries()) {
			const share = Math.ceil((MAX_SCRIPT_GUESSES - guesses.size) / (group.length - i));
			const { picked, cut } = nearest(built.suffix === "" ? media : words, built.at, share, tries);
			for (const { text } of picked) {
				const url = `${built.prefix}${text}${built.suffix}`;
				const earlier = guesses.get(url);
				if (earlier) earlier.patterns.push(built.shown);
				else if (guessable(url)) guesses.set(url, { url, fromDocument: true, guessed: true, patterns: [built.shown] });
			}
			if (built.loads) load(built.shown, cut);
		}
	}
	const bare = [...new Set(media.map(({ text }) => text))].filter((text) => !guesses.has(text));
	const [untried] = bare.splice(MAX_BARE_GUESSES);
	if (untried !== undefined) load(untried, true);
	return [...guesses.values(), ...bare.map((url): PageReference => ({ url, fromDocument: true, guessed: true })), ...loaded];
}

/**
 * Whether a link opens one of the page's own pages (.html or .htm): a
 * relative path, not another site, a mailto: or javascript: link, or the
 * page itself (a fragment or query alone). A linked page is read for what it
 * uses too. A plain link to any other file, such as notes.md or
 * customers.csv beside the page, is left alone, so sharing a page never
 * publishes a file nobody chose to share.
 */
function linksPage(href: string): boolean {
	const trimmed = href.trim();
	if (SCHEME.test(trimmed) || trimmed.startsWith("//")) return false;
	return /\.html?$/i.test(trimmed.split(/[?#]/)[0]);
}

type ImportMapTable = Record<string, unknown>;

function isTable(value: unknown): value is ImportMapTable {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * An import map's imports and scopes, as a browser takes them: none when it
 * is not JSON, or its imports, its scopes or one of its scopes is not an
 * object (an array, say), as a browser then ignores the whole map.
 */
function parseImportMap(json: string): { imports: ImportMapTable; scopes: Record<string, ImportMapTable> } | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return undefined;
	}
	if (!isTable(parsed)) return undefined;
	const imports = parsed.imports === undefined ? {} : parsed.imports;
	const scopes = parsed.scopes === undefined ? {} : parsed.scopes;
	if (!isTable(imports) || !isTable(scopes)) return undefined;
	return Object.values(scopes).every(isTable) ? { imports, scopes: scopes as Record<string, ImportMapTable> } : undefined;
}

/** A path of the page's own in an import map: "./", "../" or "/", not "//". */
const LOCAL_PATH = /^(\.{1,2}\/|\/(?!\/))/;

/**
 * The files an import map (<script type="importmap">, JSON) names by path:
 * each value in its imports and scopes that is a path ("./", "../" or "/"),
 * resolved from the page like its markup. A bare import goes through the map
 * to that file, so the file goes with the page. A value ending in "/" names
 * a folder for a prefix, not a file; a URL on another site is not the page's.
 * Nothing when a browser ignores the map (parseImportMap).
 */
export function importMapFiles(json: string): string[] {
	const map = parseImportMap(json);
	if (!map) return [];
	const files: string[] = [];
	const seen = new Set<string>();
	for (const table of [map.imports, ...Object.values(map.scopes)]) {
		for (const [key, value] of Object.entries(table)) {
			// A prefix's value names a folder, or blocks it when it names a file.
			if (typeof value !== "string" || key.endsWith("/")) continue;
			const trimmed = value.trim();
			if (!LOCAL_PATH.test(trimmed) || trimmed.endsWith("/") || seen.has(trimmed)) continue;
			seen.add(trimmed);
			files.push(trimmed);
		}
	}
	return files;
}

/**
 * Every URL the page loads a file from by markup: what its scripts load
 * first, then the rest in the order the page names it: images (src, srcset, an <svg> <image> or <use>), a <video>'s
 * poster, <audio>, <track>, icons, stylesheets and preloads, scripts (their
 * src, and what an inline script loads by a fixed path; see
 * scriptReferences), the files an import map names (importMapFiles), frames,
 * the pages its links open, a legacy background attribute, and url() and
 * @import in its style blocks and style attributes, and last what its inline
 * scripts' paths built at run time may be (scriptBuiltReferences). Not what
 * an HTML comment, an attribute's value or a text element such as
 * <textarea> holds (pageElements).
 */
export function pageFileReferences(html: string): PageReference[] {
	const scripts: PageReference[] = [];
	const found: PageReference[] = [];
	const inline: string[] = [];
	const push = (url: string) => {
		found.push({ url });
	};
	for (const { name, attrs, text = "" } of pageElements(html)) {
		if (name === "script") {
			const integrity = attrs.get("integrity");
			// A script with a src runs that file, not what it holds; a browser doesn't fetch it for a type it doesn't run.
			if (attrs.has("src")) {
				const src = attrs.get("src");
				if (src && (runsAsScript(attrs) || FETCHED_SCRIPT_TYPES.has((attrs.get("type") ?? "").trim().toLowerCase()))) scripts.push({ url: src, ...(integrity ? { integrity } : {}) });
			}
			// An import map is JSON: the files it names by path go with the page;
			// what it maps to on other sites is read by pageImportMap.
			else if ((attrs.get("type") ?? "").trim().toLowerCase() === "importmap") for (const file of importMapFiles(text)) scripts.push({ url: file });
			// An inline script's paths are the page's own: it has no URL of its own.
			// A block the browser doesn't run (a template, JSON data, text/plain) names no file it loads.
			else if (runsAsScript(attrs)) {
				for (const reference of scriptReferences(text)) scripts.push(reference);
				inline.push(text);
			} else if (FETCHED_SCRIPT_TYPES.has((attrs.get("type") ?? "").trim().toLowerCase())) inline.push(text);
			continue;
		}
		if (name === "style") for (const url of cssURLs(text)) push(url);
		const add = (attribute: string) => {
			const value = attrs.get(attribute);
			if (value) push(value);
		};
		switch (name) {
			case "img":
			case "source":
				add("src");
				for (const url of srcsetURLs(attrs.get("srcset") ?? "")) push(url);
				break;
			case "video":
				add("src");
				add("poster");
				break;
			case "audio":
			case "track":
			case "input":
				add("src");
				break;
			case "image":
				add("href");
				add("xlink:href");
				break;
			case "use":
				for (const attribute of ["href", "xlink:href"]) {
					const value = attrs.get(attribute);
					if (value) found.push({ url: value, svgUse: true });
				}
				break;
			case "link":
				if (/\b(icon|stylesheet|preload|modulepreload)\b/i.test(attrs.get("rel") ?? "")) {
					const href = attrs.get("href");
					const integrity = attrs.get("integrity");
					if (href) found.push({ url: href, ...(integrity ? { integrity } : {}) });
				}
				break;
			case "iframe":
			case "frame":
				add("src");
				break;
			case "a":
			case "area": {
				const href = attrs.get("href");
				if (href && linksPage(href)) push(href);
				break;
			}
		}
		add("background");
		const style = attrs.get("style");
		if (style) for (const url of cssURLs(style)) push(url);
	}
	for (const reference of found) scripts.push(reference);
	// Read as one: the names one script holds may fill a path another builds.
	for (const reference of scriptBuiltReferences(inline.join("\n"))) scripts.push(reference);
	return scripts;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** The types a browser runs a <script> as JavaScript for (HTML's JavaScript MIME types), and "module". */
const SCRIPT_TYPES = new Set([
	"", "module", "application/ecmascript", "application/javascript", "application/x-ecmascript", "application/x-javascript",
	"text/ecmascript", "text/javascript", "text/javascript1.0", "text/javascript1.1", "text/javascript1.2", "text/javascript1.3",
	"text/javascript1.4", "text/javascript1.5", "text/jscript", "text/livescript", "text/x-ecmascript", "text/x-javascript",
]);

/** Script types a library on the page fetches the src of itself, such as Babel's in-browser compiler. */
const FETCHED_SCRIPT_TYPES = new Set(["text/babel", "text/jsx", "text/typescript"]);

/**
 * Whether a browser runs a <script> with these attributes: no type, a
 * JavaScript type or "module". A type the browser doesn't run, such as
 * text/plain, text/template or application/json, holds data, and what it
 * mentions is not loaded. Without a type, a language attribute names it.
 */
export function runsAsScript(attrs: Map<string, string>): boolean {
	const type = attrs.get("type");
	if (type !== undefined) return SCRIPT_TYPES.has(type.trim().toLowerCase());
	const language = attrs.get("language");
	return !language || SCRIPT_TYPES.has(`text/${language.trim().toLowerCase()}`);
}

/** One entry of a page's import map: a specifier, or a prefix ending in "/", and the URL it maps to, as written. */
export interface PageImportMapEntry {
	key: string;
	value: string;
}

/** What the page's first import map (<script type="importmap">) holds, as written; undefined when it has none. */
function importMapText(html: string): string | undefined {
	for (const element of pageElements(html)) {
		if (element.name === "script" && (element.attrs.get("type") ?? "").trim().toLowerCase() === "importmap") return element.text ?? "";
	}
	return undefined;
}

/** An import map entry as a browser takes it: a null value blocks the specifier or prefix. */
type ImportMapEntry = { key: string; value: string | null };

/** A page's import map: its imports, and each scope's, by the scope's key as written. */
interface ImportMapTables {
	imports: ImportMapEntry[];
	scopes: Array<{ key: string; entries: ImportMapEntry[] }>;
}

/**
 * A table's entries, an empty key dropped; a value a browser cannot take (not
 * a string, not a path or URL, or no folder for a prefix) is null, as it blocks too.
 */
function mapEntries(table: ImportMapTable): ImportMapEntry[] {
	return Object.entries(table)
		.filter(([key]) => key !== "")
		.map(([key, value]) => ({ key, value: typeof value === "string" && validMapValue(key, value) ? value : null }));
}

function validMapValue(key: string, value: string): boolean {
	const trimmed = value.trim();
	if (key.endsWith("/") && !trimmed.endsWith("/")) return false;
	if (/^(\.{1,2})?\//.test(trimmed)) return true;
	try {
		new URL(trimmed);
		return true;
	} catch {
		return false;
	}
}

/**
 * Every entry of the page's import map, as written, on another site or the
 * page's own, in its imports and its scopes: what its bare module imports
 * resolve through. Undefined when it has none, or a browser ignores it
 * (parseImportMap).
 */
function importMapTables(html: string): ImportMapTables | undefined {
	const json = importMapText(html);
	const map = json === undefined ? undefined : parseImportMap(json);
	if (!map) return undefined;
	return { imports: mapEntries(map.imports), scopes: Object.entries(map.scopes).map(([key, table]) => ({ key, entries: mapEntries(table) })) };
}

/** A base for the session's artifacts, to resolve URLs between their files. */
const ARTIFACTS_BASE = "https://page.invalid/";

/** A path in the session's artifacts as a URL's path, each segment encoded. */
function encodedPath(relative: string): string {
	return relative.split("/").map(encodeURIComponent).join("/");
}

/** What a bare import loads through an import map: a scope's entry is marked scoped. */
type ImportMatch = { url: string; value: string; prefix?: true; scoped?: true };

/**
 * A bare import by module through document's map, as a browser resolves it:
 * through the longest scope holding module that has an entry for it, else the
 * map's imports. Null for one an entry blocks, which falls back to no other.
 */
function resolveScopedImport(map: ImportMapTables, document: string, module: string, specifier: string): ImportMatch | null | undefined {
	const page = new URL(encodedPath(document), ARTIFACTS_BASE);
	const at = new URL(encodedPath(module), ARTIFACTS_BASE).href;
	const scopes: Array<{ url: string; entries: ImportMapEntry[] }> = [];
	for (const { key, entries } of map.scopes) {
		const trimmed = key.trim();
		if (SCHEME.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) continue;
		let url: string;
		try {
			url = new URL(trimmed, page).href;
		} catch {
			continue;
		}
		if (at === url || (url.endsWith("/") && at.startsWith(url))) scopes.push({ url, entries });
	}
	for (const scope of scopes.sort((a, b) => b.url.length - a.url.length)) {
		const got = matchImport(scope.entries, specifier);
		if (got) return { ...got, scoped: true };
		if (got === null) return null;
	}
	return matchImport(map.imports, specifier);
}

/** The values the page's import map gives a prefix in its scopes, as written. */
export function scopedPrefixValues(html: string): Set<string> {
	const entries = importMapTables(html)?.scopes.flatMap((scope) => scope.entries) ?? [];
	return new Set(entries.flatMap(({ key, value }) => (key.endsWith("/") && value !== null ? [value] : [])));
}

/** The entries whose values are URLs on another site; undefined for none. */
function externalEntries(entries: ImportMapEntry[] | undefined): PageImportMapEntry[] | undefined {
	const external = entries?.filter((entry): entry is PageImportMapEntry => entry.value !== null && externalURL(entry.value) !== undefined);
	return external && external.length > 0 ? external : undefined;
}

/**
 * The entries of the page's import map (<script type="importmap">) whose
 * values are URLs on another site: what its bare module imports load. Its
 * scopes are not read. Undefined when it has none, or it is not JSON.
 */
export function pageImportMap(html: string): PageImportMapEntry[] | undefined {
	return externalEntries(importMapTables(html)?.imports);
}

/**
 * What a bare import loads through the page's import map, as a browser
 * resolves it: the entry for the whole specifier, else the longest prefix
 * entry it starts with. The map's value is what the page writes (the copy's
 * path replaces it); prefix is set for a prefix entry. Undefined, as a
 * browser refuses it, for a specifier that climbs out of the folder its
 * prefix maps to ("utils/../x.js").
 */
export function resolveImport(map: PageImportMapEntry[], specifier: string): { url: string; value: string; prefix?: true } | undefined {
	return matchImport(map, specifier) ?? undefined;
}

/** resolveImport, with null for a specifier the entry it matches blocks: a null value, a prefix's value no folder, or a climb out of it. */
function matchImport(map: ImportMapEntry[], specifier: string): ImportMatch | null | undefined {
	const exact = map.find((entry) => entry.key === specifier);
	if (exact) return exact.value === null ? null : { url: externalURL(exact.value) ?? exact.value, value: exact.value };
	let best: ImportMapEntry | undefined;
	for (const entry of map) {
		if (entry.key.endsWith("/") && specifier.startsWith(entry.key) && entry.key.length > (best?.key.length ?? 0)) best = entry;
	}
	if (!best) return undefined;
	if (best.value === null || !best.value.endsWith("/")) return null;
	const rest = specifier.slice(best.key.length);
	const folder = new URL("https://import.invalid/folder/");
	let within: URL;
	try {
		within = new URL(rest, folder);
	} catch {
		return null;
	}
	if (!within.href.startsWith(folder.href)) return null;
	return { url: (externalURL(best.value) ?? best.value) + rest, value: best.value, prefix: true };
}

/** A reference to another site's file, as an absolute URL ("//x" as https), or undefined for anything else. */
export function externalURL(reference: string): string | undefined {
	const trimmed = reference.trim();
	if (/^https?:\/\//i.test(trimmed)) return trimmed;
	if (trimmed.startsWith("//")) return `https:${trimmed}`;
	return undefined;
}
/** A base whose first segment marks the session's artifacts, to see what leaves them. */
const PAGE_BASE = "https://page.invalid/p/";
/** Another, deeper base: a reference that climbs out resolves differently under each. */
const PAGE_BASE_DEEP = "https://page.invalid/q/r/";

/**
 * Where the link serves a reference, relative to its root, as the browser asks
 * for it; why it cannot; or null for a reference that loads no file of the
 * page's (a fragment, an external or data URL). from is the served path of
 * the file that names it, which it resolves from; the page's own by default.
 */
export function servedPath(reference: string, from = ""): { path: string } | { skip: PageFileSkipReason } | null {
	const result = referencedPath(reference, from);
	if (result === null || "skip" in result) return result;
	return validServedPath(result.path) ? result : { skip: "unservable" };
}

/**
 * Where a reference leads, relative to the same root as from, the path of the
 * file that names it: servedPath without the share host's own rules for a
 * path, which apply once the link's root is known. A reference that climbs
 * above that root is outside, as one by absolute path is.
 */
function referencedPath(reference: string, from: string): { path: string } | { skip: PageFileSkipReason } | null {
	const trimmed = reference.trim();
	if (trimmed === "" || trimmed.startsWith("#") || SCHEME.test(trimmed) || trimmed.startsWith("//")) return null;
	if (trimmed.startsWith("/") || trimmed.startsWith("\\")) return { skip: "outside" };
	const fromPath = encodedPath(from);
	let resolved: URL;
	let deep: URL;
	try {
		resolved = new URL(trimmed, new URL(fromPath, PAGE_BASE));
		deep = new URL(trimmed, new URL(fromPath, PAGE_BASE_DEEP));
	} catch {
		return { skip: "unservable" };
	}
	// A browser stops climbing at a link's root: "../../p/x" from p/a.html
	// lands on /p/x here only because it left the root first.
	if (resolved.origin !== new URL(PAGE_BASE).origin || !resolved.pathname.startsWith("/p/") ||
		!deep.pathname.startsWith("/q/r/") || resolved.pathname.slice("/p/".length) !== deep.pathname.slice("/q/r/".length)) {
		return { skip: "outside" };
	}
	let segments: string[];
	try {
		segments = resolved.pathname.slice("/p/".length).split("/").map((segment) => decodeURIComponent(segment));
	} catch {
		return { skip: "unservable" };
	}
	if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.includes("/"))) return { skip: "unservable" };
	return { path: segments.join("/") };
}

/** Where path is from folder ("." for the root): below it as is, beside it by "..". */
function fromFolder(folder: string, target: string): string {
	if (folder === ".") return target;
	if (target.startsWith(`${folder}/`)) return target.slice(folder.length + 1);
	const base = folder.split("/");
	const parts = target.split("/");
	let shared = 0;
	while (shared < base.length && shared < parts.length - 1 && base[shared] === parts[shared]) shared += 1;
	return [...base.slice(shared).map(() => ".."), ...parts.slice(shared)].join("/");
}

/** The deepest folder holding both a and b, folders of the session's artifacts ("." for its root). */
function sharedFolder(a: string, b: string): string {
	if (a === "." || b === ".") return ".";
	const left = a.split("/");
	const right = b.split("/");
	let shared = 0;
	while (shared < left.length && shared < right.length && left[shared] === right[shared]) shared += 1;
	return shared === 0 ? "." : left.slice(0, shared).join("/");
}

/** path, in the session's artifacts, from root ("." for theirs), which holds it. */
function underRoot(root: string, target: string): string {
	return root === "." ? target : target.slice(root.length + 1);
}

/**
 * The highest folder a relative reference's path passes through, resolved
 * from the file at from: "../site/a.png" from site/index.html climbs to the
 * artifacts' root (".") before coming back down to site/a.png. The link's
 * root must hold it, or the browser stops climbing at the root and asks for
 * another path than the one the file is served at. A "\" is a "/", and
 * "%2e%2e" is "..", as the browser reads them.
 */
function climbedFolder(reference: string, from: string): string {
	const folders = path.posix.dirname(from) === "." ? [] : path.posix.dirname(from).split("/");
	let depth = folders.length;
	let lowest = depth;
	const segments = reference.trim().split(/[?#]/)[0].replace(/\\/g, "/").split("/");
	for (const segment of segments.slice(0, -1)) {
		const name = segment.replace(/%2e/gi, ".");
		if (name === "..") lowest = Math.min(lowest, (depth = Math.max(0, depth - 1)));
		else if (name !== "." && name !== "") depth += 1;
	}
	return lowest === 0 ? "." : folders.slice(0, lowest).join("/");
}

/** The control plane's rule for an included file's path (ValidArtifactShareFilePath). */
function validServedPath(served: string): boolean {
	if (served === "" || served === "raw" || Buffer.byteLength(served) > 1024) return false;
	if ([...served].some((char) => char < " " || char === "\x7f" || char === "\\")) return false;
	const segments = served.split("/");
	if (segments[0] === "_ao" || segments[0].startsWith("~")) return false;
	return segments.every((segment) => segment !== "" && segment !== "." && segment !== ".." && Buffer.byteLength(segment) <= 255);
}

/**
 * The files the page at pageRelativePath (slash-separated, in the session's
 * artifacts, as resolveShareFile names it once symlinks are followed) uses,
 * each resolved strictly inside the page's folder, symlinks followed too, and
 * what it uses that cannot be included: those its stylesheets, scripts and
 * framed or linked pages use too.
 * Each served path is listed once, in the order it is first found.
 */
export async function collectPageFiles(
	dataDir: string,
	sessionId: string,
	pageRelativePath: string,
	html: string,
	options: PageFilesOptions = {},
): Promise<PageFilesFound> {
	return findPageFiles(
		pageRelativePath,
		html,
		(relative) => resolveShareFile(dataDir, sessionId, relative),
		readLocalPageFile,
		options,
	);
}

/**
 * A local page file's text and version, to find what it uses. One gone,
 * swapped or unreadable since it was looked up is file_missing: it is still
 * listed, without what it uses, rather than failing the publish.
 */
export async function readLocalPageFile(
	file: ResolvedShareFile,
	limit = MAX_SCANNED_PAGE,
): Promise<PageFileText | null> {
	try {
		return await readShareFileScan(file, limit);
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : undefined;
		if (error instanceof CloudShareError || typeof code !== "string" || !GONE_FILE_CODES.has(code)) throw error;
		throw new CloudShareError("file_missing", "The file is no longer available.");
	}
}

/** Errors for a file deleted, swapped for a link, or made unreadable since it was looked up. */
const GONE_FILE_CODES = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"]);

/** How many of a page's files are looked up at once: a remote host's are each a round trip. */
const RESOLVE_CONCURRENCY = 8;

/**
 * The most bytes of a page's stylesheets, scripts and other pages read to
 * find what they use. Past it, a file is still included, but what it uses
 * is not looked for.
 */
export const MAX_SCANNED_PAGE_FILES_BYTES = 64 << 20;

/**
 * Why a page's file cannot be looked up, when that is about the file: it is
 * left out. Any other failure, such as a remote host that stopped answering,
 * fails the whole publish.
 */
const FILE_ERRORS: Record<string, PageFileSkipReason> = { file_missing: "missing", invalid_file: "outside", host_unsupported: "host_outdated" };

/** What a file that is read to find what it uses is: by its served path's extension. */
function scannedKind(served: string): "html" | "css" | "js" | null {
	const ext = path.posix.extname(served).toLowerCase();
	if (ext === ".html" || ext === ".htm") return "html";
	if (ext === ".css") return "css";
	if (ext === ".js" || ext === ".mjs") return "js";
	return null;
}

/** How findPageFiles lays out what it finds. */
export interface PageFilesOptions {
	/**
	 * Include files from beside the page's folder too, serving the page at
	 * its own path (entryPath): the control plane serves pages there. Without
	 * it only the page's folder is included, and what is beside it is
	 * cloud_outdated. A function is asked once, only when the page uses a
	 * file beside its folder, so a page that uses none asks nothing.
	 */
	outside?: boolean | (() => Promise<boolean>);
	/**
	 * How many files to include and look up; LISTED_PAGE_FILE_LIMITS when
	 * unset. A function is asked once, only when the page could pass
	 * LISTED_PAGE_FILE_LIMITS, so a page that uses fewer files asks nothing.
	 */
	limits?: PageFileLimits | (() => Promise<PageFileLimits>);
	/**
	 * Stops looking files up and reading them once aborted: what was found by
	 * then is returned, and the caller, which cancelled, discards it.
	 */
	signal?: AbortSignal;
}

/** What a page uses: the files it includes, what it leaves out, and where its link serves it. */
export interface PageFilesFound<T = ResolvedShareFile> {
	files: PageFile<T>[];
	skipped: PageFileSkip[];
	/**
	 * Where the link serves the page under its root, when some file it
	 * includes is beside its folder; undefined serves it at the root.
	 */
	entryPath?: string;
	/**
	 * The files included from beside the page's folder, or a symlink in it
	 * leading out, each by where it is in the session's artifacts, so the
	 * person sees what went beyond the folder.
	 */
	outside: Array<{ referencedPath: string; relativePath: string }>;
	/** What the page and the files it includes load from other sites, in the order found. */
	external: PageExternalReference[];
	/** Each page's import map, the page's own and any framed page's read, by its path in the session's artifacts. */
	importMaps: Map<string, PageImportMapEntry[]>;
}

/** A file the page, or a file it includes, loads from another site. */
export interface PageExternalReference {
	/**
	 * The URL as the file writes it, which a copy's path replaces; for a bare
	 * import, the import map's value it resolves through.
	 */
	written: string;
	/** The absolute URL it loads ("//x" as https://x). */
	url: string;
	/** The file that writes it, by its path in the session's artifacts: the page's own for the page and its import map. */
	in: string;
	/** As the page names it, for the person: "x" or "folder → x" for another file's. */
	reference: string;
	/** The integrity attribute of the tag that loads it. */
	integrity?: string;
	/** Loaded through a prefix entry of the import map, whose value (written) names a folder. */
	importPrefix?: true;
	/** The page or framed page it is loaded in, whose import map a library's bare imports go through. */
	document?: string;
	/** The file whose text names it, by served path: for a bare import, the module, not the page whose map it goes through. */
	namedBy?: string;
	/** Written where it resolves from the document (a script's fetch()), not from the file: a relative copy path starts at document. */
	fromDocument?: true;
}

/**
 * A file read to find what it uses: served is its path in the session's
 * artifacts (the page's own for the page), and documentServed the page a
 * script runs in, whose URL its fetch() paths resolve from.
 */
interface ScannedFile {
	served: string;
	documentServed: string;
	kind: "html" | "css" | "js";
	/** What it names, as it is written: read once, and taken again for each other page a script runs in. */
	references: PageReference[];
}

/** What a stylesheet's, script's or page's text names. */
function referencesOf(kind: "html" | "css" | "js", text: string): PageReference[] {
	switch (kind) {
		case "html":
			return pageFileReferences(text);
		case "css":
			return stylesheetReferences(text);
		case "js":
			return [...scriptReferences(text), ...scriptBuiltReferences(text)];
	}
}

/** The references a scanned file names, each with the served path it resolves from. */
function referencesIn(scanned: ScannedFile): Array<PageReference & { from: string }> {
	return scanned.references.map((reference) => ({ ...reference, from: reference.fromDocument ? scanned.documentServed : scanned.served }));
}

/** A page file's text as it was read, and its version then, compared with the copy published. */
export interface PageFileText {
	text: string;
	fingerprint?: string;
	sha256?: string;
}

/**
 * collectPageFiles for files found by resolve, which names each by its path
 * in the session's artifacts as relativePath (a local file once its symlinks
 * are followed, a remote host's as asked for) and throws a CloudShareError
 * file_missing or invalid_file for one it cannot include, and its size when
 * known. read gives an included stylesheet's, script's or page's text, up to
 * limit bytes, and its version, or null for one larger than limit, so what
 * it uses is found too; without it only the page is read. It throws one of the same CloudShareErrors for a file it can
 * no longer read, which is still listed without what it uses; any other
 * failure, such as a host that stopped answering, fails the whole publish.
 * A file that was read carries the version read as scannedFingerprint, and
 * the SHA-256 of its bytes as scannedSha256 when read gives one: a copy
 * published at another version may use files that were not looked for.
 * A file named only by files left out is left out too, unreported: the
 * shared page never asks for it. So is one only a script names that no page
 * included runs, though a page fetches the script as text.
 */
export async function findPageFiles<T extends { relativePath: string; size?: number }>(
	pageRelativePath: string,
	html: string,
	resolve: (relative: string) => Promise<T>,
	read?: (file: T, limit: number) => Promise<PageFileText | null>,
	options: PageFilesOptions = {},
): Promise<PageFilesFound<T>> {
	const folder = path.posix.dirname(pageRelativePath);
	/** The file served at parent names it; a script's, only where a page the shared page loads runs it (runIn). */
	type Namer = { parent: string; runIn?: string };
	/** One way a file is named: by its namer, as reference, climbing to climbed (climbedFolder); runsIn: the page it runs the file in, a script, if it does. */
	type Writing = Namer & { reference: string; climbed: string; runsIn?: string; guessed?: true };
	/** documentServed: the page the file was found from, which a script it is would run in; runs: some reference runs it, not only fetches it. */
	type Lookup = { reference: string; served: string; relative: string; documentServed: string; writings: Writing[]; runs: boolean; guessed: boolean; patterns: Set<string> };
	/** What is skipped as written, and the files that name it. */
	type Skipped = { skip: PageFileSkip; namers: Map<string, Namer>; patterns: Set<string> };
	// A script running in a page, by both: served paths hold no "\0".
	const runKey = (script: string, document: string) => `${script}\0${document}`;
	const namerKey = (namer: Namer) => (namer.runIn === undefined ? namer.parent : runKey(namer.parent, namer.runIn));
	// In the order found: what is skipped as written, and what is looked up; each once, by what it is.
	const found: Array<Skipped | Lookup> = [];
	const byKey = new Map<string, Skipped | Lookup>();
	const resolved = new Map<string, T | PageFileSkipReason>();
	const inFolder = (relative: string) => folder === "." || relative.startsWith(`${folder}/`);
	// Whether a file can go: anything in the session's artifacts, which resolve
	// keeps to, or only the page's folder, where it is and where it resolves.
	let outsideAllowed = typeof options.outside === "function" ? undefined : options.outside === true;
	let asking: Promise<boolean> | undefined;
	const allowed = (relative: string, file: T) => outsideAllowed === true || (inFolder(relative) && inFolder(file.relativePath));
	const keepsGuess = (relative: string, file: T) => inFolder(relative) && inFolder(file.relativePath) && GUESSED_TYPES.test(file.relativePath);
	const keeps = (lookup: Lookup, file: T) => (lookup.guessed ? keepsGuess(lookup.relative, file) : allowed(lookup.relative, file));
	// Whether the link could serve a file under any root it may have: the page's folder or one above it holding the file.
	const servableSomewhere = (relative: string) => {
		for (let root = folder; ; root = path.posix.dirname(root)) {
			if ((root === "." || relative.startsWith(`${root}/`)) && validServedPath(underRoot(root, relative))) return true;
			if (root === ".") return false;
		}
	};
	let limits = typeof options.limits === "object" ? options.limits : LISTED_PAGE_FILE_LIMITS;
	let askLimits = typeof options.limits === "function" ? options.limits : undefined;
	let lookedUp = 0;
	// Lookups stop once a link's worth of files resolved: each may be a request to a remote host.
	let includable = 0;
	let scannedBytes = 0;
	// The version each file was read at, by its path in the session's artifacts.
	const scannedFingerprints = new Map<string, string>();
	const scannedHashes = new Map<string, string>();
	// Each script by served path, once read: what it names and the pages it was taken for.
	const scripts = new Map<string, { references: PageReference[]; documents: Set<string> }>();
	// Every page a script is loaded from: one read for another page runs in this one too.
	const scriptUses: Array<{ served: string; documentServed: string }> = [];
	// What is loaded from other sites, each once per file that writes it and page it runs in.
	const external: PageExternalReference[] = [];
	const externalSeen = new Set<string>();
	// What names each: one only files left out name is not copied.
	const externalNamedBy: Namer[] = [];
	// Each page's import map entries on other sites (PageFilesFound.importMaps).
	const importMaps = new Map<string, PageImportMapEntry[]>();
	// Each page's whole import map: a module resolves its bare imports through every entry of the page it runs in.
	const importEntries = new Map<string, ImportMapTables>();
	const pageEntries = importMapTables(html);
	if (pageEntries) importEntries.set(pageRelativePath, pageEntries);
	const pageMap = externalEntries(pageEntries?.imports);
	if (pageMap) importMaps.set(pageRelativePath, pageMap);
	// Lookups found before that a reference running them names now: read now.
	const promoted: Lookup[] = [];
	// Links back to the page that climb above its folder: the link's root must hold each.
	const selfWritings: Writing[] = [];
	const loadedPaths = new Map<string, { reference: string; namers: Namer[]; cut: boolean; served?: string }>();
	// Why files a built path may mean can't go, for one nothing else fills.
	const leftBuilt = new Map<string, PageFileSkipReason>();
	// A built path resolves from the page its script runs in, so each page has its own.
	const builtKey = (documentServed: string, pattern: string) => `${documentServed}\0${pattern}`;
	const guessesLookedUp = { built: 0, bare: 0 };
	const leaveBuilt = (patterns: Iterable<string>, reason: PageFileSkipReason) => {
		for (const pattern of patterns) if (!leftBuilt.has(pattern)) leftBuilt.set(pattern, reason);
	};

	// What the files scanned name, each lookup in order; those it adds to found.
	const take = (scanned: ScannedFile): Lookup[] => {
		const lookups: Lookup[] = [];
		const parent = scanned.served;
		// What a script names loads only where a page runs it, a fetch() and the page's import map included.
		const namer: Namer = scanned.kind === "js" ? { parent, runIn: scanned.documentServed } : { parent };
		const skip = (key: string, reference: string, reason: PageFileSkipReason) => {
			const earlier = byKey.get(key);
			if (earlier && "skip" in earlier) earlier.namers.set(namerKey(namer), namer);
			if (earlier) return;
			const entry: Skipped = { skip: { reference, reason }, namers: new Map([[namerKey(namer), namer]]), patterns: new Set() };
			byKey.set(key, entry);
			found.push(entry);
		};
		for (const { url, svgUse, from, integrity, bare, fromDocument, data, guessed, patterns, cut } of referencesIn(scanned)) {
			if (guessed && !url) {
				for (const pattern of patterns ?? []) {
					const key = builtKey(scanned.documentServed, pattern);
					// A whole name left untried may be one the page names another way.
					const whole = pattern.includes("…") ? null : referencedPath(pattern, from);
					const built = loadedPaths.get(key) ?? { ...(whole && "path" in whole ? { served: whole.path } : {}), reference: from === pageRelativePath ? pattern : `${fromFolder(folder, from)} → ${pattern}`, namers: [], cut: false };
					built.namers.push(namer);
					built.cut ||= cut === true;
					loadedPaths.set(key, built);
				}
				continue;
			}
			const named = from === pageRelativePath ? url : `${fromFolder(folder, from)} → ${url}`;
			// A bare import loads a file only through the import map of the page it runs in: the entry
			// it resolves to, on another site or the page's own, wherever the map's other entries lead.
			const map = bare ? importEntries.get(scanned.documentServed) : undefined;
			const mapped = map ? resolveScopedImport(map, scanned.documentServed, parent, url) : undefined;
			if (bare && !mapped) continue;
			// Another site's file: copied into the link, if it can be.
			const target = externalURL(mapped ? mapped.url : url);
			if (guessed && target) continue;
			// Not copied: a copy its folder misses gets an entry in the map's imports, which the scope's prefix outranks.
			if (target && mapped?.scoped && mapped.prefix) {
				skip(`scope:${named}`, named, "library_host");
				continue;
			}
			// Where the file is, and the file its path resolves from.
			let path = url;
			let base = from;
			if (mapped && !target) {
				// The map's value resolves from the page whose map it is.
				if (!LOCAL_PATH.test(mapped.value.trim())) continue;
				path = mapped.url;
				base = scanned.documentServed;
			}
			if (target) {
				const written = mapped ? mapped.value : url;
				// Each integrity a tag asks for is its own use, checked against the copy; a fetch() and an import of one URL are two.
				const key = `${scanned.served}\0${scanned.documentServed}\0${written}\0${target}\0${integrity ?? ""}\0${!mapped && from !== scanned.served ? "d" : ""}`;
				if (!externalSeen.has(key)) {
					externalSeen.add(key);
					external.push({
						written,
						url: target,
						// An import map's value is written in the page whose map it is.
						in: mapped ? scanned.documentServed : scanned.served,
						reference: named,
						...(integrity ? { integrity } : {}),
						...(mapped?.prefix ? { importPrefix: true as const } : {}),
						document: scanned.documentServed,
						namedBy: scanned.served,
						...(!mapped && from !== scanned.served ? { fromDocument: true as const } : {}),
					});
					externalNamedBy.push(namer);
				}
				continue;
			}
			const result = referencedPath(path, base);
			// A fragment alone names a symbol in the page itself, which works.
			if (result === null) continue;
			// A fetch() reads a file as data: what it names is not loaded, unless a reference also runs it.
			const runs = !svgUse && !fromDocument && !data;
			const runsScript = "path" in result && runs && scannedKind(result.path) === "js";
			if (runsScript) scriptUses.push({ served: result.path, documentServed: scanned.documentServed });
			// A file the page names by another file's path says which file, so the person can find it.
			const reference = named;
			const writing: Writing = { ...namer, reference, climbed: climbedFolder(path, base), ...(runsScript && scanned.kind !== "css" ? { runsIn: scanned.documentServed } : {}), ...(guessed ? { guessed: true as const } : {}) };
			const key = "path" in result ? `${svgUse ? "use" : "path"}:${result.path}` : `ref:${reference}`;
			const earlier = byKey.get(key);
			// Every way a file is written counts: the link's root must hold the highest folder each climbs to.
			if (earlier) {
				if ("skip" in earlier) {
					if (!guessed) earlier.namers.set(namerKey(namer), namer);
					for (const pattern of patterns ?? []) earlier.patterns.add(builtKey(scanned.documentServed, pattern));
				} else {
					// Looked up again as named: its earlier lookup as a guess skipped the named limits and the outside-files question.
					if (!guessed && earlier.guessed) {
						earlier.guessed = false;
						lookups.push(earlier);
					}
					for (const pattern of patterns ?? []) earlier.patterns.add(builtKey(scanned.documentServed, pattern));
					earlier.writings.push(writing);
					if (runs && !earlier.runs) {
						earlier.runs = true;
						earlier.documentServed = scanned.documentServed;
						promoted.push(earlier);
					}
				}
				continue;
			}
			if ("skip" in result) {
				if (!guessed) skip(key, reference, result.skip);
				continue;
			}
			if (svgUse) {
				skip(key, reference, "svg_use");
				continue;
			}
			const served = result.path;
			// A playable video goes to the control plane, which may still refuse it.
			if (isUnplayableShareVideo(served) && !guessed) {
				skip(key, reference, "video_format");
				continue;
			}
			if (isStreamingPlaylist(served)) {
				if (!guessed) skip(key, reference, "video_stream");
				continue;
			}
			// The page itself is not uploaded again; a link back to it that climbs above its folder still sets the link's root.
			if (served === pageRelativePath) {
				if (sharedFolder(folder, writing.climbed) !== folder) selfWritings.push(writing);
				continue;
			}
			if (guessed && !inFolder(served)) {
				leaveBuilt((patterns ?? []).map((pattern) => builtKey(scanned.documentServed, pattern)), "unservable");
				continue;
			}
			const lookup: Lookup = { reference, served, relative: served, documentServed: scanned.documentServed, writings: [writing], runs, guessed: guessed === true, patterns: new Set((patterns ?? []).map((pattern) => builtKey(scanned.documentServed, pattern))) };
			byKey.set(key, lookup);
			found.push(lookup);
			lookups.push(lookup);
		}
		return lookups;
	};

	// Runs work on each item, a few at once, stopping every worker at the first failure, which is thrown once all have settled.
	const stopped = () => options.signal?.aborted === true;
	let failed = false;
	const halted = () => failed || stopped();
	const eachAtOnce = async <I>(items: I[], work: (item: I) => Promise<void>, keepGoing: () => boolean = () => true) => {
		let next = 0;
		const worker = async () => {
			while (!halted() && keepGoing() && next < items.length) {
				const item = items[next++];
				try {
					await work(item);
				} catch (error) {
					failed = true;
					throw error;
				}
			}
		};
		const settled = await Promise.allSettled(Array.from({ length: Math.min(RESOLVE_CONCURRENCY, items.length) }, worker));
		const rejected = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
		if (rejected) throw rejected.reason;
	};

	let scanning: ScannedFile[] = [{ served: pageRelativePath, documentServed: pageRelativePath, kind: "html", references: pageFileReferences(html) }];
	// Each served path is scanned once: one file served at two paths (two
	// symlinks to it) names files from each, as the browser resolves them.
	const scannedServed = new Set<string>([pageRelativePath]);
	// What each file names, by its path in the session's artifacts and how it
	// is read, so it is read once however many paths serve it.
	const readFiles = new Map<string, { references: PageReference[]; fingerprint?: string; sha256?: string; importMap?: PageImportMapEntry[]; entries?: ImportMapTables } | null>();
	// Reads running, and a wake-up for those waiting on the room they hold.
	let reading = 0;
	let wake: () => void = () => undefined;
	let released = new Promise<void>((resolve) => { wake = resolve; });
	const release = () => {
		const waiting = wake;
		released = new Promise<void>((resolve) => { wake = resolve; });
		waiting();
	};
	while (scanning.length > 0 && !stopped()) {
		const lookups = [...new Set(scanning.flatMap(take))];
		const guesses = lookups.filter((lookup) => lookup.guessed);
		// Past what a page has without asking: whether it may have more is asked once.
		const named = lookups.length - guesses.length;
		const fills = includable + named + (guesses.length > 0 ? 1 : 0);
		if (askLimits && (lookedUp + named > limits.lookups || fills > limits.files)) {
			limits = await askLimits();
			askLimits = undefined;
		}
		const lookUp = async (lookup: Lookup) => {
			const { relative } = lookup;
			if (lookup.guessed) {
				const kind = lookup.patterns.size > 0 ? "built" : "bare";
				if (guessesLookedUp[kind] >= MAX_PAGE_LOOKUPS) return;
				guessesLookedUp[kind] += 1;
			} else lookedUp += 1;
			try {
				const file = await resolve(relative);
				// Beside the page's folder: whether it can go is asked once, when first needed.
				if (!lookup.guessed && outsideAllowed === undefined && !(inFolder(relative) && inFolder(file.relativePath)) && typeof options.outside === "function") {
					asking ??= options.outside();
					outsideAllowed = await asking;
				}
				resolved.set(relative, file);
				// A path the link cannot serve (_ao/, ~) from the page's folder, or from any root for one beside it, is dropped later: it takes no place.
				// Nor does a guess: what the page names, found in any later round, goes before it.
				if (!lookup.guessed && !isUnplayableShareVideo(relative) && allowed(relative, file) && (inFolder(relative) ? validServedPath(underRoot(folder, relative)) : servableSomewhere(relative))) includable += 1;
			} catch (error) {
				const reason = error instanceof CloudShareError ? FILE_ERRORS[error.code] : undefined;
				if (!reason && lookup.guessed && !stopped()) {
					resolved.set(relative, "unchecked");
					return;
				}
				if (!reason) throw error;
				resolved.set(relative, reason);
			}
		};
		await eachAtOnce(lookups.filter((lookup) => !lookup.guessed), lookUp, () => includable < limits.files && lookedUp < limits.lookups);
		// Looked up even when no more files can go, to say which were left out.
		await eachAtOnce(guesses, lookUp);
		if (!read) break;
		// What the stylesheets, scripts and pages just found use is looked for next; one the link can never serve is not read.
		const toRead: Array<{ lookup: Lookup; file: T; kind: "html" | "css" | "js"; key: string }> = [];
		for (const lookup of [...lookups, ...promoted.splice(0)]) {
			const kind = lookup.runs ? scannedKind(lookup.served) : null;
			const file = resolved.get(lookup.relative);
			if (!kind || file === undefined || typeof file === "string" || !allowed(lookup.relative, file) || scannedServed.has(lookup.served)) continue;
			if (!servableSomewhere(lookup.relative)) continue;
			scannedServed.add(lookup.served);
			toRead.push({ lookup, file, kind, key: `${kind}:${file.relativePath}` });
		}
		// Each file read once, for every path that serves it.
		const reads = [...new Map(toRead.filter((entry) => !readFiles.has(entry.key)).map((entry) => [entry.key, entry])).values()];
		await eachAtOnce(reads, async (entry) => {
			readFiles.set(entry.key, null);
			// Too large to read: read would refuse it, so it holds no room meanwhile.
			if ((entry.file.size ?? 0) > MAX_SCANNED_PAGE) return;
			// Room is set aside before reading, so reads at once never pass the budget
			// together; room held by reads still running may come back, so they are waited for.
			const want = Math.min(entry.file.size ?? MAX_SCANNED_PAGE, MAX_SCANNED_PAGE);
			while (scannedBytes + want > MAX_SCANNED_PAGE_FILES_BYTES && reading > 0 && !halted()) await released;
			// Stopped, or another read failed, while it waited: nothing more is read.
			if (halted() || scannedBytes + want > MAX_SCANNED_PAGE_FILES_BYTES) return;
			scannedBytes += want;
			reading += 1;
			let used = 0;
			try {
				const got = await read(entry.file, want);
				if (got === null) {
					// Larger than it was looked up at: it changed meanwhile, so the copy published is
					// compared with no version and the page is offered again, to read what it uses now.
					if (entry.file.size !== undefined) readFiles.set(entry.key, { references: [], fingerprint: "" });
					return;
				}
				used = Math.min(Buffer.byteLength(got.text), want);
				const entries = entry.kind === "html" ? importMapTables(got.text) : undefined;
				const importMap = externalEntries(entries?.imports);
				readFiles.set(entry.key, { references: referencesOf(entry.kind, got.text), ...(got.fingerprint === undefined ? {} : { fingerprint: got.fingerprint }), ...(got.sha256 === undefined ? {} : { sha256: got.sha256 }), ...(importMap ? { importMap } : {}), ...(entries ? { entries } : {}) });
			} catch (error) {
				// One gone or refused since it was looked up is still listed as it resolved; only what it uses is
				// not found, so, as for one that grew, the copy published is compared with no version.
				if (!(error instanceof CloudShareError && error.code in FILE_ERRORS)) {
					// Before release() wakes the reads waiting for room, so none starts.
					failed = true;
					throw error;
				}
				readFiles.set(entry.key, { references: [], fingerprint: "" });
			} finally {
				scannedBytes -= want - used;
				reading -= 1;
				release();
			}
		});
		scanning = toRead.flatMap((entry) => {
			const got = readFiles.get(entry.key);
			if (!got) return [];
			if (got.fingerprint !== undefined) scannedFingerprints.set(entry.lookup.relative, got.fingerprint);
			if (got.sha256 !== undefined) scannedHashes.set(entry.lookup.relative, got.sha256);
			const served = entry.lookup.served;
			const references = got.references;
			// A script's fetch() paths resolve from the page that loads it; a page's from itself.
			const documentServed = entry.kind === "html" ? served : entry.lookup.documentServed;
			if (entry.kind === "js") scripts.set(served, { references, documents: new Set([documentServed]) });
			if (got.importMap) importMaps.set(served, got.importMap);
			if (got.entries) importEntries.set(served, got.entries);
			return [{ served, documentServed, kind: entry.kind, references }];
		});
		// A script read for one page runs in every page that loads it, so its
		// fetch() paths are taken again from each, and its imports, whose own
		// fetch() paths resolve from that page too. Each script is taken once
		// per page, so an import cycle ends.
		for (const use of scriptUses) {
			const script = scripts.get(use.served);
			if (!script || script.documents.has(use.documentServed)) continue;
			script.documents.add(use.documentServed);
			scanning.push({ served: use.served, documentServed: use.documentServed, kind: "js", references: script.references });
		}
		scriptUses.length = 0;
	}

	// The link's root: the deepest folder holding the page and every file it
	// includes, so as few folder names as can be show in its URLs.
	let root = folder;
	const climbsAbove = (lookup: Lookup) => lookup.writings.some((writing) => sharedFolder(folder, writing.climbed) !== folder);
	// A file written by a path that climbs above the page's folder needs the page served at its own path too.
	if (outsideAllowed === undefined && typeof options.outside === "function" && (selfWritings.length > 0 || found.some((entry) => !("skip" in entry) && climbsAbove(entry)))) {
		outsideAllowed = await (asking ??= options.outside());
	}
	for (const entry of found) {
		if ("skip" in entry) continue;
		const file = resolved.get(entry.relative);
		// One no root can serve (_ao/, ~) does not widen it.
		if (file === undefined || typeof file === "string" || !keeps(entry, file) || isUnplayableShareVideo(entry.served) || !servableSomewhere(entry.relative)) continue;
		root = sharedFolder(root, path.posix.dirname(entry.relative));
		if (outsideAllowed === true) for (const writing of entry.writings) root = sharedFolder(root, writing.climbed);
	}
	if (outsideAllowed === true) for (const writing of selfWritings) root = sharedFolder(root, writing.climbed);
	let entryPath = root === folder ? undefined : underRoot(root, pageRelativePath);
	// A page the link could not serve at its own path stays at the root, with its own folder's files.
	const beside = entryPath === undefined || validServedPath(entryPath);
	if (!beside) {
		root = folder;
		entryPath = undefined;
	}

	// A reference written by climbing above the link's root asks for another path than its file's:
	// the file goes for the references that work, and each that doesn't is reported.
	const broken = (writing: Writing) => sharedFolder(root, writing.climbed) !== root;
	const brokenReason: PageFileSkipReason = outsideAllowed === true ? "unservable" : "cloud_outdated";
	// Why a file cannot go however it is named, or where the link serves it.
	const verdict = (entry: Lookup, reference: string): { skip: PageFileSkip } | { at: string; file: T } => {
		const { served, relative } = entry;
		const file = resolved.get(relative);
		// Not looked up: a link's worth of files had already resolved, or the lookups ran out.
		if (file === undefined) return { skip: { reference, reason: "limit" } };
		if (typeof file === "string") return { skip: file === "missing" || file === "host_outdated" ? { reference, reason: file, relativePath: relative } : { reference, reason: file } };
		// Beside the page's folder, or a symlink in it that leads out: only a
		// control plane that serves the page at its own path takes it.
		if (!keeps(entry, file)) return { skip: { reference, reason: "cloud_outdated" } };
		if (!beside && !(inFolder(relative) && inFolder(file.relativePath))) return { skip: { reference, reason: "unservable" } };
		if (root !== "." && !served.startsWith(`${root}/`)) return { skip: { reference, reason: "unservable" } };
		const at = underRoot(root, served);
		if (!validServedPath(at)) return { skip: { reference, reason: "unservable" } };
		return { at, file };
	};
	const verdicts = new Map<Lookup, ReturnType<typeof verdict>>();
	// Each writing of a file that can go, by its namer (namerKey): each is looked at once, when its namer goes live.
	const namedBy = new Map<string, Array<{ entry: Lookup; writing: Writing }>>();
	for (const entry of found) {
		if ("skip" in entry) continue;
		const result = verdict(entry, entry.reference);
		verdicts.set(entry, result);
		if ("skip" in result) continue;
		for (const writing of entry.writings) {
			const by = namerKey(writing);
			const named = namedBy.get(by);
			if (named) named.push({ entry, writing });
			else namedBy.set(by, [{ entry, writing }]);
		}
	}
	// What the shared page asks for: the page, and what each file it gets names by a path that works.
	const loaded = new Set<string>([pageRelativePath]);
	// Each script that runs in a page the shared page asks for, by runKey.
	const running = new Set<string>();
	// A namer whose file the shared page asks for, and, for a script's, runs in its page.
	const live = (namer: Namer) => (namer.runIn === undefined ? loaded.has(namer.parent) : running.has(runKey(namer.parent, namer.runIn)));
	const queue = [pageRelativePath];
	for (let by = queue.pop(); by !== undefined; by = queue.pop()) {
		for (const { entry, writing } of namedBy.get(by) ?? []) {
			if (broken(writing)) continue;
			if (!loaded.has(entry.served)) {
				loaded.add(entry.served);
				queue.push(entry.served);
			}
			const run = writing.runsIn === undefined ? undefined : runKey(entry.served, writing.runsIn);
			if (run !== undefined && !running.has(run)) {
				running.add(run);
				queue.push(run);
			}
		}
	}

	const files: PageFile<T>[] = [];
	const skipped: PageFileSkip[] = [];
	const outside: PageFilesFound<T>["outside"] = [];
	const filled = new Set<string>();
	const guessOnly = (entry: Lookup) => entry.writings.filter(live).every((writing) => writing.guessed);
	// What the page names takes the files a link serves first, then guesses for paths it builds, then bare names.
	const rank = (entry: Skipped | Lookup) => ("skip" in entry || !guessOnly(entry) ? 0 : entry.patterns.size > 0 ? 1 : 2);
	const ranked: Array<Array<Skipped | Lookup>> = [[], [], []];
	for (const entry of found) ranked[rank(entry)].push(entry);
	const existing = found.filter((entry) => !("skip" in entry) && typeof resolved.get(entry.relative) === "object").length;
	if (askLimits && existing > limits.files && !stopped()) limits = await askLimits();
	for (const entry of ranked.flat()) {
		if ("skip" in entry) {
			if (![...entry.namers.values()].some(live)) continue;
			skipped.push(entry.skip);
			for (const pattern of entry.patterns) filled.add(pattern);
			continue;
		}
		// Named only by files left out: the shared page never asks for it.
		const writings = entry.writings.filter(live);
		if (writings.length === 0) continue;
		const reference = writings[0].reference;
		if (guessOnly(entry)) {
			const file = resolved.get(entry.relative);
			if (file === undefined) {
				leaveBuilt(entry.patterns, "limit");
				if (entry.patterns.size === 0) skipped.push({ reference, reason: "limit" });
				continue;
			}
			if (typeof file === "string" || !keepsGuess(entry.relative, file)) {
				if (file !== "missing") leaveBuilt(entry.patterns, typeof file === "string" ? file : "unservable");
				continue;
			}
		}
		for (const pattern of entry.patterns) filled.add(pattern);
		if (isUnplayableShareVideo(entry.served)) {
			skipped.push({ reference, reason: "video_format" });
			continue;
		}
		const result = reference === entry.reference ? verdicts.get(entry) : verdict(entry, reference);
		if (!result) continue;
		if ("skip" in result) {
			skipped.push(result.skip);
			continue;
		}
		if (writings.every(broken)) {
			skipped.push({ reference, reason: brokenReason });
			continue;
		}
		if (files.length >= limits.files) {
			skipped.push({ reference, reason: "limit" });
			continue;
		}
		const { relative } = entry;
		const scannedFingerprint = scannedFingerprints.get(relative);
		const scannedSha256 = scannedHashes.get(relative);
		files.push({
			path: result.at,
			referencedPath: relative,
			file: result.file,
			...(scannedFingerprint === undefined ? {} : { scannedFingerprint }),
			...(scannedSha256 === undefined ? {} : { scannedSha256 }),
		});
		if (!inFolder(relative) || !inFolder(result.file.relativePath)) outside.push({ referencedPath: relative, relativePath: result.file.relativePath });
		for (const failed of new Set(writings.filter(broken).map((writing) => writing.reference))) skipped.push({ reference: failed, reason: brokenReason });
	}
	for (const [key, { reference, namers, cut, served }] of loadedPaths) {
		if (!namers.some(live) || (served !== undefined && byKey.has(`path:${served}`))) continue;
		// Words completing an ending are mostly not names, so untried ones matter only when nothing was found.
		if (cut && (reference.endsWith("…") || !filled.has(key))) skipped.push({ reference, reason: "limit" });
		else if (!filled.has(key)) skipped.push({ reference, reason: leftBuilt.get(key) ?? "script_path" });
	}
	const backLinks = new Set(selfWritings.filter((writing) => live(writing) && broken(writing)).map((writing) => writing.reference));
	for (const reference of backLinks) skipped.push({ reference, reason: brokenReason });
	const used = external.filter((_, index) => live(externalNamedBy[index]));
	return { files, skipped, outside, external: used, importMaps, ...(entryPath === undefined ? {} : { entryPath }) };
}
