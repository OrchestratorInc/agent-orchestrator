/**
 * Copies of the libraries a shared HTML page loads from a CDN.
 *
 * The share host lets a page load only its own link's files (its CSP), so a
 * page that loads Chart.js from jsDelivr or a Google Font renders broken on
 * its link. When the control plane takes copies (pageLibraries), each file a
 * page loads from a known CDN (LIBRARY_HOSTS) is downloaded when publishing,
 * with what its stylesheets and modules load in turn, and uploaded beside the
 * page at ~lib/<host>/<the URL's path>. The page, and any file it includes
 * that names one, is rewritten to load the copy by a relative URL, which
 * works at a link's root and under a private link's /~vt/<token>/. Viewers
 * never contact the CDN, and the page keeps working if the CDN changes.
 *
 * Only https on the default port, to a listed host, is fetched: every
 * redirect is checked again, and an address that resolves to this computer
 * or a private network is refused, so a page cannot make the publisher's
 * computer fetch something private and publish it. Requests carry no cookies,
 * credentials or Referer. A file is at most MAX_LIBRARY_BYTES, a page's
 * copies at most MAX_PAGE_LIBRARY_BYTES and MAX_PAGE_LIBRARIES in all. What
 * cannot be copied is left as it is, and said.
 */

import { createHash, randomUUID } from "node:crypto";
import dns, { type LookupAddress } from "node:dns";
import fs from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import type { CloudSharePageFileSkipReason } from "../shared/cloud-share";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import { CloudShareError, ensureSnapshotRoom, type PageFileSnapshot, type ShareSnapshot } from "./cloud-share";
import { isLocalAddress } from "./render-check-proxy";
import { externalURL, type PageExternalReference, type PageFileSkip, type PageImportMapEntry, pageElements, resolveImport, runsAsScript, scopedPrefixValues, scriptLoads, scriptReferences, stylesheetReferences } from "./cloud-share-page-files";

/** The CDNs whose files a page may have copied: exact hosts, https only. */
export const LIBRARY_HOSTS: ReadonlySet<string> = new Set([
	// Code
	"cdn.jsdelivr.net",
	"unpkg.com",
	"cdnjs.cloudflare.com",
	"esm.sh",
	"cdn.skypack.dev",
	"ga.jspm.io",
	"cdn.tailwindcss.com",
	// Fonts and icons
	"fonts.googleapis.com",
	"fonts.gstatic.com",
	"rsms.me",
	"use.fontawesome.com",
	// Images
	"images.unsplash.com",
	"picsum.photos",
	"fastly.picsum.photos",
	"placehold.co",
]);

/** Where a link serves a library's copies: never a session's file's path, which cannot start with "~". */
export const LIBRARY_FOLDER = "~lib";
/** The largest file copied. */
export const MAX_LIBRARY_BYTES = 25 << 20;
/** The most bytes of copies one page has. */
export const MAX_PAGE_LIBRARY_BYTES = 100 << 20;
/** The most files one page has copied. */
export const MAX_PAGE_LIBRARIES = 1000;

/** The longest URL a copy names as where it came from (ArtifactShareFileUploadInput.sourceUrl). */
const MAX_SOURCE_URL = 2048;
/** How many files download at once. */
export const LIBRARY_FETCHES = 6;
/** How long one file's download may take, its redirects included. */
export const LIBRARY_TIMEOUT_MS = 30_000;
/** How many redirects one download follows. */
export const MAX_LIBRARY_REDIRECTS = 5;

/**
 * Downloads url without following redirects (a 3xx answers with its
 * Location), sending headers. The default goes over the network
 * (fetchLibraryOverNetwork); tests pass their own.
 */
export type LibraryFetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;

/**
 * Where a reference to another site's file leads, if it can be copied: an
 * https URL (an http one is upgraded, "//x" is https) on a listed host, on
 * the default port, without a user name, its fragment dropped; "host" for a
 * URL on another site that cannot be; undefined for anything that is not a
 * URL on another site. base resolves a relative reference, as a library's
 * own references are.
 */
