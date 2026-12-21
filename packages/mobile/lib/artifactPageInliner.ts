import { resolveArtifactAssetPath } from "./artifacts";

/**
 * Makes an HTML artifact self-contained, the way `ao render` does for a render
 * page (backend/internal/cli/render_images.go): the files it links beside it
 * in the artifact folder are read through the authenticated API and written
 * into the page. The page itself comes from the artifact-files route, with
 * AO's theme bootstrap already in it, as the desktop frames it.
 *
 * The daemon serves an artifact page in a CSP sandbox, so it has an opaque
 * origin, and Android's WebView then sends no `SameSite=Lax` preview cookie
 * with the page's own requests: its images, stylesheets and scripts all fail.
 * And on any platform, an image the agent named by its absolute path on the
 * machine never loads from a URL. A page loaded from the phone, with everything
 * it links beside it, needs no cookie and has no origin to reach the daemon from.
 *
 * Its images and media are written in as `data:` URIs only on a gallery card,
 * where they are small. The viewer's page keeps them as files on the phone
 * (artifactPageFolder.ts): written in, a page of screenshots and a video was
 * tens of megabytes of text, copied several times over on its way into the
 * web view, and the app ran out of memory and closed.
 */

/** Reads one file of the artifact folder, by its folder-relative path. */
export type ArtifactAssetLoader = {
	/** The file as text, for a stylesheet or script. Undefined when it cannot be read. */
	text(path: string): Promise<string | undefined>;
	/**
	 * The file as the page will load it, with its size in bytes: a `data:` URI
	 * written into the page, or (`local`) the name of a copy kept beside the
	 * page on the phone, which the page loads by itself. One over `maxBytes`
	 * comes back with an empty URI and its size, without being read.
	 */
	asset(path: string, maxBytes: number): Promise<LoadedAsset | undefined>;
};

export type LoadedAsset = {
	uri: string;
	bytes: number;
	/** A copy on the phone the page loads by itself: it counts once, however often the page links it. */
	local?: boolean;
};

/** How much of the files a page links may be written into it. */
export type InlineLimits = {
	/** Names the limits in a cache key: one page inlined under two limits is two pages. */
	name: string;
	/** A linked file over this stays as written. */
	imageBytes: number;
	/**
	 * The page and what it takes in stay under this: its text, a `data:` URI
	 * at every place it is written, and a local copy once.
	 */
	pageBytes: number;
};

/**
 * A page drawn small on a gallery card, where a dozen may load at once: small
 * images (icons, logos, charts) come along, a full-size screenshot does not.
 * They are written into the page as `data:` URIs, so the page is held as text.
 */
export const CARD_PAGE_LIMITS: InlineLimits = { name: "card", imageBytes: 300 << 10, pageBytes: 2 << 20 };

/**
 * A page read in full, in the viewer: the files it links are kept beside it on
 * the phone (artifactPageFolder.ts) and never held as text, so a screenshot or
 * a video is downloaded by the platform and loaded by the page itself. The page
 * takes in less than the artifact cache keeps, so building it never evicts its
 * own files.
 */
export const LOCAL_PAGE_LIMITS: InlineLimits = { name: "local", imageBytes: 100 << 20, pageBytes: 150 << 20 };

export type InlinedPage = {
	html: string;
	/** References that stayed as written: missing, too large, or over the page budget. */
	skipped: string[];
};

