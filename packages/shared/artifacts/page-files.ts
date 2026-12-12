/**
 * Which files a shared HTML page uses, read from its markup, and the path a
 * share link serves each at. The desktop (frontend/src/main/cloud-share-page-files.ts)
 * and the phone use the same rules, so a page links the same files from either.
 * Pure string work: no file access, so it runs in Node and in Hermes alike.
 */

/** Why a reference can't be served beside the page: outside its folder, or a path the share host can't serve. */
export type ServedPathSkip = "outside" | "unservable";

/** A URL the page loads a file from, and whether an SVG <use> names it. */
export interface PageReference {
	url: string;
	svgUse?: true;
}

const encoder = new TextEncoder();

function utf8Length(value: string): number {
	return encoder.encode(value).length;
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

function cssURLs(css: string): string[] {
	return [...css.matchAll(CSS_URL)].map((match) => match[1] ?? match[2] ?? match[3] ?? "").filter(Boolean);
}

/**
 * Every URL the page loads a file from by markup: images (src, srcset, an
 * <svg> <image> or <use>), a <video>'s poster, <audio>, <track>, icons, a
 * legacy background attribute, and url() in its style blocks and style
 * attributes. Scripts are not read, nor are URLs a script builds, nor what an
 * HTML comment holds.
 */
export function pageFileReferences(html: string): PageReference[] {
	const markup = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<([a-z][a-z0-9-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
	const styleReferences: PageReference[] = [];
	const found: PageReference[] = [];
	const push = (...urls: string[]) => found.push(...urls.map((url) => ({ url })));
	for (let match = markup.exec(html); match; match = markup.exec(html)) {
		if (!match[1]) continue;
		const tag = match[1].toLowerCase();
		if (tag === "script" || tag === "style") {
			const close = tag === "script" ? /<\/script\s*>/gi : /<\/style\s*>/gi;
			close.lastIndex = markup.lastIndex;
			const end = close.exec(html);
			if (!end) break;
			if (tag === "style") {
				for (const url of cssURLs(html.slice(markup.lastIndex, end.index))) styleReferences.push({ url });
			}
			markup.lastIndex = close.lastIndex;
			if (tag === "script") continue;
		}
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
				if (/\bicon\b/i.test(attrs.get("rel") ?? "")) add("href");
				break;
		}
		add("background");
		const style = attrs.get("style");
		if (style) push(...cssURLs(style));
	}
	return styleReferences.concat(found);
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/** A base whose first segment marks the page's folder, to see what leaves it. */
const PAGE_BASE = "https://page.invalid/p/";

/**
 * Where the link serves a reference, relative to its root, as the browser asks
 * for it; why it cannot; or null for a reference that loads no file of the
 * page's (a fragment, an external or data URL).
 */
export function servedPath(reference: string): { path: string } | { skip: ServedPathSkip } | null {
	const trimmed = reference.trim();
	if (trimmed === "" || trimmed.startsWith("#") || SCHEME.test(trimmed) || trimmed.startsWith("//")) return null;
	if (trimmed.startsWith("/") || trimmed.startsWith("\\")) return { skip: "outside" };
	let resolved: URL;
	try {
		resolved = new URL(trimmed, PAGE_BASE);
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
	if (served === "" || served === "raw" || utf8Length(served) > 1024) return false;
	if ([...served].some((char) => char < " " || char === "\x7f" || char === "\\")) return false;
	const segments = served.split("/");
	if (segments[0] === "_ao" || segments[0].startsWith("~")) return false;
	return segments.every((segment) => segment !== "" && segment !== "." && segment !== ".." && utf8Length(segment) <= 255);
}