export function libraryURL(reference: string, base?: string): URL | "host" | undefined {
	const trimmed = reference.trim();
	let url: URL;
	try {
		if (base) url = new URL(trimmed, base);
		else if (/^https?:\/\//i.test(trimmed)) url = new URL(trimmed);
		else if (trimmed.startsWith("//")) url = new URL(`https:${trimmed}`);
		else return undefined;
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
	if (url.protocol === "http:") url.protocol = "https:";
	if (url.username || url.password || (url.port !== "" && url.port !== "443") || !LIBRARY_HOSTS.has(url.hostname)) return "host";
	url.hash = "";
	return url;
}

/** What a file is served as, by its extension: one group per type. */
const EXTENSION_GROUP: Record<string, string> = {
	".js": "js", ".mjs": "js", ".cjs": "js",
	".css": "css",
	".json": "json",
	".wasm": "wasm",
	".woff2": "woff2", ".woff": "woff", ".ttf": "ttf", ".otf": "otf", ".eot": "eot",
	".png": "png", ".jpg": "jpg", ".jpeg": "jpg", ".gif": "gif", ".webp": "webp", ".avif": "avif",
	".svg": "svg", ".ico": "ico", ".bmp": "bmp",
};

/** The extension a copy of each type gets when its URL has none of its own. */
const TYPE_EXTENSION: Record<string, string> = {
	"text/javascript": ".js", "application/javascript": ".js", "application/x-javascript": ".js",
	"text/ecmascript": ".js", "application/ecmascript": ".js",
	"text/css": ".css",
	"application/json": ".json",
	"application/wasm": ".wasm",
	"font/woff2": ".woff2", "application/font-woff2": ".woff2",
	"font/woff": ".woff", "application/font-woff": ".woff", "application/x-font-woff": ".woff",
	"font/ttf": ".ttf", "font/sfnt": ".ttf", "application/x-font-ttf": ".ttf", "application/font-sfnt": ".ttf",
	"font/otf": ".otf", "application/x-font-otf": ".otf",
	"application/vnd.ms-fontobject": ".eot",
	"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/avif": ".avif",
	"image/svg+xml": ".svg", "image/x-icon": ".ico", "image/vnd.microsoft.icon": ".ico", "image/bmp": ".bmp",
};

/** Types that say nothing of what a file is: its URL's extension decides. */
const GENERIC_TYPES = new Set(["", "application/octet-stream", "binary/octet-stream", "text/plain"]);

/**
 * The extension a downloaded file is served with, from its Content-Type, or
 * from its URL's extension for a type that says nothing; null for a file
 * that is not a script, stylesheet, font, image, JSON or WebAssembly (an
 * HTML error page, say), which is not copied.
 */
export function libraryExtension(contentType: string | null, pathname: string): string | null {
	const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
	const own = path.posix.extname(pathname).toLowerCase();
	if (TYPE_EXTENSION[type]) {
		// Its own extension when that is the same type (.mjs for a module), else the type's.
		return EXTENSION_GROUP[own] === EXTENSION_GROUP[TYPE_EXTENSION[type]] ? own : TYPE_EXTENSION[type];
	}
	if (GENERIC_TYPES.has(type) && EXTENSION_GROUP[own]) return own;
	return null;
}

/** What a copy is read as, to find what it loads in turn. */
function scannedAs(extension: string): "css" | "js" | null {
	const group = EXTENSION_GROUP[extension];
	return group === "css" ? "css" : group === "js" ? "js" : null;
}

function digest(text: string, length?: number): string {
	const hex = createHash("sha256").update(text).digest("hex");
	return length ? hex.slice(0, length) : hex;
}

/** Whether a segment of a path can be served: as the control plane's rule for an included file's. */
function servableSegment(segment: string): boolean {
	// eslint-disable-next-line no-control-regex
	return segment !== "" && segment !== "." && segment !== ".." && !/[\\/\u0000-\u001f\u007f]/.test(segment) && Buffer.byteLength(segment) <= 255;
}

/** The URL's path, decoded segment by segment; null for one that cannot be served as it is. */
function decodedSegments(pathname: string): string[] | null {
	try {
		const segments = pathname.split("/").slice(1).map((segment) => decodeURIComponent(segment));
		return segments;
	} catch {
		return null;
	}
}

/**
 * Where the link serves the copy of url, a file served with extension:
 * ~lib/<host>/<the URL's path>, so a library's own relative URLs lead to its
 * neighbours' copies. A URL with a query, or whose path has no extension of
 * its type, gets ~<hash of its path and query><extension> on its name, so
 * each is its own file of the right type; one whose path cannot be served as
 * it is goes at ~lib/<host>/~<hash><extension>.
 */
export function libraryPath(url: URL, extension: string): string {
	const fallback = `${LIBRARY_FOLDER}/${url.hostname}/~${digest(url.pathname + url.search)}${extension}`;
	const segments = decodedSegments(url.pathname);
	if (!segments || segments.length === 0) return fallback;
	let last = segments.pop() ?? "";
	const own = path.posix.extname(last).toLowerCase();
	if (url.search !== "" || last === "" || EXTENSION_GROUP[own] !== EXTENSION_GROUP[extension]) {
		last = `${last || "index"}~${digest(url.pathname + url.search, 8)}${extension}`;
	}
	const all = [...segments, last];
	const served = `${LIBRARY_FOLDER}/${url.hostname}/${all.join("/")}`;
	return all.every(servableSegment) && Buffer.byteLength(served) <= 1000 ? served : fallback;
}

/** The folder of a copy's path for an import map's prefix (a URL ending in "/"), or null. */
function libraryFolder(url: URL): string | null {
	const segments = decodedSegments(url.pathname);
	if (!segments || segments.at(-1) !== "") return null;
	const folders = segments.slice(0, -1);
	if (!folders.every(servableSegment)) return null;
	return `${LIBRARY_FOLDER}/${url.hostname}/${folders.map((segment) => `${segment}/`).join("")}`;
}

/** Where an import map's folder (libraryFolder of prefix) has url when an import names it, or null for a URL with a query or outside it. */
function mirroredPath(folder: string, prefix: URL, url: URL): string | null {
	if (url.search !== "" || url.hostname !== prefix.hostname || !url.pathname.startsWith(prefix.pathname)) return null;
	const rest = decodedSegments(`/${url.pathname.slice(prefix.pathname.length)}`);
	return rest ? folder + rest.join("/") : null;
}

/**
 * A segment of a URL path, escaped; "@" and "+", common in package versions,
 * are kept as they are. Parentheses and quotes are escaped too, since a
 * stylesheet's unquoted url() or a quoted attribute would end at them.
 */
function encodeSegment(segment: string): string {
	return encodeURIComponent(segment)
		.replace(/%40/g, "@")
		.replace(/%2B/gi, "+")
		.replace(/[()'*!]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The fragment a URL is written with ("#x", or ""), which its copy's URL keeps: it is not part of what is downloaded. */
function fragmentOf(written: string): string {
	const at = written.indexOf("#");
	return at === -1 ? "" : written.slice(at);
}

/**
 * The relative URL a file the link serves at from uses to load the one it
 * serves at to (a folder when it ends in "/"). Relative, never from the
 * root: a private link's root is /~vt/<token>/. from "" is the link's root.
 * It starts with "./" or "../": a module's import, or an import map's
 * value, reads any other as a bare specifier.
 */
export function linkRelativeURL(from: string, to: string): string {
	const fromFolders = from === "" ? [] : from.split("/").slice(0, -1);
	const toParts = to.split("/");
	let shared = 0;
	while (shared < fromFolders.length && shared < toParts.length - 1 && fromFolders[shared] === toParts[shared]) shared += 1;
	const parts = [...fromFolders.slice(shared).map(() => ".."), ...toParts.slice(shared).map(encodeSegment)];
	const url = parts.join("/");
	return url.startsWith("../") ? url : `./${url}`;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** In a stylesheet: url(x) and @import "x", quoted as they were; url and @import in any case, the URL exactly. */
function rewriteStylesheet(css: string, replacements: Map<string, string>): string {
	let out = css;
	for (const [from, to] of replacements) {
		const escaped = escapeRegExp(from);
		out = out
			.replace(new RegExp(String.raw`(url\(\s*)(["']?)(${escaped})\2(\s*\))`, "gi"), (whole: string, open: string, quote: string, written: string, close: string) => written === from ? `${open}${quote}${to}${quote}${close}` : whole)
			.replace(new RegExp(String.raw`(@import\s+)(["'])(${escaped})\2`, "gi"), (whole: string, open: string, quote: string, written: string) => written === from ? `${open}${quote}${to}${quote}` : whole);
	}
	return out;
}

/** In an import map's JSON: a key or value that is exactly the URL, quoted as it was. */
function rewriteStrings(json: string, replacements: Map<string, string>): string {
	let out = json;
	for (const [from, to] of replacements) {
		out = out.replace(new RegExp(String.raw`(["'\x60])${escapeRegExp(from)}\1`, "g"), (_whole, quote: string) => `${quote}${to}${quote}`);
	}
	return out;
}

/** In a script: a URL where it is loaded (scriptLoads), as written or as it reads once unescaped; a fetch() from fetched. Any other string, and a comment, is left. */
function rewriteScript(js: string, replacements: Map<string, string>, fetched = replacements): string {
	let out = js;
	for (const { start, end, url, how } of scriptLoads(js).reverse()) {
		const from = how === "fetch" ? fetched : replacements;
		const to = from.get(js.slice(start, end)) ?? from.get(url);
		if (to !== undefined) out = out.slice(0, start) + to + out.slice(end);
	}
	return out;
}

/** An import map's JSON with entries added first in its imports, or as it is when it has none. */
function withImportEntries(json: string, entries: Map<string, string>): string {
	const added = [...entries].map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`.replace(/</g, "\\u003c")).join(",");
	return json.replace(/("imports"\s*:\s*\{)(\s*)(\}?)/, (_whole, open: string, space: string, close: string) => `${open}${added}${close ? "" : ","}${space}${close}`);
}

/** In a tag's attributes: a value, or a srcset candidate or url() in one, that is exactly the URL, as written or with & as &amp;. */
function rewriteTag(tag: string, replacements: Map<string, string>, dropIntegrity: Set<string>, verify?: Map<string, Buffer>): string {
	let out = tag;
	let replaced = false;
	const integrity = /\sintegrity\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
	const asked = integrity ? (integrity[1] ?? integrity[2] ?? integrity[3] ?? "") : undefined;
	for (const [from, to] of replacements) {
		// A tag whose integrity the copy does not match keeps loading the original, which its browser checks.
		const bytes = verify?.get(from);
		if (asked !== undefined && bytes && !matchesIntegrity(bytes, asked)) continue;
		for (const written of new Set([from, from.replace(/&/g, "&amp;")])) {
			const pattern = new RegExp(String.raw`(?<=[\s="',(])${escapeRegExp(written)}(?=[\s"',)>]|\/>)`, "g");
			const next = out.replace(pattern, () => to);
			if (next !== out && dropIntegrity.has(from)) replaced = true;
			out = next;
		}
	}
	// A copy rewritten to load other copies no longer has the bytes its
	// integrity names; it was checked against them when downloaded.
	return replaced ? out.replace(/\s+integrity\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "") : out;
}


/**
 * text with each URL in replacements (as the file writes it) changed to
 * what it maps to, where the file loads it: a tag's attributes, an import
 * map's keys and values, a stylesheet's url() and @import, where a script
 * loads a file. A page's text and comments are left as they are.
 * dropIntegrity names the URLs whose tags lose their integrity attribute;
 * verify, the original bytes of each URL's copy: a tag whose integrity they
 * do not match is left loading the original. importEntries are added to the
 * page's import map, by specifier.
 */
export function rewriteReferences(text: string, kind: "html" | "css" | "js", replacements: Map<string, string>, dropIntegrity: Set<string> = new Set(), verify?: Map<string, Buffer>, importEntries: Map<string, string> = new Map()): string {
	if (replacements.size === 0 && importEntries.size === 0) return text;
	if (kind === "css") return rewriteStylesheet(text, replacements);
	if (kind === "js") return rewriteScript(text, replacements);
	let entered = importEntries.size === 0;
	// The page's elements as the scanner reads them, left to right once: what is no tag (a comment, text) is kept as it is.
	const out: string[] = [];
	let at = 0;
	for (const element of pageElements(text)) {
		out.push(text.slice(at, element.start));
		const tag = text.slice(element.start, element.end);
		at = element.end;
		if (element.name === "style" && element.textEnd !== undefined) {
			out.push(tag, rewriteStylesheet(text.slice(element.end, element.textEnd), replacements));
			at = element.textEnd;
			continue;
		}
		out.push(rewriteTag(tag, replacements, dropIntegrity, verify));
		if (element.name !== "script" || element.textEnd === undefined) continue;
		let body = text.slice(element.end, element.textEnd);
		if ((element.attrs.get("type") ?? "").trim().toLowerCase() === "importmap") {
			body = rewriteStrings(body, replacements);
			if (!entered) {
				const added = withImportEntries(body, importEntries);
				entered = added !== body;
				body = added;
			}
		} else if (runsAsScript(element.attrs)) body = rewriteScript(body, replacements);
		out.push(body);
		at = element.textEnd;
	}
	out.push(text.slice(at));
	return out.join("");
}

/**
 * Whether an address is on the public internet: not this computer (any of its
 * interfaces' addresses), a private or reserved network, in any IPv6 spelling
 * (isLocalAddress, the render check's own rule).
 */
export function isPublicAddress(address: string): boolean {
	return net.isIP(address.split("%", 1)[0]) !== 0 && !isLocalAddress(address);
}

/** A DNS lookup that refuses a host any of whose addresses is not public (isPublicAddress). */
function publicLookup(hostname: string, options: dns.LookupOptions, callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void): void {
	dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
		if (error) return callback(error, "", 4);
		const list = addresses as LookupAddress[];
		if (list.length === 0 || list.some((entry) => !isPublicAddress(entry.address))) {
			const refused: NodeJS.ErrnoException = new AoError("ENOTFOUND", `${hostname} does not resolve to a public address.`);
			return callback(refused, "", 4);
		}
		if (options.all) return callback(null, list);
		callback(null, list[0].address, list[0].family);
	});
}

/** A browser's User-Agent, this app's Chromium's: Google Fonts answers one with WOFF2 fonts. */
function browserUserAgent(): string {
	const platform = process.platform === "win32" ? "Windows NT 10.0; Win64; x64" : process.platform === "darwin" ? "Macintosh; Intel Mac OS X 10_15_7" : "X11; Linux x86_64";
	return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome ?? "130.0.0.0"} Safari/537.36`;
}

/**
 * Downloads a library over the network: no cookies or credentials, no
 * redirects followed (the caller checks each), only to public addresses,
 * with a gzip, deflate or Brotli body decoded.
 */
export const fetchLibraryOverNetwork: LibraryFetch = (url, init) =>
	new Promise<Response>((resolve, reject) => {
		const request = https.request(url, {
			method: "GET",
			headers: init.headers,
			signal: init.signal,
			agent: false,
			lookup: publicLookup as unknown as https.RequestOptions["lookup"],
		}, (response) => {
			const status = response.statusCode ?? 0;
			const headers = new Headers();
			for (const [name, value] of Object.entries(response.headers)) {
				if (value === undefined) continue;
				for (const each of Array.isArray(value) ? value : [value]) headers.append(name, each);
			}
			// A body that is empty or not read (a redirect's) is drained, never decoded.
			if (status === 204 || status === 205 || status === 304 || (status >= 300 && status < 400)) {
				response.on("error", () => undefined);
				response.resume();
				try {
					resolve(new Response(null, { status, headers }));
				} catch (error) {
					response.destroy();
					reject(error);
				}
				return;
			}
			const encoding = (headers.get("content-encoding") ?? "").trim().toLowerCase();
			let body: Readable = response;
			if (encoding === "gzip" || encoding === "x-gzip") body = response.pipe(zlib.createGunzip());
			else if (encoding === "deflate") body = response.pipe(zlib.createInflate());
			else if (encoding === "br") body = response.pipe(zlib.createBrotliDecompress());
			else if (encoding !== "" && encoding !== "identity") {
				response.destroy();
				reject(new AoError("LIBRARY_CONTENT_ENCODING", `Unsupported content encoding ${encoding}.`));
				return;
			}
			if (body !== response) {
				// The decoded body's length is not the one sent.
				response.on("error", (error) => body.destroy(error));
				// Closing the decoded body, read or cancelled, closes the connection too.
				body.once("close", () => response.destroy());
				headers.delete("content-encoding");
				headers.delete("content-length");
			}
			try {
				resolve(new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, { status, headers }));
			} catch (error) {
				body.destroy();
				response.destroy();
				reject(error);
			}
		});
		request.on("error", reject);
		request.end();
	});

/** A library downloaded: where it ended up after redirects, its bytes, and the extension it is served with. */
interface Downloaded {
	url: URL;
	bytes: Buffer;
	extension: string;
}

/**
 * Downloads one library, following at most MAX_LIBRARY_REDIRECTS redirects
 * on listed hosts, in LIBRARY_TIMEOUT_MS: the file, or why it is not copied.
 * Only cancelling throws.
 */
async function download(fetcher: LibraryFetch, start: URL, signal: AbortSignal | undefined): Promise<Downloaded | { skip: CloudSharePageFileSkipReason }> {
	const timeout = AbortSignal.timeout(LIBRARY_TIMEOUT_MS);
	const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
	const headers = { accept: "*/*", "accept-encoding": "gzip, deflate, br", "user-agent": browserUserAgent() };
	let url = start;
	try {
		for (let hop = 0; ; hop += 1) {
			const response = await fetcher(url.href, { signal: stop, headers });
			const location = response.headers.get("location");
			if (response.status >= 300 && response.status < 400 && location) {
				await response.body?.cancel().catch(() => undefined);
				if (hop >= MAX_LIBRARY_REDIRECTS) return { skip: "library_unreachable" };
				const next = libraryURL(location, url.href);
				if (!(next instanceof URL)) return { skip: "library_host" };
				url = next;
				continue;
			}
			if (response.status !== 200 || !response.body) {
				await response.body?.cancel().catch(() => undefined);
				return { skip: "library_unreachable" };
			}
			const extension = libraryExtension(response.headers.get("content-type"), url.pathname);
			const declared = Number(response.headers.get("content-length"));
			if (!extension || (Number.isFinite(declared) && declared > MAX_LIBRARY_BYTES)) {
				await response.body.cancel().catch(() => undefined);
				return { skip: extension ? "library_too_large" : "library_type" };
			}
			const chunks: Buffer[] = [];
			let size = 0;
			const reader = response.body.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				size += value.byteLength;
				// Counted as it arrives, so a compressed body that grows too large stops at the limit.
				if (size > MAX_LIBRARY_BYTES) {
					await reader.cancel().catch(() => undefined);
					return { skip: "library_too_large" };
				}
				chunks.push(Buffer.from(value));
			}
			return { url, bytes: Buffer.concat(chunks), extension };
		}
	} catch {
		if (signal?.aborted) throw new CloudShareError("cancelled", "Sharing was cancelled.");
		return { skip: "library_unreachable" };
	}
}

/** Whether bytes match an integrity attribute: one of the hashes of its strongest algorithm. */
function matchesIntegrity(bytes: Buffer, integrity: string): boolean {
	const strength: Record<string, number> = { sha256: 1, sha384: 2, sha512: 3 };
	const hashes = integrity.trim().split(/\s+/).flatMap((token) => {
		const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/=_-]+)/.exec(token);
		return match ? [{ algorithm: match[1], value: match[2] }] : [];
	});
	// No hash the browser knows: it does not check, and neither is it checked here.
	if (hashes.length === 0) return true;
	const strongest = Math.max(...hashes.map((hash) => strength[hash.algorithm]));
	return hashes.some((hash) => strength[hash.algorithm] === strongest && createHash(hash.algorithm).update(bytes).digest("base64") === hash.value);
}

/** A file of the page's that names a library: its path in the session's artifacts, where the link serves it, and its snapshot. */
export interface LibraryContainer {
	relativePath: string;
	served: string;
	snapshot: ShareSnapshot;
}

/** What the page loads from other sites, and how it can be copied. */
export interface PageLibrariesInput {
	/** PageFilesFound.external. */
	external: PageExternalReference[];
	/** The page's import map, through which its modules' and libraries' bare imports load. */
	importMap?: PageImportMapEntry[];
	/** Each framed page's import map, by its path in the session's artifacts (PageFilesFound.importMaps). */
	importMaps?: Map<string, PageImportMapEntry[]>;
	/** The most copies the link takes besides the page's files: one list's room, when it takes no batches. */
	maxCopies?: number;
	/** The page, its snapshot, and where the link serves it: its entry path, or "" at the root. */
	page: LibraryContainer;
	/** The files the page includes, by their paths in the session's artifacts. */
	files: Array<PageFileSnapshot & { referencedPath: string }>;
	/** Whether the control plane takes copies (pageLibraries); asked only when there is one to make. */
	takesCopies: () => Promise<boolean>;
	snapshotDir: string;
	fetcher?: LibraryFetch;
	signal?: AbortSignal;
}

/** What copying a page's libraries did. */
export interface PageLibraries {
	/** The page's snapshot to upload: rewritten to load the copies, its fingerprint the file's own. */
	page: ShareSnapshot;
	/** The page's files, those that name a copy rewritten, then each copy, with the URL it came from. */
	files: PageFileSnapshot[];
	/** What the page loads from other sites that was not copied, and why. */
	skipped: PageFileSkip[];
	/** The copies: how many, their hosts, and their URLs (at most limit of them). */
	copied?: { count: number; hosts: string[]; files: string[] };
	/** Every snapshot made here, to remove once published. */
	snapshots: ShareSnapshot[];
	/** The bytes of the copies and rewritten files uploaded in place of the originals. */
	bytes: number;
}

/** One library to download, and who asked for it first, for the person. */
interface Wanted {
	url: URL;
	reference: string;
	/** The page it is loaded in, whose import map its bare imports go through. */
	document?: string;
	/** Loaded through a prefix entry of an import map: its copy goes where the prefix's folder mirrors it. */
	mirrored?: true;
	/** Loaded by the page or a file it includes, whose tags' integrity decides whether it is copied for them. */
	root?: true;
}

/** A use of a copy; a bare import a library makes through an import map also names its specifier. */
type LibraryUse = PageExternalReference & { specifier?: string };

/** A library copied: where the link serves it, the URL it came from, and what it loads that was copied too. */
interface Copy {
	path: string;
	url: URL;
	bytes: Buffer;
	/** For a stylesheet or script: each URL it writes that leads to another copy, by that copy's requested URL. */
	loads: Array<{ written: string; href: string }>;
	/** Rewritten to load other copies: its bytes are no longer the ones an integrity attribute names. */
	changed: boolean;
	/** The URLs of copies its bare imports load through an import map. */
	imports: string[];
}

/**
 * Copies the libraries a page loads from known CDNs, as the module comment
 * describes, and rewrites the page and its files to load them. A control
 * plane that takes no copies, or a page that loads none, changes nothing:
 * what it loads from other sites is said to be left out.
 */
export async function includePageLibraries(input: PageLibrariesInput, listed = 100): Promise<PageLibraries> {
	const unchanged: PageLibraries = { page: input.page.snapshot, files: input.files, skipped: [], snapshots: [], bytes: 0 };
	if (input.external.length === 0) return unchanged;
	const skipped: PageFileSkip[] = [];
	const said = new Set<string>();
	const leave = (reference: string, reason: CloudSharePageFileSkipReason) => {
		if (said.has(reference)) return;
		said.add(reference);
		skipped.push({ reference, reason });
	};
	// What can be copied: on a listed host.
	const wanted: Wanted[] = [];
	// The page's and its files' own uses of each URL.
	const rootUses = new Map<string, PageExternalReference[]>();
	for (const used of input.external) {
		const url = libraryURL(used.url);
		if (url === undefined) continue;
		if (url === "host") {
			leave(used.reference, "library_host");
			continue;
		}
		wanted.push({ url, reference: used.reference, root: true, ...(used.document ? { document: used.document } : {}), ...(used.importPrefix ? { mirrored: true as const } : {}) });
		let uses = rootUses.get(url.href);
		if (!uses) rootUses.set(url.href, (uses = []));
		uses.push(used);
	}
	if (wanted.length === 0) return { ...unchanged, skipped };
	if (!(await input.takesCopies())) {
		for (const each of wanted) leave(each.reference, "cloud_outdated");
		return { ...unchanged, skipped };
	}

	// Downloaded in waves: what each wave's stylesheets and modules load is the next.
	const fetcher = input.fetcher ?? fetchLibraryOverNetwork;
	const copies = new Map<string, Copy>();
	const byFinal = new Map<string, Copy>();
	const usedPaths = new Map<string, string>();
	// A page's own import map, or a framed page's.
	const mapOf = (document?: string) => document === undefined || document === input.page.relativePath ? input.importMap : input.importMaps?.get(document);
	// Each URL is downloaded once, however many pages load it.
	const downloads = new Map<string, Promise<Downloaded | { skip: CloudSharePageFileSkipReason }>>();
	let attempted = 0;
	let created = 0;
	let total = 0;
	// What each copy imports by a bare specifier, resolved through the import map of each page it is loaded in.
	const bareImports = new Map<Copy, string[]>();
	const followedIn = new Map<Copy, Set<string>>();
	// Extra entries of the page's import map that a library's bare import goes through.
	const mapped: LibraryUse[] = [];

	const downloadOnce = (url: URL) => {
		let got = downloads.get(url.href);
		if (!got) {
			if (attempted >= MAX_PAGE_LIBRARIES) got = Promise.resolve({ skip: "library_limit" as const });
			else {
				attempted += 1;
				got = download(fetcher, url, input.signal);
			}
			downloads.set(url.href, got);
		}
		return got;
	};

	// A refusal no later use undoes (the totals only grow): the cache keeps the reason, not the body.
	const refuse = (item: Wanted, reason: CloudSharePageFileSkipReason): undefined => {
		downloads.set(item.url.href, Promise.resolve({ skip: reason }));
		leave(item.reference, reason);
		return undefined;
	};

	// The copy of what item downloaded, made if it can be, or why not said.
	const copyOf = (item: Wanted, got: Downloaded): Copy | undefined => {
		// Two URLs that redirect to one file share its copy, unless an import map's folder must hold it.
		const same = item.mirrored ? undefined : byFinal.get(got.url.href);
		if (same) {
			copies.set(item.url.href, same);
			return same;
		}
		// Only tags whose integrity it does not match load it: they keep loading the original, so it takes no room.
		const uses = item.root ? rootUses.get(item.url.href) ?? [] : [];
		if (uses.length > 0 && uses.every((used) => used.integrity && !matchesIntegrity(got.bytes, used.integrity))) {
			for (const used of uses) leave(used.reference, "library_integrity");
			return undefined;
		}
		// An import map's folder holds it at the path it was asked for, which names the host it came from.
		if (item.mirrored && got.url.hostname !== item.url.hostname) {
			leave(item.reference, "library_unreachable");
			return undefined;
		}
		// The link takes no longer source URL; the page keeps loading it from the CDN.
		if (got.url.href.length > MAX_SOURCE_URL) return refuse(item, "library_unreachable");
		if (input.maxCopies !== undefined && created >= input.maxCopies) return refuse(item, "library_limit");
		// A smaller file may still fit.
		if (total + got.bytes.length > MAX_PAGE_LIBRARY_BYTES) return refuse(item, "library_too_large");
		total += got.bytes.length;
		created += 1;
		// One an import map's prefix loads goes at the path the prefix's folder gives it, as
		// requested; where it redirected to only changes the relative URLs it loads, which are rewritten.
		let at = libraryPath(item.mirrored ? item.url : got.url, got.extension);
		// Another URL already has this path: this one goes at its hash.
		if (usedPaths.has(at) && usedPaths.get(at) !== got.url.href) at = `${LIBRARY_FOLDER}/${got.url.hostname}/~${digest(got.url.href)}${got.extension}`;
		usedPaths.set(at, got.url.href);
		const copy: Copy = { path: at, url: got.url, bytes: got.bytes, loads: [], changed: false, imports: [] };
		copies.set(item.url.href, copy);
		byFinal.set(got.url.href, copy);
		// What a stylesheet or module loads in turn, from its URL after redirects.
		const kind = scannedAs(got.extension);
		if (!kind) return copy;
		const text = got.bytes.toString("utf8");
		const references = kind === "css" ? stylesheetReferences(text) : scriptReferences(text).filter((reference) => !reference.fromDocument);
		const bare: string[] = [];
		for (const reference of references) {
			if (reference.bare) {
				bare.push(reference.url);
				continue;
			}
			const target = libraryURL(reference.url, got.url.href);
			if (target === undefined) continue;
			if (target === "host") {
				leave(`${got.url.href} → ${reference.url}`, "library_host");
				continue;
			}
			copy.loads.push({ written: reference.url, href: target.href });
		}
		bareImports.set(copy, bare);
		return copy;
	};

	// What a copy loads, for each page it is loaded in: its bare imports go through that page's import map.
	const follow = (copy: Copy, item: Wanted, next: Wanted[]) => {
		const document = item.document ?? input.page.relativePath;
		const pages = followedIn.get(copy) ?? new Set<string>();
		if (pages.has(document)) return;
		pages.add(document);
		followedIn.set(copy, pages);
		const inPage = item.document ? { document: item.document } : {};
		for (const load of copy.loads) next.push({ url: new URL(load.href), reference: `${copy.url.href} → ${load.written}`, ...inPage });
		const importMap = mapOf(item.document);
		for (const specifier of bareImports.get(copy) ?? []) {
			const named = `${copy.url.href} → ${specifier}`;
			const through = importMap ? resolveImport(importMap, specifier) : undefined;
			const target = through ? libraryURL(through.url) : undefined;
			if (!through || target === undefined) continue;
			if (target === "host") {
				leave(named, "library_host");
				continue;
			}
			mapped.push({ written: through.value, url: target.href, in: document, reference: named, specifier, ...(through.prefix ? { importPrefix: true as const } : {}) });
			if (!copy.imports.includes(target.href)) copy.imports.push(target.href);
			next.push({ url: target, reference: named, ...inPage, ...(through.prefix ? { mirrored: true as const } : {}) });
		}
	};

	let wave = wanted;
	const queued = new Set<string>();
	while (wave.length > 0) {
		const next: Wanted[] = [];
		// Once per page it is loaded in; a tag's use apart from a library's, whose copy its integrity does not decide.
		const items = wave.filter((each) => {
			const key = `${each.document ?? input.page.relativePath}\0${each.root ? "root" : ""}\0${each.url.href}`;
			if (queued.has(key)) return false;
			queued.add(key);
			return true;
		});
		let index = 0;
		const worker = async () => {
			while (index < items.length) {
				const item = items[index++];
				const got = await downloadOnce(item.url);
				if ("skip" in got) {
					leave(item.reference, got.skip);
					continue;
				}
				const copy = copies.get(item.url.href) ?? copyOf(item, got);
				if (copy) follow(copy, item, next);
			}
		};
		await Promise.all(Array.from({ length: Math.min(LIBRARY_FETCHES, items.length) }, worker));
		if (input.signal?.aborted) throw new CloudShareError("cancelled", "Sharing was cancelled.");
		wave = next;
	}
	if (copies.size === 0) return { ...unchanged, skipped };

	// The copies uploaded: those a use loads, its integrity, if any, matching
	// the bytes downloaded, and what they load in turn. A use whose integrity
	// does not match keeps loading the original, which its browser checks.
	const all: LibraryUse[] = [...input.external, ...mapped];
	// The page and its files, which are rewritten to load the copies.
	const fileContainers: LibraryContainer[] = input.files.map((used) => ({ relativePath: used.referencedPath, served: used.path, snapshot: used.snapshot }));
	const containers = [input.page, ...fileContainers];
	// Where the link serves each, by its path in the session's artifacts: one file may be served at two.
	const servedAt = new Map<string, string[]>();
	for (const container of containers) {
		let at = servedAt.get(container.relativePath);
		if (!at) servedAt.set(container.relativePath, (at = []));
		at.push(container.served);
	}
	// The relative URLs container loads a use's copy by: a script's fetch() resolves from each page it runs in.
	const urlsOf = (used: LibraryUse, container: LibraryContainer, copy: Copy) =>
		(used.fromDocument ? servedAt.get(used.document ?? "") ?? [] : [container.served]).map((from) => linkRelativeURL(from, copy.path) + fragmentOf(used.written));
	const usesIn = new Map<string, LibraryUse[]>();
	for (const used of all) {
		let uses = usesIn.get(used.in);
		if (!uses) usesIn.set(used.in, (uses = []));
		uses.push(used);
	}
	// Each URL a file writes, by how it loads it: a script's fetch() and its import of one URL resolve from two bases.
	const loadKey = (used: LibraryUse) => `${used.in}\0${used.written}\0${used.fromDocument ? "fetch" : ""}`;
	// One that would need two relative URLs (a fetch() in pages at two depths) is left loading the original.
	const unwritable = new Set<string>();
	for (const container of containers) {
		const urls = new Map<string, Set<string>>();
		for (const used of usesIn.get(container.relativePath) ?? []) {
			const url = used.importPrefix ? undefined : libraryURL(used.url);
			const copy = url instanceof URL ? copies.get(url.href) : undefined;
			if (!copy) continue;
			let each = urls.get(loadKey(used));
			if (!each) urls.set(loadKey(used), (each = new Set()));
			for (const relative of urlsOf(used, container, copy)) each.add(relative);
		}
		for (const [key, each] of urls) if (each.size !== 1) unwritable.add(key);
	}
	const rewritable = (used: LibraryUse) => !unwritable.has(loadKey(used));
	const usable = new Set<Copy>();
	const reachable: Copy[] = [];
	const reach = (copy: Copy | undefined) => {
		if (!copy || usable.has(copy)) return;
		usable.add(copy);
		reachable.push(copy);
	};
	for (const used of input.external) {
		const url = libraryURL(used.url);
		if (!(url instanceof URL)) continue;
		const copy = copies.get(url.href);
		if (copy && !rewritable(used)) leave(used.reference, "library_unreachable");
		else if (copy && used.integrity && !matchesIntegrity(copy.bytes, used.integrity)) leave(used.reference, "library_integrity");
		else reach(copy);
	}
	while (reachable.length > 0) {
		const copy = reachable.pop() as Copy;
		for (const load of copy.loads) reach(copies.get(load.href));
		for (const href of copy.imports) reach(copies.get(href));
	}
	if (usable.size === 0) return { ...unchanged, skipped };

	// Each copy, rewritten where what it loads went to a path it does not already name.
	const written = new Map<Copy, Buffer>();
	for (const copy of copies.values()) {
		if (written.has(copy) || !usable.has(copy)) continue;
		const replacements = new Map<string, string>();
		for (const load of copy.loads) {
			const target = copies.get(load.href);
			if (!target || !usable.has(target)) continue;
			const relative = linkRelativeURL(copy.path, target.path) + fragmentOf(load.written);
			if (relative !== load.written) replacements.set(load.written, relative);
		}
		const kind = scannedAs(path.posix.extname(copy.path).toLowerCase());
		let content = copy.bytes;
		if (kind && replacements.size > 0) {
			const text = copy.bytes.toString("utf8");
			// A copy's fetch() resolves from the page, not from the copy: none is followed, so none is rewritten.
			const next = kind === "js" ? rewriteScript(text, replacements, new Map()) : rewriteReferences(text, kind, replacements);
			// Its integrity was checked as downloaded; the tag that loads it drops the attribute.
			if (next !== text) {
				content = Buffer.from(next, "utf8");
				copy.changed = true;
			}
		}
		written.set(copy, content);
	}

	// The specifiers a use through an import map's prefix entry is imported by.
	const specifiersOf = (used: LibraryUse): string[] => {
		if (used.specifier !== undefined) return [used.specifier];
		const base = externalURL(used.written);
		if (base === undefined || !used.url.startsWith(base)) return [];
		return (mapOf(used.in) ?? []).filter((entry) => entry.key.endsWith("/") && entry.value === used.written).map((entry) => entry.key + used.url.slice(base.length));
	};

	// By container: one file served at two paths names the copies by two relative URLs.
	const rewrites = new Map<LibraryContainer, Buffer>();
	for (const container of containers) {
		const uses = usesIn.get(container.relativePath) ?? [];
		const kind = container === input.page ? "html" : scannedKindOf(container.served);
		if (uses.length === 0 || !kind) continue;
		const replacements = new Map<string, string>();
		const fetched = new Map<string, string>();
		const dropIntegrity = new Set<string>();
		const verify = new Map<string, Buffer>();
		const importEntries = new Map<string, string>();
		const usableCopy = (used: LibraryUse) => {
			const url = libraryURL(used.url);
			if (!(url instanceof URL)) return undefined;
			const copy = copies.get(url.href);
			return copy && usable.has(copy) ? { url, copy } : undefined;
		};
		const original = await fs.readFile(container.snapshot.path, "utf8");
		// A prefix whose imports were not all copied keeps loading the CDN, as does one a scope maps to the same
		// folder, whose imports are not copied; the copies get their own entries.
		const partial = new Set(uses.filter((used) => used.importPrefix && !usableCopy(used)).map((used) => used.written));
		if (uses.some((used) => used.importPrefix)) for (const value of scopedPrefixValues(original)) partial.add(value);
		for (const used of uses) {
			const found = usableCopy(used);
			if (!found) continue;
			const { url, copy } = found;
			if (used.importPrefix) {
				// A prefix entry of the import map names a folder: its copies mirror it.
				const prefix = libraryURL(used.written);
				const folder = prefix instanceof URL && !partial.has(used.written) ? libraryFolder(prefix) : null;
				if (folder) replacements.set(used.written, linkRelativeURL(container.served, folder));
				// One the folder does not hold where the import names it (a query, no extension, a redirect) gets its own entry, which wins over the folder's.
				if (!(prefix instanceof URL) || !folder || copy.path !== mirroredPath(folder, prefix, url)) {
					for (const specifier of specifiersOf(used)) importEntries.set(specifier, linkRelativeURL(container.served, copy.path));
				}
				continue;
			}
			if (!rewritable(used)) continue;
			(used.fromDocument && kind === "js" ? fetched : replacements).set(used.written, urlsOf(used, container, copy)[0]);
			verify.set(used.written, copy.bytes);
			if (copy.changed) dropIntegrity.add(used.written);
		}
		if (replacements.size === 0 && fetched.size === 0 && importEntries.size === 0) continue;
		const text = kind === "js" ? rewriteScript(original, replacements, fetched) : rewriteReferences(original, kind, replacements, dropIntegrity, verify, importEntries);
		if (text !== original) rewrites.set(container, Buffer.from(text, "utf8"));
	}

	// Room for what is written: the copies uploaded, and the files rewritten.
	await ensureSnapshotRoom(input.snapshotDir, [...written.values(), ...rewrites.values()].reduce((sum, content) => sum + content.length, 0));
	const snapshots: ShareSnapshot[] = [];
	let bytes = 0;
	const write = async (content: Buffer, fingerprint: string): Promise<ShareSnapshot> => {
		const target = path.join(input.snapshotDir, randomUUID());
		try {
			await fs.writeFile(target, content, { flag: "wx", mode: 0o600 });
		} catch (error) {
			// A write that failed part way leaves nothing behind.
			await fs.rm(target, { force: true }).catch(() => undefined);
			throw error;
		}
		const snapshot = { path: target, size: content.length, sha256: createHash("sha256").update(content).digest("hex"), fingerprint };
		snapshots.push(snapshot);
		bytes += content.length;
		return snapshot;
	};
	try {
		const uploaded: PageFileSnapshot[] = [];
		for (const [copy, content] of written) uploaded.push({ path: copy.path, sourceUrl: copy.url.href, snapshot: await write(content, "") });
		const rewritten = new Map<LibraryContainer, ShareSnapshot>();
		for (const [container, content] of rewrites) rewritten.set(container, await write(content, container.snapshot.fingerprint));

		const hosts = [...new Set([...written.keys()].map((copy) => copy.url.hostname))].sort();
		return {
			page: rewritten.get(input.page) ?? input.page.snapshot,
			files: [
				...input.files.map((used, index) => ({ path: used.path, snapshot: rewritten.get(fileContainers[index]) ?? used.snapshot })),
				...uploaded,
			],
			skipped,
			copied: { count: written.size, hosts, files: [...written.keys()].slice(0, listed).map((copy) => copy.url.href) },
			snapshots,
			bytes,
		};
	} catch (error) {
		for (const snapshot of snapshots) await fs.rm(snapshot.path, { force: true }).catch(() => undefined);
		throw error;
	}
}

/** What an included file is read as, by where the link serves it. */
function scannedKindOf(served: string): "html" | "css" | "js" | null {
	const extension = path.posix.extname(served).toLowerCase();
	if (extension === ".html" || extension === ".htm") return "html";
	if (extension === ".css") return "css";
	if (extension === ".js" || extension === ".mjs") return "js";
	return null;
}