const STYLESHEET = /<link\b[^>]*\brel\s*=\s*["']?stylesheet["']?[^>]*>/gi;
const SCRIPT = /<script\b([^>]*?)\bsrc\s*=\s*(["'])(.*?)\2([^>]*)>\s*<\/script\s*>/gi;
const IMAGE_ATTRIBUTE = /(<(?:img|source|input|video)\b[^>]*?\b(?:src|poster)\s*=\s*)(["'])(.*?)\2/gi;
const SRCSET = /\s\bsrcset\s*=\s*(["'])[^"']*\1/gi;
const CSS_URL = /url\(\s*(["']?)([^"')]+?)\1\s*\)/gi;
const HREF = /\bhref\s*=\s*(["'])(.*?)\1/i;
const STYLE_BLOCK = /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi;
const STYLE_ATTRIBUTE = /(\sstyle\s*=\s*)(["'])(.*?)\2/gi;
// Every script element, inline or linked, set aside while the markup passes run.
const SCRIPT_ELEMENT = /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi;
const SCRIPT_MARK = "\u0000ao-script\u0000";
const SCRIPT_MARKER = /\u0000ao-script\u0000(\d+)\u0000ao-script\u0000/g;
const MAX_PARALLEL_LOADS = 4;

/**
 * A reference to a file of the artifact folder: relative to the file it is in,
 * or (as agents often write them, and as `ao render` accepts) an absolute
 * path into this session's artifact folder on the machine.
 */
export function resolveArtifactReference(fromPath: string, ref: string, sessionId: string): string | undefined {
	const trimmed = ref.trim().replace(/\\/g, "/");
	if (trimmed.startsWith("/") && !trimmed.startsWith("//") || /^[a-z]:\//i.test(trimmed)) {
		const marker = `/artifacts/${sessionId}/`;
		const at = trimmed.lastIndexOf(marker);
		return at < 0 ? undefined : resolveArtifactAssetPath("", trimmed.slice(at + marker.length));
	}
	return resolveArtifactAssetPath(fromPath, ref);
}

export async function inlineArtifactPage(html: string, pagePath: string, load: ArtifactAssetLoader, sessionId: string, limits: InlineLimits): Promise<InlinedPage> {
	const skipped: string[] = [];
	let budget = limits.pageBytes - html.length;
	// Loads run side by side, a few at a time, so a page of large images is
	// not all in memory at once. One file is loaded once, however often linked.
	const run = pool(MAX_PARALLEL_LOADS);
	const loads = new Map<string, Promise<LoadedAsset | undefined>>();

	const loadFile = (path: string, ref: string): Promise<LoadedAsset | undefined> => {
		const known = loads.get(path);
		if (known) return known;
		const pending = run(async () => {
			const loaded = await load.asset(path, Math.min(limits.imageBytes, budget));
			if (!loaded || loaded.uri === "" || loaded.bytes > limits.imageBytes || (loaded.local && loaded.bytes > budget)) {
				skipped.push(ref);
				return undefined;
			}
			if (loaded.local) budget -= loaded.bytes;
			return loaded;
		});
		loads.set(path, pending);
		return pending;
	};

	// A data: URI is written out in full at every place the page links its
	// file, so each place counts: a logo on every card of a page is that many
	// copies of it in the page.
	const image = async (fromPath: string, ref: string): Promise<string | undefined> => {
		const path = resolveArtifactReference(fromPath, ref, sessionId);
		if (!path) return undefined;
		const loaded = await loadFile(path, ref);
		if (!loaded) return undefined;
		if (!loaded.local) {
			if (loaded.uri.length > budget) {
				skipped.push(ref);
				return undefined;
			}
			budget -= loaded.uri.length;
		}
		return loaded.uri;
	};

	// url(...) in CSS, resolved against the file the CSS came from.
	const inlineCssUrls = (css: string, fromPath: string) => replaceAsync(css, CSS_URL, async (match, _quote: string, ref: string) => {
		const uri = await image(fromPath, ref);
		// Unquoted: a base64 data URI or a local copy's name has no quote, space or parenthesis, and a
		// quote would end a double-quoted style attribute early.
		return uri ? `url(${uri})` : match;
	});

	const text = (ref: string): Promise<{ path: string; body: string } | undefined> => run(async () => {
		const path = resolveArtifactReference(pagePath, ref, sessionId);
		if (!path) return undefined;
		const body = await load.text(path);
		if (body === undefined || body.length > budget) {
			skipped.push(ref);
			return undefined;
		}
		budget -= body.length;
		return { path, body };
	});

	// Scripts are set aside while the markup passes run, so code that mentions
	// `src=` or `srcset` (a template string, a variable) is never rewritten.
	const scripts: string[] = [];
	let page = html.replace(SCRIPT_ELEMENT, (element) => `${SCRIPT_MARK}${scripts.push(element) - 1}${SCRIPT_MARK}`);
	// The page's own CSS, against the page's folder.
	page = await replaceAsync(page, STYLE_BLOCK, async (_match, open: string, css: string, close: string) => `${open}${await inlineCssUrls(css, pagePath)}${close}`);
	page = await replaceAsync(page, STYLE_ATTRIBUTE, async (_match, prefix: string, quote: string, css: string) => `${prefix}${quote}${await inlineCssUrls(css, pagePath)}${quote}`);
	page = await replaceAsync(page, IMAGE_ATTRIBUTE, async (match, prefix: string, quote: string, ref: string) => {
		const uri = await image(pagePath, ref);
		return uri ? `${prefix}${quote}${uri}${quote}` : match;
	});
	// A srcset beside an inlined src would still name files the page cannot load.
	page = page.replace(SRCSET, "");
	// Linked stylesheets, whose url(...) resolve against their own file.
	page = await replaceAsync(page, STYLESHEET, async (tag) => {
		const ref = HREF.exec(tag)?.[2];
		const sheet = ref ? await text(ref) : undefined;
		if (!sheet) return tag;
		return `<style>${escapeClosingTag(await inlineCssUrls(sheet.body, sheet.path), "style")}</style>`;
	});
	page = page.replace(SCRIPT_MARKER, (_marker, index: string) => scripts[Number(index)] ?? "");
	page = await replaceAsync(page, SCRIPT, async (tag, before: string, _quote: string, ref: string, after: string) => {
		const script = await text(ref);
		if (!script) return tag;
		return `<script${before}${after}>${escapeClosingTag(script.body, "script")}</script>`;
	});
	return { html: page, skipped };
}

/** Keeps inlined text from closing the element it now sits in. */
function escapeClosingTag(body: string, tag: "style" | "script"): string {
	return body.replace(new RegExp(`</${tag}`, "gi"), `<\\/${tag}`);
}

/** Replaces every match, starting all the replacements at once. */
async function replaceAsync(input: string, pattern: RegExp, replace: (match: string, ...groups: string[]) => Promise<string>): Promise<string> {
	const matches = [...input.matchAll(pattern)];
	if (!matches.length) return input;
	const replacements = await Promise.all(matches.map((match) => replace(match[0], ...(match.slice(1) as string[]))));
	let out = "";
	let last = 0;
	matches.forEach((match, index) => {
		out += input.slice(last, match.index) + replacements[index];
		last = (match.index ?? 0) + match[0].length;
	});
	return out + input.slice(last);
}

/** Runs tasks with at most `size` at a time. */
function pool(size: number): <T>(task: () => Promise<T>) => Promise<T> {
	let active = 0;
	const waiting: Array<() => void> = [];
	return async (task) => {
		if (active >= size) await new Promise<void>((resume) => waiting.push(resume));
		active += 1;
		try {
			return await task();
		} finally {
			active -= 1;
			waiting.shift()?.();
		}
	};
}
