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
 * script runs in). URLs a script builds at run time are not found.
 *
 * Only files inside the page's own folder can be included: one a page
 * reaches with "..", or by an absolute path, would be asked for at another
 * path than the one it has here. A video goes to the control plane, which
 * serves it from its video CDN, and refuses it while that CDN is off.
 * Anything not included is reported, so the person knows the shared page
 * will miss it.
 * External URLs (http:, data: and the like) are left alone: the shared page
 * never loads them.
 */

import path from "node:path";
import { type CloudSharePageFileSkipReason, isUnplayableShareVideo } from "../shared/cloud-share";
import { CloudShareError, MAX_SCANNED_PAGE, readShareFileScan, resolveShareFile, type ResolvedShareFile } from "./cloud-share";

/** The most files a link serves beside its own (the control plane's limit). */
export const MAX_PAGE_FILES = 200;

/**
 * The most files a page's lookups ask about, found or not: each may be a
 * request to a remote host, so a page naming thousands of missing images
 * stops here rather than asking about every one.
 */
export const MAX_PAGE_LOOKUPS = 1000;

/** Why a file the page uses is not included; "limit" is past MAX_PAGE_FILES or MAX_PAGE_LOOKUPS. */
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

const ATTRIBUTE = /([^\s"'<>/=]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function attributes(tag: string): Map<string, string> {
	const found = new Map<string, string>();
	for (const match of tag.matchAll(ATTRIBUTE)) {
		const name = match[1].toLowerCase();
		if (!found.has(name)) found.set(name, decodeEntities(match[3] ?? match[4] ?? match[5] ?? ""));
	}
	return found;
}

/** The URLs a srcset lists, without their width or density descriptors. */
function srcsetURLs(value: string): string[] {
	return value.split(",").map((candidate) => candidate.trim().split(/\s+/)[0]).filter(Boolean);
}

const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi;
const CSS_IMPORT = /@import\s+(?:"([^"]*)"|'([^']*)')/gi;

/** A "/" after one of these starts a regular expression, not a division. */
const REGEX_AFTER = new Set("(,=:[!&|?{};+-*%<>~^".split(""));
/** Nor after one of these words. */
const REGEX_AFTER_WORD = /(?:^|[^\w$.])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/;

/**
 * text as long as it is, with what is not code blanked to spaces (line breaks
 * kept), so a pattern matched in it finds only code, and what it captured
 * reads from text at the same place. Comments are blanked. In a script, so is
 * what each string, template literal and regular expression holds, its quotes
 * kept: a call written inside a string ('fetch("x")') is not code, and a
 * comment opener inside one (an Accept header of "*\/*", a pattern such as
 * /\/*$/, a URL built as `${base}//x`) is not taken for a comment. A template
 * literal that holds a ${} is filled with "$" instead, so it never reads as a
 * fixed path. In a stylesheet, strings and an unquoted url() are kept whole.
 */
