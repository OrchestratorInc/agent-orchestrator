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
import { CloudShareError, MAX_SCANNED_PAGE, readShareFileText, resolveShareFile, type ResolvedShareFile } from "./cloud-share";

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

function cssURLs(css: string): string[] {
	const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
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
const STATIC_IMPORT = new RegExp(String.raw`(?:^|[;\s})])(?:import|export)\b(?:[\w$*{}\s,]*?\bfrom)?\s*` + QUOTED, "g");
const DYNAMIC_IMPORT = new RegExp(String.raw`\bimport\(\s*` + QUOTED + String.raw`\s*[,)]`, "g");
const META_URL = new RegExp(String.raw`\bnew\s+URL\(\s*` + QUOTED + String.raw`\s*,\s*import\.meta\.url\s*\)`, "g");
const FETCH = new RegExp(String.raw`\bfetch\(\s*` + QUOTED + String.raw`\s*[,)]`, "g");

/**
 * The files a script loads by a fixed path: module imports and
 * new URL(..., import.meta.url), resolved from the script, and fetch(),
 * resolved from the page it runs in. A bare import ("lodash") names a
 * package, not a file, and is left alone. Comments are dropped first, so a
 * commented-out import is not looked for.
 */
export function scriptReferences(js: string): PageReference[] {
	const code = js.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\'"\x60])\/\/[^\n]*/g, "$1");
	const found: Array<{ index: number; reference: PageReference }> = [];
	const take = (pattern: RegExp, make: (url: string) => PageReference | null) => {
		for (const match of code.matchAll(pattern)) {
			const url = match[1] ?? match[2] ?? match[3] ?? "";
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

/** Whether a link's target path is a page: only pages a link opens are followed, not downloads. */
function linksPage(href: string): boolean {
	return /\.html?$/i.test(href.split(/[?#]/)[0]);
}

/**
 * Every URL the page loads a file from by markup: images (src, srcset, an
 * <svg> <image> or <use>), a <video>'s poster, <audio>, <track>, icons,
 * stylesheets and preloads, scripts (their src, and what an inline script
 * loads by a fixed path; see scriptReferences), frames, pages its links open,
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
		const src = attributes(script[1]).get("src");
		if (src) push(src);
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
	return findPageFiles(pageRelativePath, html, (relative) => resolveShareFile(dataDir, sessionId, relative), (file) => readShareFileText(file, MAX_SCANNED_PAGE));
}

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
	text: string;
}

/** The references a scanned file names, each with the served path it resolves from. */
function referencesIn(scanned: ScannedFile): Array<PageReference & { from: string }> {
	switch (scanned.kind) {
		case "html":
			return pageFileReferences(scanned.text).map((reference) => ({ ...reference, from: scanned.served }));
		case "css":
			return stylesheetReferences(scanned.text).map((reference) => ({ ...reference, from: scanned.served }));
		case "js":
			return scriptReferences(scanned.text).map((reference) => ({ ...reference, from: reference.fromDocument ? scanned.documentServed : scanned.served }));
	}
}

/**
 * collectPageFiles for files found by resolve, which names each by its path
 * in the session's artifacts as relativePath (a local file once its symlinks
 * are followed, a remote host's as asked for) and throws a CloudShareError
 * file_missing or invalid_file for one it cannot include. read gives an
 * included stylesheet's, script's or page's text, or null for one too large
 * to read, so what it uses is found too; without it only the page is read.
 */
export async function findPageFiles<T extends { relativePath: string }>(
	pageRelativePath: string,
	html: string,
	resolve: (relative: string) => Promise<T>,
	read?: (file: T) => Promise<string | null>,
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

	// What the files scanned name, each lookup in order; those it adds to found.
	const take = (scanned: ScannedFile): Lookup[] => {
		const lookups: Lookup[] = [];
		for (const { url, svgUse, from } of referencesIn(scanned)) {
			const result = servedPath(url, from);
			// A fragment alone names a symbol in the page itself, which works.
			if (result === null) continue;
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

	let scanning: ScannedFile[] = [{ served: "", documentServed: "", kind: "html", text: html }];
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
			if (scannedBytes >= MAX_SCANNED_PAGE_FILES_BYTES) return;
			try {
				const text = await read(entry.file);
				if (text === null) return;
				scannedBytes += Buffer.byteLength(text);
				texts[index] = text;
			} catch (error) {
				// One gone or refused since it was looked up is still listed as it resolved; only what it uses is not found.
				if (!(error instanceof CloudShareError)) throw error;
			}
		});
		scanning = toRead.flatMap((entry, index) => {
			const text = texts[index];
			if (text === null) return [];
			const served = entry.lookup.served;
			// A script's fetch() paths resolve from the page that loads it; a page's from itself.
			return [{ served, documentServed: entry.kind === "html" ? served : entry.lookup.documentServed, kind: entry.kind, text }];
		});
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
		files.push({ path: served, referencedPath: relative, file });
	}
	return { files, skipped };
}
