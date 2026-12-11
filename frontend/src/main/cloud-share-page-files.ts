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
	/**
	 * The name the page's <a download> saves it under: the link serves it as
	 * an attachment by this name. Without one it opens, as any file does.
	 */
	downloadName?: string;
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
	/**
	 * The download attribute of the <a> or <area> that links to it, "" when
	 * it has no value: the file is saved, by this name or its own.
	 */
	download?: string;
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

/** Whether a tag's attributes name one without a value (<a download>), which attributes() does not record. */
function hasBareAttribute(tag: string, name: string): boolean {
	const unquoted = tag.replace(/"[^"]*"|'[^']*'/g, '""');
	return unquoted.split(/\s+/).some((part) => part.replace(/\/$/, "").toLowerCase() === name);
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
 * fixed path, and the code in each ${} is masked as code, so what it calls is
 * found. In a stylesheet, an unquoted url() is kept whole, and a string only
 * as url("x")'s or @import "x"'s argument: any other (content: "url(x)") is text.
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
		if (text[start] === "`" && text.slice(start, end).includes("${")) {
			replace(start, end, maskedTemplate(start + 1, inner) + text.slice(inner, end));
			return;
		}
		replace(start, end, text[start] + blank(start + 1, inner) + text.slice(inner, end));
	};
	// A template literal that holds a ${}: its text filled with "$", so it never
	// reads as a fixed path, and each ${}'s code masked as code is, so a call in
	// one (`${fetch("x")}`) is found.
	const maskedTemplate = (from: number, to: number): string => {
		let result = "`";
		let j = from;
		while (j < to) {
			if (text[j] === "\\") {
				result += blank(j, Math.min(j + 2, to), "$");
				j += 2;
				continue;
			}
			if (text[j] === "$" && text[j + 1] === "{") {
				const end = Math.min(endOfCode(j + 2), to);
				const closed = text[end - 1] === "}";
				result += "${" + maskedSource(text.slice(j + 2, closed ? end - 1 : end), "js") + (closed ? "}" : "");
				j = end;
				continue;
			}
			result += text[j] === "\n" ? "\n" : "$";
			j += 1;
		}
		return result;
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
			const closing = end > i + 1 && text[end - 1] === char;
			// A stylesheet's string loads a file only as url("x")'s or @import "x"'s; any other (content: "url(x)") is text.
			if (kind === "js" || !/(?:url\(\s*|@import\s*)$/i.test(text.slice(Math.max(0, i - 40), i))) maskLiteral(i, end, closing);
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
 * package, not a file: it is marked bare, and loads a file only through the
 * page's import map (pageImportMap). Only code is matched (see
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
	// A path, or a URL on another site; a bare specifier loads only through the page's import map.
	const moduleFile = (url: string): PageReference | null => {
		if (/^(\.{1,2}\/|\/|https?:\/\/)/i.test(url)) return { url };
		return SCHEME.test(url) ? null : { url, bare: true };
	};
	take(STATIC_IMPORT, moduleFile);
	take(DYNAMIC_IMPORT, moduleFile);
	take(META_URL, (url) => ({ url }));
	take(FETCH, (url) => ({ url, fromDocument: true }));
	return found.sort((a, b) => a.index - b.index).map((entry) => entry.reference);
}

/** Whether a link's target path is a page (.html or .htm). */
function linksPage(href: string): boolean {
	return /\.html?$/i.test(href.trim().split(/[?#]/)[0]);
}

/**
 * Whether a link opens or saves one of the page's files: a relative path,
 * not another site, a mailto: or javascript: link, or the page itself (a
 * fragment or query alone). A linked page is read for what it uses too.
 */
function linksFile(href: string): boolean {
	const trimmed = href.trim();
	if (SCHEME.test(trimmed) || trimmed.startsWith("//")) return false;
	return trimmed.split(/[?#]/)[0] !== "";
}

/** The most bytes a name a file is saved under has: the control plane's limit, and most file systems'. */
export const MAX_DOWNLOAD_NAME_BYTES = 255;

/**
 * The name a file linked with <a download="name"> is saved under, made one
 * file name as a browser makes it: a path separator becomes "_", control
 * characters go, surrounding spaces and dots are trimmed, and it is cut to
 * MAX_DOWNLOAD_NAME_BYTES, keeping its extension. Nothing left, or no name
 * given, is the file's own name, the last segment of servedPath.
 */
export function downloadName(name: string, servedPath: string): string {
	const cleaned = name.replace(/[\\/]/g, "_").replace(/[\u0000-\u001f\u007f]/g, "").trim().replace(/^[.\s]+|[.\s]+$/g, "");
	const own = servedPath.slice(servedPath.lastIndexOf("/") + 1);
	const chosen = cleaned === "" ? own : cleaned;
	return fitBytes(chosen, MAX_DOWNLOAD_NAME_BYTES);
}

/** name cut to at most limit UTF-8 bytes, whole characters only, keeping a short extension. */
function fitBytes(name: string, limit: number): string {
	const bytes = (text: string) => Buffer.byteLength(text, "utf8");
	if (bytes(name) <= limit) return name;
	const dot = name.lastIndexOf(".");
	const extension = dot > 0 && bytes(name.slice(dot)) <= 32 ? name.slice(dot) : "";
	let stem = "";
	for (const character of name.slice(0, name.length - extension.length)) {
		if (bytes(stem + character + extension) > limit) break;
		stem += character;
	}
	return stem + extension;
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

/**
 * Every URL the page loads a file from by markup: images (src, srcset, an
 * <svg> <image> or <use>), a <video>'s poster, <audio>, <track>, icons,
 * stylesheets and preloads, scripts (their src, and what an inline script
 * loads by a fixed path; see scriptReferences), the files an import map
 * names (importMapFiles), frames, the pages its links open and the files
 * they save (with their download attribute),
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
		const integrity = attrs.get("integrity");
		if (src) found.push({ url: src, ...(integrity ? { integrity } : {}) });
		// An import map is JSON: the files it names by path go with the page;
		// what it maps to on other sites is read by pageImportMap.
		else if ((attrs.get("type") ?? "").trim().toLowerCase() === "importmap") push(...importMapFiles(script[2]));
		else found.push(...scriptReferences(script[2]).map(({ url, bare }) => ({ url, ...(bare ? { bare } : {}) })));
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
				const download = attrs.get("download") ?? (hasBareAttribute(match[2], "download") ? "" : undefined);
				// A link brings along a page, or a file it saves (download): its author
				// meant that file to be handed out. A plain link to any other file, such
				// as notes.md beside the page, is left alone, so sharing a page never
				// publishes a file nobody chose to share.
				if (href && linksFile(href) && (download !== undefined || linksPage(href))) found.push({ url: href, ...(download === undefined ? {} : { download }) });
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

/** One entry of a page's import map: a specifier, or a prefix ending in "/", and the URL it maps to, as written. */
export interface PageImportMapEntry {
	key: string;
	value: string;
}

/**
 * The entries of the page's import map (<script type="importmap">) whose
 * values are URLs on another site: what its bare module imports load. Its
 * scopes are not read. Undefined when it has none, or it is not JSON.
 */
export function pageImportMap(html: string): PageImportMapEntry[] | undefined {
	const uncommented = html.replace(/<!--[\s\S]*?-->/g, "");
	for (const script of uncommented.matchAll(/<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi)) {
		if ((attributes(script[1]).get("type") ?? "").trim().toLowerCase() !== "importmap") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(script[2]);
		} catch {
			return undefined;
		}
		const imports = (parsed as { imports?: unknown } | null)?.imports;
		if (!imports || typeof imports !== "object") return undefined;
		const entries = Object.entries(imports as Record<string, unknown>)
			.filter((entry): entry is [string, string] => typeof entry[1] === "string" && externalURL(entry[1]) !== undefined)
			.map(([key, value]) => ({ key, value }));
		return entries.length > 0 ? entries : undefined;
	}
	return undefined;
}

/**
 * The prefix entries of the page's import map ("utils/": "./lib/utils/")
 * whose values are folders of the page's own, by path: a bare import under
 * one loads a file there, which goes with the page. Entries for whole
 * specifiers are found as the page's files (importMapFiles); its scopes are
 * not read, as pageImportMap reads none.
 */
export function localImportPrefixes(html: string): PageImportMapEntry[] | undefined {
	const uncommented = html.replace(/<!--[\s\S]*?-->/g, "");
	for (const script of uncommented.matchAll(/<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi)) {
		if ((attributes(script[1]).get("type") ?? "").trim().toLowerCase() !== "importmap") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(script[2]);
		} catch {
			return undefined;
		}
		const imports = (parsed as { imports?: unknown } | null)?.imports;
		if (!imports || typeof imports !== "object") return undefined;
		const entries = Object.entries(imports as Record<string, unknown>)
			.filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[0].endsWith("/") && entry[1].endsWith("/") && /^(\.{1,2}\/|\/(?!\/))/.test(entry[1].trim()))
			.map(([key, value]) => ({ key, value: value.trim() }));
		return entries.length > 0 ? entries : undefined;
	}
	return undefined;
}

/**
 * What a bare import loads through the page's import map, as a browser
 * resolves it: the entry for the whole specifier, else the longest prefix
 * entry it starts with. The map's value is what the page writes (the copy's
 * path replaces it); prefix is set for a prefix entry.
 */
export function resolveImport(map: PageImportMapEntry[], specifier: string): { url: string; value: string; prefix?: true } | undefined {
	const exact = map.find((entry) => entry.key === specifier && !entry.key.endsWith("/"));
	if (exact) return { url: externalURL(exact.value) ?? exact.value, value: exact.value };
	let best: PageImportMapEntry | undefined;
	for (const entry of map) {
		if (entry.key.endsWith("/") && entry.value.endsWith("/") && specifier.startsWith(entry.key) && entry.key.length > (best?.key.length ?? 0)) best = entry;
	}
	if (!best) return undefined;
	return { url: (externalURL(best.value) ?? best.value) + specifier.slice(best.key.length), value: best.value, prefix: true };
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
	const fromPath = from.split("/").map(encodeURIComponent).join("/");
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
 * another path than the one the file is served at.
 */
function climbedFolder(reference: string, from: string): string {
	const folders = path.posix.dirname(from) === "." ? [] : path.posix.dirname(from).split("/");
	let depth = folders.length;
	let lowest = depth;
	const segments = reference.trim().split(/[?#]/)[0].split("/");
	for (const segment of segments.slice(0, -1)) {
		if (segment === "..") lowest = Math.min(lowest, (depth = Math.max(0, depth - 1)));
		else if (segment !== "." && segment !== "") depth += 1;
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
	options: PageFilesOptions = {},
): Promise<PageFilesFound<T>> {
	const folder = path.posix.dirname(pageRelativePath);
	/** documentServed: the page the file was found from, which a script it is would run in. */
	type Lookup = { reference: string; served: string; relative: string; documentServed: string };
	// In the order found: what is skipped as written, and what is looked up.
	const found: Array<{ skip: PageFileSkip } | Lookup> = [];
	const seen = new Set<string>();
	const resolved = new Map<string, T | PageFileSkipReason>();
	const inFolder = (relative: string) => folder === "." || relative.startsWith(`${folder}/`);
	// Whether a file can go: anything in the session's artifacts, which resolve
	// keeps to, or only the page's folder, where it is and where it resolves.
	let outsideAllowed = typeof options.outside === "function" ? undefined : options.outside === true;
	let asking: Promise<boolean> | undefined;
	const allowed = (relative: string, file: T) => outsideAllowed === true || (inFolder(relative) && inFolder(file.relativePath));
	let limits = typeof options.limits === "object" ? options.limits : LISTED_PAGE_FILE_LIMITS;
	let askLimits = typeof options.limits === "function" ? options.limits : undefined;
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
	// What is loaded from other sites, each once per file that writes it.
	const external: PageExternalReference[] = [];
	const externalSeen = new Set<string>();
	// Each page's import map: a module resolves its bare imports through the map of the page it runs in.
	const importMaps = new Map<string, PageImportMapEntry[]>();
	const pageMap = pageImportMap(html);
	if (pageMap) importMaps.set(pageRelativePath, pageMap);
	// Each page's import map prefixes that name its own folders (localImportPrefixes).
	const localImportMaps = new Map<string, PageImportMapEntry[]>();
	const pageLocal = localImportPrefixes(html);
	if (pageLocal) localImportMaps.set(pageRelativePath, pageLocal);
	// The highest folder each served path is reached through (climbedFolder).
	const climbs = new Map<string, string>();
	// The download attribute each served path is first linked with: any link
	// that saves a file saves it, wherever else the page uses it.
	const downloads = new Map<string, string>();

	// What the files scanned name, each lookup in order; those it adds to found.
	const take = (scanned: ScannedFile): Lookup[] => {
		const lookups: Lookup[] = [];
		for (const { url, svgUse, from, integrity, bare, download } of referencesIn(scanned)) {
			const named = from === pageRelativePath ? url : `${fromFolder(folder, from)} → ${url}`;
			// Another site's file, or one the import map maps a bare import to: copied into the link, if it can be.
			const importMap = bare ? importMaps.get(scanned.documentServed) : undefined;
			const mapped = importMap ? resolveImport(importMap, url) : undefined;
			const target = mapped ? externalURL(mapped.url) : bare ? undefined : externalURL(url);
			// Where the file is, and the file its path resolves from.
			let path = url;
			let base = from;
			if (bare && !target) {
				// A bare import under a prefix the map gives one of the page's folders:
				// that file goes with the page. The map's value resolves from the page whose map it is.
				const local = localImportMaps.get(scanned.documentServed);
				const through = local ? resolveImport(local, url) : undefined;
				if (!through) continue;
				path = through.url;
				base = scanned.documentServed;
			}
			if (target) {
				const written = mapped ? mapped.value : url;
				// Each integrity a tag asks for is its own use: each is checked against the copy.
				const key = `${scanned.served}\0${written}\0${target}\0${integrity ?? ""}`;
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
					});
				}
				continue;
			}
			const result = referencedPath(path, base);
			// A fragment alone names a symbol in the page itself, which works.
			if (result === null) continue;
			if ("path" in result && !svgUse && scannedKind(result.path) === "js") scriptUses.push({ served: result.path, documentServed: scanned.documentServed });
			// A file the page names by another file's path says which file, so the person can find it.
			const reference = named;
			const key = "path" in result ? `${svgUse ? "use" : "path"}:${result.path}` : `ref:${reference}`;
			// Every way a file is written counts: the link's root must hold the highest folder any climbs to.
			if ("path" in result) {
				const climbed = climbedFolder(path, base);
				const before = climbs.get(result.path);
				climbs.set(result.path, before === undefined ? climbed : sharedFolder(before, climbed));
				if (download !== undefined && !downloads.has(result.path)) downloads.set(result.path, download);
			}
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
			if (isStreamingPlaylist(served)) {
				found.push({ skip: { reference, reason: "video_stream" } });
				continue;
			}
			const relative = served;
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

	let scanning: ScannedFile[] = [{ served: pageRelativePath, documentServed: pageRelativePath, kind: "html", references: pageFileReferences(html) }];
	// Each served path is scanned once: one file served at two paths (two
	// symlinks to it) names files from each, as the browser resolves them.
	const scannedServed = new Set<string>([pageRelativePath]);
	// What each file names, by its path in the session's artifacts and how it
	// is read, so it is read once however many paths serve it.
	const readFiles = new Map<string, { references: PageReference[]; fingerprint?: string; importMap?: PageImportMapEntry[]; localMap?: PageImportMapEntry[] } | null>();
	// Reads running, and a wake-up for those waiting on the room they hold.
	let reading = 0;
	let wake: () => void = () => undefined;
	let released = new Promise<void>((resolve) => { wake = resolve; });
	const release = () => {
		const waiting = wake;
		released = new Promise<void>((resolve) => { wake = resolve; });
		waiting();
	};
	while (scanning.length > 0) {
		const lookups = scanning.flatMap(take);
		// Past what a page has without asking: whether it may have more is asked once.
		if (askLimits && (lookedUp + lookups.length > limits.lookups || includable + lookups.length > limits.files)) {
			limits = await askLimits();
			askLimits = undefined;
		}
		await eachAtOnce(
			lookups,
			async ({ relative }) => {
				lookedUp += 1;
				try {
					const file = await resolve(relative);
					// Beside the page's folder: whether it can go is asked once, when first needed.
					if (outsideAllowed === undefined && !(inFolder(relative) && inFolder(file.relativePath)) && typeof options.outside === "function") {
						asking ??= options.outside();
						outsideAllowed = await asking;
					}
					resolved.set(relative, file);
					// A path the link cannot serve from the page's folder (_ao/, ~) is dropped later: it takes no place.
					if (allowed(relative, file) && (!inFolder(relative) || validServedPath(underRoot(folder, relative)))) includable += 1;
				} catch (error) {
					const reason = error instanceof CloudShareError ? FILE_ERRORS[error.code] : undefined;
					if (!reason) throw error;
					resolved.set(relative, reason);
				}
			},
			() => includable < limits.files && lookedUp < limits.lookups,
		);
		if (!read) break;
		// What the stylesheets, scripts and pages just found use is looked for next.
		const toRead: Array<{ lookup: Lookup; file: T; kind: "html" | "css" | "js"; key: string }> = [];
		for (const lookup of lookups) {
			const kind = scannedKind(lookup.served);
			const file = resolved.get(lookup.relative);
			if (!kind || file === undefined || typeof file === "string" || !allowed(lookup.relative, file) || scannedServed.has(lookup.served)) continue;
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
			while (scannedBytes + want > MAX_SCANNED_PAGE_FILES_BYTES && reading > 0) await released;
			if (scannedBytes + want > MAX_SCANNED_PAGE_FILES_BYTES) return;
			scannedBytes += want;
			reading += 1;
			let used = 0;
			try {
				const got = await read(entry.file, want);
				if (got === null) return;
				used = Math.min(Buffer.byteLength(got.text), want);
				const importMap = entry.kind === "html" ? pageImportMap(got.text) : undefined;
				const localMap = entry.kind === "html" ? localImportPrefixes(got.text) : undefined;
				readFiles.set(entry.key, { references: referencesOf(entry.kind, got.text), ...(got.fingerprint === undefined ? {} : { fingerprint: got.fingerprint }), ...(importMap ? { importMap } : {}), ...(localMap ? { localMap } : {}) });
			} catch (error) {
				// One gone or refused since it was looked up is still listed as it resolved; only what it uses is not found.
				if (!(error instanceof CloudShareError && error.code in FILE_ERRORS)) throw error;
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
			const served = entry.lookup.served;
			const references = got.references;
			// A script's fetch() paths resolve from the page that loads it; a page's from itself.
			const documentServed = entry.kind === "html" ? served : entry.lookup.documentServed;
			if (entry.kind === "js") scripts.set(served, { references, documents: new Set([documentServed]) });
			if (got.importMap) importMaps.set(served, got.importMap);
			if (got.localMap) localImportMaps.set(served, got.localMap);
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
	const climbsAbove = (served: string) => {
		const climbed = climbs.get(served);
		return climbed !== undefined && sharedFolder(folder, climbed) !== folder;
	};
	// A file written by a path that climbs above the page's folder needs the page served at its own path too.
	if (outsideAllowed === undefined && typeof options.outside === "function" && found.some((entry) => !("skip" in entry) && climbsAbove(entry.served))) {
		outsideAllowed = await (asking ??= options.outside());
	}
	for (const entry of found) {
		if ("skip" in entry) continue;
		const file = resolved.get(entry.relative);
		if (file === undefined || typeof file === "string" || !allowed(entry.relative, file)) continue;
		root = sharedFolder(root, path.posix.dirname(entry.relative));
		if (outsideAllowed === true) root = sharedFolder(root, climbs.get(entry.served) ?? root);
	}
	let entryPath = root === folder ? undefined : underRoot(root, pageRelativePath);
	// A page the link could not serve at its own path stays at the root, with its own folder's files.
	const beside = entryPath === undefined || validServedPath(entryPath);
	if (!beside) {
		root = folder;
		entryPath = undefined;
	}

	const files: PageFile<T>[] = [];
	const skipped: PageFileSkip[] = [];
	const outside: PageFilesFound<T>["outside"] = [];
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
		// Beside the page's folder, or a symlink in it that leads out: only a
		// control plane that serves the page at its own path takes it.
		// Or written by a path that climbs above the page's folder, which the link serves only from a wider root.
		if (!allowed(relative, file) || (outsideAllowed !== true && climbsAbove(served))) {
			skipped.push({ reference, reason: "cloud_outdated" });
			continue;
		}
		if (!beside && !(inFolder(relative) && inFolder(file.relativePath))) {
			skipped.push({ reference, reason: "unservable" });
			continue;
		}
		const at = underRoot(root, served);
		if (!validServedPath(at)) {
			skipped.push({ reference, reason: "unservable" });
			continue;
		}
		if (files.length >= limits.files) {
			skipped.push({ reference, reason: "limit" });
			continue;
		}
		const scannedFingerprint = scannedFingerprints.get(relative);
		const download = downloads.get(served);
		files.push({
			path: at,
			referencedPath: relative,
			file,
			...(scannedFingerprint === undefined ? {} : { scannedFingerprint }),
			...(download === undefined ? {} : { downloadName: downloadName(download, served) }),
		});
		if (!inFolder(relative) || !inFolder(file.relativePath)) outside.push({ referencedPath: relative, relativePath: file.relativePath });
	}
	return { files, skipped, outside, external, importMaps, ...(entryPath === undefined ? {} : { entryPath }) };
}