export function maskedSource(text: string, kind: "js" | "css"): string {
	const out: string[] = [];
	const n = text.length;
	const blank = (from: number, to: number, fill = " ") => text.slice(from, to).replace(/[^\n]/g, fill);
	let i = 0;
	// The code's last character that is not a space, to tell a regular expression from a division.
	let last = "";
	// From a quote at start, the index just past its string; a template's "${" holds code, nested templates included.
	const endOfQuoted = (start: number): number => {
		const quote = text[start];
		let j = start + 1;
		while (j < n) {
			const char = text[j];
			if (char === "\\") {
				j += 2;
				continue;
			}
			if (char === quote) return j + 1;
			// A string that a line ends unclosed ends there, so one stray quote cannot swallow the file.
			if (quote !== "`" && char === "\n") return j;
			if (quote === "`" && char === "$" && text[j + 1] === "{") {
				j = endOfCode(j + 2);
				continue;
			}
			j += 1;
		}
		return n;
	};
	// From inside a template's "${", the index just past its closing "}".
	const endOfCode = (start: number): number => {
		let depth = 1;
		let j = start;
		while (j < n && depth > 0) {
			const char = text[j];
			if (char === '"' || char === "'" || char === "`") {
				j = endOfQuoted(j);
				continue;
			}
			if (char === "{") depth += 1;
			else if (char === "}") depth -= 1;
			j += 1;
		}
		return j;
	};
	// Code is copied as it is, a run at a time from kept; the rest is blanked.
	let kept = 0;
	const replace = (from: number, to: number, replacement: string) => {
		out.push(text.slice(kept, from), replacement);
		kept = to;
		i = to;
	};
	// A literal from start to end: its delimiters kept, what it holds blanked.
	const maskLiteral = (start: number, end: number, closing: boolean) => {
		const inner = end - (closing ? 1 : 0);
		const fill = text[start] === "`" && text.slice(start, end).includes("${") ? "$" : " ";
		replace(start, end, text[start] + blank(start + 1, inner, fill) + text.slice(inner, end));
	};
	while (i < n) {
		const char = text[i];
		const next = text[i + 1];
		if (char === "/" && next === "*") {
			const end = text.indexOf("*/", i + 2);
			replace(i, end === -1 ? n : end + 2, blank(i, end === -1 ? n : end + 2));
			continue;
		}
		if (kind === "js" && char === "/" && next === "/") {
			const end = text.indexOf("\n", i + 2);
			replace(i, end === -1 ? n : end, blank(i, end === -1 ? n : end));
			continue;
		}
		if (char === '"' || char === "'" || (kind === "js" && char === "`")) {
			const end = endOfQuoted(i);
			if (kind === "js") maskLiteral(i, end, end > i + 1 && text[end - 1] === char);
			else i = end;
			last = char;
			continue;
		}
		if (
			kind === "js" &&
			char === "/" &&
			(last === "" || REGEX_AFTER.has(last) || REGEX_AFTER_WORD.test(text.slice(Math.max(0, i - 12), i).trimEnd()))
		) {
			let j = i + 1;
			let inClass = false;
			while (j < n && text[j] !== "\n") {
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
			const end = Math.min(j + 1, n);
			maskLiteral(i, end, text[end - 1] === "/" && end > i + 1);
			// A "/" right after a regular expression divides.
			last = ")";
			continue;
		}
		if (kind === "css" && (char === "u" || char === "U") && /^url\(\s*[^"'\s)]/i.test(text.slice(i, i + 6))) {
			const end = text.indexOf(")", i);
			i = end === -1 ? n : end + 1;
			last = ")";
			continue;
		}
		if (char !== " " && char !== "\n" && char !== "\t" && char !== "\r") last = char;
		i += 1;
	}
	out.push(text.slice(kept));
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
/** import ... from "x", export ... from "x", and import "x". */
// "d": each capture's place, to read the path from the script itself (see maskedSource).
const STATIC_IMPORT = new RegExp(String.raw`(?:^|[;\s})])(?:import|export)\b(?:[\w$*{}\s,]*?\bfrom)?\s*` + QUOTED, "dg");
const DYNAMIC_IMPORT = new RegExp(String.raw`\bimport\(\s*` + QUOTED + String.raw`\s*[,)]`, "dg");
const META_URL = new RegExp(String.raw`\bnew\s+URL\(\s*` + QUOTED + String.raw`\s*,\s*import\.meta\.url\s*\)`, "dg");
const FETCH = new RegExp(String.raw`\bfetch\(\s*` + QUOTED + String.raw`\s*[,)]`, "dg");

/**
 * The files a script loads by a fixed path: module imports and
 * new URL(..., import.meta.url), resolved from the script, and fetch(),
 * resolved from the page it runs in. A bare import ("lodash") names a
 * package, not a file, and is left alone. Only code is matched (see
 * maskedSource): a commented-out import, or a call written inside a string,
 * is not looked for.
 */
export function scriptReferences(js: string): PageReference[] {
	const code = maskedSource(js, "js");
	const found: Array<{ index: number; reference: PageReference }> = [];
	const take = (pattern: RegExp, make: (url: string) => PageReference | null) => {
		for (const match of code.matchAll(pattern)) {
			const place = match.indices?.[1] ?? match.indices?.[2] ?? match.indices?.[3];
			const url = place ? js.slice(place[0], place[1]) : "";
			const reference = url ? make(url) : null;
			if (reference) found.push({ index: match.index ?? 0, reference });
		}
	};
	const moduleFile = (url: string) => (/^(\.{1,2}\/|\/)/.test(url) ? { url } : null);
	take(STATIC_IMPORT, moduleFile);
	take(DYNAMIC_IMPORT, moduleFile);
	take(META_URL, (url) => ({ url }));
	take(FETCH, (url) => ({ url, fromDocument: true }));
	return found.sort((a, b) => a.index - b.index).map((entry) => entry.reference);
}

/**
 * The files an import map (<script type="importmap">, JSON) names by path:
 * each value in its imports and scopes that is a path ("./", "../" or "/"),
 * resolved from the page like its markup. A bare import goes through the map
 * to that file, so the file goes with the page. A value ending in "/" names
 * a folder for a prefix, not a file; a URL on another site is not the page's.
 * Nothing when it is not JSON, as a browser then ignores it.
 */
export function importMapFiles(json: string): string[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== "object") return [];
	const { imports, scopes } = parsed as { imports?: unknown; scopes?: unknown };
	const tables = [imports, ...(scopes && typeof scopes === "object" ? Object.values(scopes as Record<string, unknown>) : [])];
	const files: string[] = [];
	for (const table of tables) {
		if (!table || typeof table !== "object") continue;
		for (const value of Object.values(table as Record<string, unknown>)) {
			if (typeof value !== "string") continue;
			const trimmed = value.trim();
			if (/^(\.{1,2}\/|\/(?!\/))/.test(trimmed) && !trimmed.endsWith("/") && !files.includes(trimmed)) files.push(trimmed);
		}
	}
	return files;
}

/** Whether a link's target path is a page: only pages a link opens are followed, not downloads. */
function linksPage(href: string): boolean {
	return /\.html?$/i.test(href.split(/[?#]/)[0]);
}

/**
 * Every URL the page loads a file from by markup: images (src, srcset, an
 * <svg> <image> or <use>), a <video>'s poster, <audio>, <track>, icons,
 * stylesheets and preloads, scripts (their src, and what an inline script
 * loads by a fixed path; see scriptReferences), the files an import map
 * names (importMapFiles), frames, pages its links open,
 * a legacy background attribute, and url() and @import in its style blocks
 * and style attributes. URLs a script builds are not found, nor what an HTML
 * comment holds.
 */
export function pageFileReferences(html: string): PageReference[] {
	const uncommented = html.replace(/<!--[\s\S]*?-->/g, "");
	const found: PageReference[] = [];
	const push = (...urls: string[]) => found.push(...urls.map((url) => ({ url })));
	// An inline script's paths are the page's own: it has no URL of its own.
	for (const script of uncommented.matchAll(/<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi)) {
		const attrs = attributes(script[1]);
		const src = attrs.get("src");
		if (src) push(src);
		else if ((attrs.get("type") ?? "").trim().toLowerCase() === "importmap") push(...importMapFiles(script[2]));
		else found.push(...scriptReferences(script[2]).map(({ url }) => ({ url })));
	}
	const markup = uncommented.replace(/<script\b[\s\S]*?<\/script\s*>/gi, "");
	for (const style of markup.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) push(...cssURLs(style[1]));
	for (const match of markup.matchAll(/<([a-z][a-z0-9-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
		const tag = match[1].toLowerCase();
		const attrs = attributes(match[2]);
		const add = (name: string) => {
			const value = attrs.get(name);
			if (value) push(value);
		};
		switch (tag) {
			case "img":
			case "source":
				add("src");
				push(...srcsetURLs(attrs.get("srcset") ?? ""));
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
				for (const name of ["href", "xlink:href"]) {
					const value = attrs.get(name);
					if (value) found.push({ url: value, svgUse: true });
				}
				break;
			case "link":
				if (/\b(icon|stylesheet|preload|modulepreload)\b/i.test(attrs.get("rel") ?? "")) add("href");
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
		if (style) push(...cssURLs(style));
	}
	return found;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/** A base whose first segment marks the page's folder, to see what leaves it. */
const PAGE_BASE = "https://page.invalid/p/";

/**
 * Where the link serves a reference, relative to its root, as the browser asks
 * for it; why it cannot; or null for a reference that loads no file of the
 * page's (a fragment, an external or data URL). from is the served path of
 * the file that names it, which it resolves from; the page's own by default.
 */
export function servedPath(reference: string, from = ""): { path: string } | { skip: PageFileSkipReason } | null {
	const trimmed = reference.trim();
	if (trimmed === "" || trimmed.startsWith("#") || SCHEME.test(trimmed) || trimmed.startsWith("//")) return null;
	if (trimmed.startsWith("/") || trimmed.startsWith("\\")) return { skip: "outside" };
	let resolved: URL;
	try {
		resolved = new URL(trimmed, new URL(from.split("/").map(encodeURIComponent).join("/"), PAGE_BASE));
	} catch {
		return { skip: "unservable" };
	}
	if (resolved.origin !== new URL(PAGE_BASE).origin || !resolved.pathname.startsWith("/p/")) return { skip: "outside" };
	let segments: string[];
	try {
		segments = resolved.pathname.slice("/p/".length).split("/").map((segment) => decodeURIComponent(segment));
	} catch {
		return { skip: "unservable" };
	}
	const served = segments.join("/");
	return validServedPath(served) ? { path: served } : { skip: "unservable" };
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
): Promise<{ files: PageFile[]; skipped: PageFileSkip[] }> {
	return findPageFiles(
		pageRelativePath,
		html,
		(relative) => resolveShareFile(dataDir, sessionId, relative),
		readLocalPageFile,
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

/**
 * A file read to find what it uses: served is its path under the link's root
 * ("" for the page itself, served at the root), and documentServed the page
 * a script runs in, whose URL its fetch() paths resolve from.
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
			return scriptReferences(text);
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
 * A file that was read carries the version read as scannedFingerprint: a
 * copy published at another version may use files that were not looked for.
 */
export async function findPageFiles<T extends { relativePath: string; size?: number }>(
	pageRelativePath: string,
	html: string,
	resolve: (relative: string) => Promise<T>,
	read?: (file: T, limit: number) => Promise<PageFileText | null>,
): Promise<{ files: PageFile<T>[]; skipped: PageFileSkip[] }> {
	const folder = path.posix.dirname(pageRelativePath);
	/** documentServed: the page the file was found from, which a script it is would run in. */
	type Lookup = { reference: string; served: string; relative: string; documentServed: string };
	// In the order found: what is skipped as written, and what is looked up.
	const found: Array<{ skip: PageFileSkip } | Lookup> = [];
	const seen = new Set<string>();
	const resolved = new Map<string, T | PageFileSkipReason>();
	const inFolder = (file: T) => folder === "." || file.relativePath.startsWith(`${folder}/`);
	let lookedUp = 0;
	// Lookups stop once a link's worth of files resolved: each may be a request to a remote host.
	let includable = 0;
	let scannedBytes = 0;
	// The version each file was read at, by its path in the session's artifacts.
	const scannedFingerprints = new Map<string, string>();
	// Each script by served path, once read: what it names and the pages it was taken for.
	const scripts = new Map<string, { references: PageReference[]; documents: Set<string> }>();
	// Every page a script is loaded from: one read for another page runs in this one too.
	const scriptUses: Array<{ served: string; documentServed: string }> = [];

	// What the files scanned name, each lookup in order; those it adds to found.
	const take = (scanned: ScannedFile): Lookup[] => {
		const lookups: Lookup[] = [];
		for (const { url, svgUse, from } of referencesIn(scanned)) {
			const result = servedPath(url, from);
			// A fragment alone names a symbol in the page itself, which works.
			if (result === null) continue;
			if ("path" in result && !svgUse && scannedKind(result.path) === "js") scriptUses.push({ served: result.path, documentServed: scanned.documentServed });
			// A file the page names by another file's path says which file, so the person can find it.
			const reference = from === "" ? url : `${from} → ${url}`;
			const key = "path" in result ? `${svgUse ? "use" : "path"}:${result.path}` : `ref:${reference}`;
			if (seen.has(key)) continue;
			seen.add(key);
			if ("skip" in result) {
				found.push({ skip: { reference, reason: result.skip } });
				continue;
			}
			if (svgUse) {
				found.push({ skip: { reference, reason: "svg_use" } });
				continue;
			}
			const served = result.path;
			// A playable video goes to the control plane, which may still refuse it.
			if (isUnplayableShareVideo(served)) {
				found.push({ skip: { reference, reason: "video_format" } });
				continue;
			}
			const relative = folder === "." ? served : `${folder}/${served}`;
			if (relative === pageRelativePath) continue;
			const lookup = { reference, served, relative, documentServed: scanned.documentServed };
			found.push(lookup);
			lookups.push(lookup);
		}
		return lookups;
	};

	// Runs work on each item, a few at once, stopping every worker at the first failure.
	const eachAtOnce = async <I>(items: I[], work: (item: I) => Promise<void>, keepGoing: () => boolean = () => true) => {
		let next = 0;
		let failed = false;
		const worker = async () => {
			while (!failed && keepGoing() && next < items.length) {
				const item = items[next++];
				try {
					await work(item);
				} catch (error) {
					failed = true;
					throw error;
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(RESOLVE_CONCURRENCY, items.length) }, worker));
	};

	let scanning: ScannedFile[] = [{ served: "", documentServed: "", kind: "html", references: pageFileReferences(html) }];
	const scannedPaths = new Set<string>([pageRelativePath]);
	while (scanning.length > 0) {
		const lookups = scanning.flatMap(take);
		await eachAtOnce(
			lookups,
			async ({ relative }) => {
				lookedUp += 1;
				try {
					const file = await resolve(relative);
					resolved.set(relative, file);
					if (inFolder(file)) includable += 1;
				} catch (error) {
					const reason = error instanceof CloudShareError ? FILE_ERRORS[error.code] : undefined;
					if (!reason) throw error;
					resolved.set(relative, reason);
				}
			},
			() => includable < MAX_PAGE_FILES && lookedUp < MAX_PAGE_LOOKUPS,
		);
		if (!read) break;
		// What the stylesheets, scripts and pages just found use is looked for next, each read once.
		const toRead: Array<{ lookup: Lookup; file: T; kind: "html" | "css" | "js" }> = [];
		for (const lookup of lookups) {
			const kind = scannedKind(lookup.served);
			const file = resolved.get(lookup.relative);
			if (!kind || file === undefined || typeof file === "string" || !inFolder(file) || scannedPaths.has(file.relativePath)) continue;
			scannedPaths.add(file.relativePath);
			toRead.push({ lookup, file, kind });
		}
		const texts = new Array<string | null>(toRead.length).fill(null);
		await eachAtOnce(toRead.map((entry, index) => ({ entry, index })), async ({ entry, index }) => {
			// Room is set aside before reading, so reads at once never pass the budget together.
			const want = Math.min(entry.file.size ?? MAX_SCANNED_PAGE, MAX_SCANNED_PAGE);
			if (scannedBytes + want > MAX_SCANNED_PAGE_FILES_BYTES) return;
			scannedBytes += want;
			let used = 0;
			try {
				const got = await read(entry.file, want);
				if (got === null) return;
				used = Math.min(Buffer.byteLength(got.text), want);
				texts[index] = got.text;
				if (got.fingerprint !== undefined) scannedFingerprints.set(entry.lookup.relative, got.fingerprint);
			} catch (error) {
				// One gone or refused since it was looked up is still listed as it resolved; only what it uses is not found.
				if (!(error instanceof CloudShareError && error.code in FILE_ERRORS)) throw error;
			} finally {
				scannedBytes -= want - used;
			}
		});
		scanning = toRead.flatMap((entry, index) => {
			const text = texts[index];
			if (text === null) return [];
			const served = entry.lookup.served;
			const references = referencesOf(entry.kind, text);
			// A script's fetch() paths resolve from the page that loads it; a page's from itself.
			const documentServed = entry.kind === "html" ? served : entry.lookup.documentServed;
			if (entry.kind === "js") scripts.set(served, { references, documents: new Set([documentServed]) });
			return [{ served, documentServed, kind: entry.kind, references }];
		});
		// A script read for one page runs in every page that loads it, so its fetch() paths are taken again from each.
		for (const use of scriptUses) {
			const script = scripts.get(use.served);
			if (!script || script.documents.has(use.documentServed) || !script.references.some((reference) => reference.fromDocument)) continue;
			script.documents.add(use.documentServed);
			scanning.push({ served: use.served, documentServed: use.documentServed, kind: "js", references: script.references });
		}
		scriptUses.length = 0;
	}

	const files: PageFile<T>[] = [];
	const skipped: PageFileSkip[] = [];
	for (const entry of found) {
		if ("skip" in entry) {
			skipped.push(entry.skip);
			continue;
		}
		const { reference, served, relative } = entry;
		const file = resolved.get(relative);
		// Not looked up: a link's worth of files had already resolved, or the lookups ran out.
		if (file === undefined) {
			skipped.push({ reference, reason: "limit" });
			continue;
		}
		if (typeof file === "string") {
			skipped.push(file === "missing" || file === "host_outdated" ? { reference, reason: file, relativePath: relative } : { reference, reason: file });
			continue;
		}
		// A symlink in the page's folder may lead out of it: only what is in it goes.
		if (!inFolder(file)) {
			skipped.push({ reference, reason: "outside" });
			continue;
		}
		if (files.length >= MAX_PAGE_FILES) {
			skipped.push({ reference, reason: "limit" });
			continue;
		}
		const scannedFingerprint = scannedFingerprints.get(relative);
		files.push({ path: served, referencedPath: relative, file, ...(scannedFingerprint === undefined ? {} : { scannedFingerprint }) });
	}
	return { files, skipped };
}
