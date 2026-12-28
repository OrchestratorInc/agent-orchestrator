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

const CSS_URL = /url\(\s*(["']?)([^"')]+?)\1\s*\)/gi;
const IMAGE_TAG = /^(?:img|source|input|video)$/;
// `data-src` too: a page's own script may load the image from it.
const IMAGE_ATTRIBUTE = /\b(?:src|poster)$/;
const REMOTE = /^(?:https?:|data:|\/\/)/i;
const RAW_TEXT_TAG = /^(?:script|style|textarea|title)$/;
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

	const styleBlocks: Rewrite[] = [];
	const styleAttributes: Rewrite[] = [];
	const images: Rewrite[] = [];
	const stylesheets: Rewrite[] = [];
	const scripts: Rewrite[] = [];
	for (const tag of startTags(html)) {
		const { name, attributes } = tag;
		const valueOf = (attribute: string) => {
			const found = attributes.find((each) => each.name === attribute);
			return found && html.slice(found.valueStart, found.valueEnd);
		};
		if (name === "script") {
			const src = attributes.find((each) => each.name === "src");
			if (!src || tag.elementEnd === undefined || html.slice(tag.end, tag.textEnd).trim()) continue;
			scripts.push(async () => {
				const script = await text(html.slice(src.valueStart, src.valueEnd));
				if (!script) return undefined;
				const open = html.slice(tag.start, src.start) + html.slice(src.end, tag.end);
				return { start: tag.start, end: tag.elementEnd!, text: `${open}${escapeClosingTag(script.body, "script")}</script>` };
			});
			continue;
		}
		if (name === "link") {
			const ref = /^stylesheet/i.test(valueOf("rel") ?? "") && valueOf("href");
			if (!ref) continue;
			stylesheets.push(async () => {
				const sheet = await text(ref);
				if (!sheet) return undefined;
				return { start: tag.start, end: tag.end, text: `<style>${escapeClosingTag(await inlineCssUrls(sheet.body, sheet.path), "style")}</style>` };
			});
			continue;
		}
		if (name === "style" && tag.textEnd !== undefined) {
			const end = tag.textEnd;
			styleBlocks.push(async () => ({ start: tag.end, end, text: await inlineCssUrls(html.slice(tag.end, end), pagePath) }));
		}
		for (const attribute of attributes) {
			const { start, end, valueStart, valueEnd, quoted } = attribute;
			// An unquoted value is written back in quotes, which its new text may need.
			const write = (value: string): Edit => ({ start: valueStart, end: valueEnd, text: quoted ? value : `"${value.replace(/"/g, "&quot;")}"` });
			if (attribute.name === "style") {
				styleAttributes.push(async () => {
					const css = html.slice(valueStart, valueEnd);
					const inlined = await inlineCssUrls(css, pagePath);
					return inlined === css ? undefined : write(inlined);
				});
			} else if (attribute.name === "srcset") {
				if (srcsetIsRemote(html.slice(valueStart, valueEnd))) continue;
				// A srcset beside an inlined src would still name files the page cannot load.
				images.push(async () => ({ start: /\s/.test(html[start - 1] ?? "") ? start - 1 : start, end, text: "" }));
			} else if (IMAGE_TAG.test(name) && IMAGE_ATTRIBUTE.test(attribute.name)) {
				images.push(async () => {
					const uri = await image(pagePath, html.slice(valueStart, valueEnd));
					return uri ? write(uri) : undefined;
				});
			}
		}
	}
	// In turn, as each takes what it needs from the page's budget.
	const edits: Edit[] = [];
	for (const rewrites of [styleBlocks, styleAttributes, images, stylesheets, scripts]) {
		for (const edit of await Promise.all(rewrites.map((rewrite) => rewrite()))) if (edit) edits.push(edit);
	}
	return { html: applyEdits(html, edits), skipped };
}

/** Whether every file a srcset lists is remote. A comma inside an address, as in a `data:` URI, is part of it. */
function srcsetIsRemote(srcset: string): boolean {
	const address = /[\s,]*([^\s,]\S*)/y;
	let found: RegExpExecArray | null;
	while ((found = address.exec(srcset))) {
		if (!REMOTE.test(found[1]!)) return false;
		if (found[1]!.endsWith(",")) continue;
		const comma = srcset.indexOf(",", address.lastIndex);
		if (comma < 0) return true;
		address.lastIndex = comma;
	}
	return true;
}

/** Text to put in place of the page's own between two offsets. */
type Edit = { start: number; end: number; text: string };
type Rewrite = () => Promise<Edit | undefined>;

/** An attribute with a value, by its offsets in the page. The value's leave out its quotes. */
type Attribute = { name: string; start: number; end: number; valueStart: number; valueEnd: number; quoted: boolean };

type StartTag = {
	name: string;
	start: number;
	end: number;
	attributes: Attribute[];
	/** For an element that holds text rather than markup: where its text and its closing tag end. */
	textEnd?: number;
	elementEnd?: number;
};

/**
 * The page's start tags, read as a browser reads them, so `src=` in a comment,
 * a script or another attribute's value is not taken for a reference. Each
 * character is read once: a page can be megabytes of text.
 */
function* startTags(html: string): Generator<StartTag> {
	const open = /<(?:(!--)|([a-z][^\s/>]*))/gi;
	const part = /[\s/]*(?:(>)|([^\s/>][^\s/>=]*)(\s*=\s*)?)/y;
	const unquoted = /[^\s>]*/y;
	const commentEnd = /--!?>/g;
	let match: RegExpExecArray | null;
	while ((match = open.exec(html))) {
		if (match[1]) {
			commentEnd.lastIndex = match.index + 2;
			if (!commentEnd.exec(html)) return;
			open.lastIndex = commentEnd.lastIndex;
			continue;
		}
		const tag: StartTag = { name: match[2]!.toLowerCase(), start: match.index, end: -1, attributes: [] };
		const names = new Set<string>();
		part.lastIndex = open.lastIndex;
		while (tag.end < 0) {
			const found = part.exec(html);
			if (!found) return;
			if (found[1]) {
				tag.end = part.lastIndex;
				break;
			}
			const name = found[2]!.toLowerCase();
			// A browser keeps the first of a repeated attribute.
			const repeated = names.has(name);
			names.add(name);
			if (!found[3]) continue;
			const equalsEnd = part.lastIndex;
			const quote = html[equalsEnd];
			const quoted = quote === '"' || quote === "'";
			const valueStart = quoted ? equalsEnd + 1 : equalsEnd;
			let valueEnd: number;
			if (quoted) {
				valueEnd = html.indexOf(quote, valueStart);
				if (valueEnd < 0) return;
			} else {
				unquoted.lastIndex = valueStart;
				unquoted.exec(html);
				valueEnd = unquoted.lastIndex;
			}
			const end = quoted ? valueEnd + 1 : valueEnd;
			part.lastIndex = end;
			if (repeated) continue;
			tag.attributes.push({ name, start: equalsEnd - found[3].length - found[2]!.length, end, valueStart, valueEnd, quoted });
		}
		open.lastIndex = tag.end;
		// A self-closed `<style/>` or `<title/>` is an empty one in an SVG.
		if (RAW_TEXT_TAG.test(tag.name) && (tag.name === "script" || html[tag.end - 2] !== "/")) {
			const close = new RegExp(`</${tag.name}(?=[\\s/>])`, "gi");
			close.lastIndex = tag.end;
			const closing = close.exec(html);
			const closingEnd = closing ? html.indexOf(">", close.lastIndex) : -1;
			if (!closing || closingEnd < 0) return;
			tag.textEnd = closing.index;
			tag.elementEnd = open.lastIndex = closingEnd + 1;
		}
		yield tag;
	}
}

function applyEdits(html: string, edits: Edit[]): string {
	let out = "";
	let last = 0;
	for (const edit of edits.sort((a, b) => a.start - b.start)) {
		out += html.slice(last, edit.start) + edit.text;
		last = edit.end;
	}
	return out + html.slice(last);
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
