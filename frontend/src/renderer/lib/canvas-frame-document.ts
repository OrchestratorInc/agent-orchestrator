// A design canvas frame drawn in the app's own page: the frame's HTML,
// parsed without running it and cleaned of anything that runs or navigates,
// in a shadow root sized to the frame. No iframe means no page process that
// re-rasters at every zoom step, so the board pans and zooms like the app.
// Frames are HTML and CSS only: CSS animations, transitions and web fonts
// still work; scripts do not run.
import { DESIGN_PROPS, type DesignStyle } from "./canvas-comments";

/** Elements that run code, embed another page, or change the document; dropped with their contents. */
const DROPPED = new Set(["script", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "base", "meta", "title", "portal", "fencedframe"]);
/** Attributes holding a URL, kept only when the URL cannot run code. */
const URL_ATTRIBUTES = new Set(["href", "src", "poster", "action", "formaction", "xlink:href", "background", "cite", "data", "ping", "manifest"]);
/** Controls that would take keyboard focus from the board. */
const FOCUSABLE = "a[href], area[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable]";
/**
 * The font services' stylesheet endpoints, which serve only @font-face rules:
 * a frame's links to them are loaded into the app's document, where
 * @font-face works. Only these exact paths, never anything else on the host,
 * since a stylesheet there could restyle the app itself.
 */
const FONT_STYLESHEETS: Record<string, RegExp> = {
	"fonts.googleapis.com": /^\/css2?$/,
	"fonts.bunny.net": /^\/css2?$/,
	"api.fontshare.com": /^\/v2\/css$/,
	"rsms.me": /^\/inter\/inter(?:-[a-z]+)?\.css$/,
	"use.typekit.net": /^\/[a-z0-9]+\.css$/,
	"fonts.cdnfonts.com": /^\/css\/[a-z0-9-]+$/,
	"cdn.jsdelivr.net": /^\/npm\/@fontsource(?:-variable)?\/[a-z0-9-]+(?:@[0-9][\w.-]*)?\/[\w-]+\.css$/,
};
/** The 1-based place of an element among its same-tag siblings: `body>main:1>h1:1`, as the comments store it. */
/** The most of an element's text the canvas reads: comments keep this much. */
const MAX_TEXT = 600;
const PATH_STEP = /^([a-z][a-z0-9-]*):([1-9][0-9]*)$/i;

export type FrameDocument = {
	/** The page's `html` element, cleaned, ready to go into a shadow root. */
	root: HTMLElement;
	/** Font stylesheets the page links or imports, for the app's document. */
	fontLinks: string[];
	/** The page's own @font-face rules, for the app's document. */
	fontFaces: string[];
};

/** Whether a URL is one a page may load or link: never one that runs code. */
export function safeUrl(value: string, base: string): string | null {
	const trimmed = value.trim();
	if (trimmed === "" || trimmed.startsWith("#")) return trimmed;
	let url: URL;
	try {
		url = new URL(trimmed, base);
	} catch {
		return null;
	}
	if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "blob:") return url.href;
	// Inline images, fonts and media only: never an HTML or script document.
	if (url.protocol === "data:" && /^data:(image\/(?!svg)|font\/|audio\/|video\/|application\/font)/i.test(trimmed)) return trimmed;
	if (url.protocol === "data:" && /^data:image\/svg\+xml/i.test(trimmed)) return trimmed;
	return null;
}

/**
 * The page's CSS as it reads inside a frame: `:root` is the frame's `html`,
 * viewport units are the frame's (container units of the frame host), and a
 * width or height media query asks the frame's size, not the window's.
 */
export function frameCss(css: string): string {
	// Strings, url()s and comments are kept as written: only the CSS around them is rewritten.
	return css.split(CSS_LITERALS).map((part, index) => (index % 2 === 1 ? part : frameCssCode(part))).join("");
}

/** A string, a url() or a comment in CSS; split() keeps each as an odd part. */
const CSS_LITERALS = /("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|url\(\s*(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[^)]*)\s*\)|\/\*[\s\S]*?(?:\*\/|$))/gi;

/** A pseudo-class, its name possibly written with CSS escapes (`:ho\73 t`). */
const PSEUDO_CLASS = /(?<!:):((?:[\w-]|\\[0-9a-f]{1,6}\s?|\\[^\n0-9a-f])+)/gi;

function unescapeCss(name: string): string {
	return name.replace(/\\([0-9a-f]{1,6})\s?|\\(.)/gi, (_match, hex: string | undefined, char: string | undefined) => (hex ? String.fromCodePoint(Number.parseInt(hex, 16) || 0xfffd) : char!));
}

function frameCssCode(css: string): string {
	return css
		// The frame's host is the board's, not the page's: a page rule on it could
		// move the frame over the board, so `:host` and `:host-context` match nothing.
		.replace(PSEUDO_CLASS, (match, name: string) => (/^host(?:-context)?$/i.test(unescapeCss(name)) ? ":not(*)" : match))
		.replace(/:root\b/g, "html")
		// A length, not part of a name: `.h-100vh` and `#a50vw` stay as written.
		.replace(/(?<![\w.\\-])(-?(?:\d+\.?\d*|\.\d+))(?:d|s|l)?v(h|w|min|max|i|b)\b/g, (_match, number: string, unit: string) => `${number}cq${unit}`)
		.replace(/@media\s+([^{]+)\{/g, (match, prelude: string) => {
			const query = prelude.trim().replace(/^(?:only\s+)?(?:screen|all)\s+and\s+/i, "");
			const features = [...query.matchAll(/\(\s*([a-z-]+)\s*[:<>=)]/gi)].map((feature) => feature[1]!.toLowerCase());
			const sized = features.length > 0 && features.every((feature) => /^(?:(?:min|max)-)?(?:width|height|aspect-ratio)$|^orientation$/.test(feature));
			return sized && !/\b(?:not|print)\b|,/.test(query) ? `@container ${query} {` : match;
		});
}

/** The @font-face blocks in a stylesheet: a shadow root ignores them, so the app's document declares them. */
export function fontFacesOf(css: string): string[] {
	const faces: string[] = [];
	const pattern = /@font-face\s*\{/gi;
	for (let match = pattern.exec(css); match; match = pattern.exec(css)) {
		const end = css.indexOf("}", match.index);
		if (end < 0) break;
		faces.push(css.slice(match.index, end + 1));
		pattern.lastIndex = end + 1;
	}
	return faces;
}

/** What a frame adds to the font families it declares itself (see namespaceFonts). */
const FONT_SUFFIX = / _aof[0-9a-z]+/g;

/** A font family as the page wrote it: without the suffix namespaceFonts gave it. */
export function pageFontFamily(value: string): string {
	return value.replace(FONT_SUFFIX, "");
}

function hashOf(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
	return (hash >>> 0).toString(36);
}

/**
 * A frame's @font-face rules are declared in the app's document, which every
 * frame shares. Each family a frame declares is renamed after what its rules
 * load (`Heading _aof1x2y3z`), here and wherever the frame's CSS names it, so
 * two frames declaring `Heading` from different files never swap fonts, and
 * frames declaring the same files share one declaration.
 */
export function namespaceFonts(faces: string[]): { faces: string[]; rename: (css: string) => string } {
	// Family names match without case; the first spelling is the one kept.
	const byFamily = new Map<string, { name: string; rules: string[] }>();
	for (const face of faces) {
		const family = /font-family\s*:\s*(["']?)([^;"'}]+)\1/i.exec(face)?.[2]?.trim();
		if (!family) continue;
		const entry = byFamily.get(family.toLowerCase()) ?? { name: family, rules: [] };
		entry.rules.push(face);
		byFamily.set(family.toLowerCase(), entry);
	}
	if (byFamily.size === 0) return { faces, rename: (css) => css };
	const names = new Map([...byFamily].map(([family, { name, rules }]) => [family, `${name} _aof${hashOf(rules.join("\n"))}`]));
	// Only a whole family in the list is renamed: `Inter` never matches the
	// start of `Inter Display`, quoted or not.
	const renameList = (list: string) =>
		(list.match(/(?:"[^"]*"|'[^']*'|[^,"'])+/g) ?? []).map((item) => {
			const family = item.trim();
			const quoted = /^(["'])(.*)\1$/.exec(family);
			const renamed = names.get((quoted ? quoted[2]! : family.replace(/\s+/g, " ")).toLowerCase());
			// A callback, so a `$` in the name is never read as a replacement pattern.
			return renamed ? item.replace(family, () => `"${renamed}"`) : item;
		}).join(",");
	const renameValue = (prop: string, value: string) => {
		const important = /\s*!important\s*$/i.exec(value)?.[0] ?? "";
		const body = value.slice(0, value.length - important.length);
		if (/^font-family$/i.test(prop)) return renameList(body) + important;
		// The shorthand lists its families last, after the size (and line height).
		const shorthand = /^((?:[^,]*\s)?(?:[\d.]+(?:px|r?em|%|pt|pc|cm|mm|in|q|ex|ch|v[wh]|vmin|vmax|cq[a-z]+)|(?:xx?x?-)?(?:small|large)|medium|larger|smaller)(?:\s*\/\s*[^\s,]+)?\s+)(\S.*)$/is.exec(body);
		return shorthand ? shorthand[1]! + renameList(shorthand[2]!) + important : value;
	};
	const rename = (css: string) => css.replace(/\b(font(?:-family)?)(\s*:\s*)([^;{}]+)/gi, (_match, prop: string, colon: string, value: string) => prop + colon + renameValue(prop, value));
	return { faces: faces.map(rename), rename };
}

/** Font stylesheets a stylesheet imports. */
function fontImportsOf(css: string, base: string): string[] {
	const links: string[] = [];
	for (const match of css.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?/gi)) {
		const href = safeUrl(match[1]!, base);
		if (href && isFontStylesheet(href)) links.push(href);
	}
	return links;
}

export function isFontStylesheet(href: string): boolean {
	try {
		const url = new URL(href);
		const path = FONT_STYLESHEETS[url.hostname];
		return url.protocol === "https:" && !url.username && !url.password && !url.port && path !== undefined && path.test(url.pathname);
	} catch {
		return false;
	}
}

/**
 * Parses a frame's HTML without running it and cleans it for the app's page:
 * nothing that runs code (scripts, handlers, `javascript:` URLs, embedded
 * pages) and nothing that takes focus; its styles read in the frame's size.
 * Element paths are unchanged for every element kept.
 */
export function buildFrameDocument(html: string, baseUrl: string, doc: Document = document): FrameDocument {
	const parsed = new DOMParser().parseFromString(html, "text/html");
	const fontLinks: string[] = [];
	const fontFaces: string[] = [];
	// The root is cleaned too: querySelectorAll("*") lists only its descendants.
	for (const element of [parsed.documentElement, ...parsed.documentElement.querySelectorAll("*")]) {
		if (!element.isConnected) continue;
		const name = element.localName;
		if (DROPPED.has(name) || (name === "link" && !/\bstylesheet\b/i.test(element.getAttribute("rel") ?? ""))) {
			element.remove();
			continue;
		}
		// SVG animation that rewrites a link's target could make it run code.
		if ((name === "animate" || name === "set") && /href/i.test(element.getAttribute("attributeName") ?? "")) {
			element.remove();
			continue;
		}
		for (const attribute of [...element.attributes]) {
			const attr = attribute.name.toLowerCase();
			if (attr.startsWith("on") || attr === "srcdoc" || attr === "contenteditable" || attr === "autofocus" || attr === "formaction") {
				element.removeAttribute(attribute.name);
			} else if (URL_ATTRIBUTES.has(attr)) {
				const url = safeUrl(attribute.value, baseUrl);
				if (url === null) element.removeAttribute(attribute.name);
				else element.setAttribute(attribute.name, url);
			} else if (attr === "srcset" || attr === "imagesrcset") {
				if (/(?:javascript|vbscript|data:text):/i.test(attribute.value)) element.removeAttribute(attribute.name);
			} else if (attr === "style") {
				element.setAttribute("style", frameCss(attribute.value));
			}
		}
		if (name === "link") {
			const href = element.getAttribute("href");
			if (!href) element.remove();
			else if (isFontStylesheet(href)) fontLinks.push(href);
		} else if (name === "style") {
			const css = element.textContent ?? "";
			fontFaces.push(...fontFacesOf(css));
			fontLinks.push(...fontImportsOf(css, baseUrl));
			element.textContent = frameCss(css);
		}
	}
	// The frame's own font families get names no other frame shares.
	const fonts = namespaceFonts(fontFaces);
	if (fonts.faces !== fontFaces) {
		for (const element of parsed.documentElement.querySelectorAll("style")) element.textContent = fonts.rename(element.textContent ?? "");
		for (const element of [parsed.documentElement, ...parsed.documentElement.querySelectorAll("[style]")]) {
			const style = element.getAttribute("style");
			if (style) element.setAttribute("style", fonts.rename(style));
		}
	}
	// Out of the keyboard's reach; the pointer never reaches a frame (the board owns it).
	for (const element of parsed.documentElement.querySelectorAll(FOCUSABLE)) element.setAttribute("tabindex", "-1");
	const root = doc.importNode(parsed.documentElement, true) as HTMLElement;
	return { root, fontLinks: [...new Set(fontLinks)], fontFaces: [...new Set(fonts.faces)] };
}

const FRAME_HOST_CSS = `:host{all:initial;display:block!important;position:absolute!important;inset:0!important;overflow:clip!important;contain:strict!important;container-type:size!important;z-index:auto!important;transform:none!important;background:#fff}
[data-frame-doc]{position:absolute!important;inset:0!important;overflow:clip!important;display:block!important;margin:0!important;padding:0!important;border:0!important;transform:none!important}
[data-frame-doc][data-loading]{visibility:hidden!important}
[data-frame-doc]>html{display:block;min-height:100%}`;

const declaredFonts = new Set<string>();

/** Declares a frame's fonts in the app's document, once each, and resolves when they have loaded (or failed). */
function declareFonts(frame: FrameDocument, doc: Document): Promise<unknown> {
	const pending: Promise<unknown>[] = [];
	for (const href of frame.fontLinks) {
		const key = `link:${href}`;
		if (declaredFonts.has(key)) continue;
		declaredFonts.add(key);
		const link = doc.createElement("link");
		link.rel = "stylesheet";
		link.href = href;
		link.dataset.canvasFonts = "";
		pending.push(new Promise((resolve) => {
			link.addEventListener("load", resolve, { once: true });
			link.addEventListener("error", resolve, { once: true });
		}));
		doc.head.append(link);
	}
	const faces = frame.fontFaces.filter((face) => !declaredFonts.has(`face:${face}`));
	if (faces.length > 0) {
		for (const face of faces) declaredFonts.add(`face:${face}`);
		const style = doc.createElement("style");
		style.dataset.canvasFonts = "";
		style.textContent = faces.join("\n");
		doc.head.append(style);
	}
	return Promise.all(pending);
}

/** Resolves once the stylesheets a page links have loaded, or after `timeoutMs`. */
function stylesLoaded(root: ParentNode, timeoutMs: number): Promise<void> {
	const links = [...root.querySelectorAll<HTMLLinkElement>("link[rel~=stylesheet]")].filter((link) => !link.sheet);
	const loads = links.map((link) => new Promise((resolve) => {
		link.addEventListener("load", resolve, { once: true });
		link.addEventListener("error", resolve, { once: true });
	}));
	return Promise.race([Promise.all(loads), new Promise((resolve) => setTimeout(resolve, timeoutMs))]).then(() => undefined);
}

/**
 * Draws a frame's HTML in `host`'s shadow root. The new page is built hidden
 * beside the one shown and replaces it once its stylesheets and fonts have
 * loaded, so a rewrite never flashes the frame blank or unstyled. Resolves
 * with false when a later render took over first.
 */
export async function renderFrameDocument(host: HTMLElement, html: string, baseUrl: string): Promise<boolean> {
	const doc = host.ownerDocument;
	const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
	if (!shadow.querySelector("style[data-frame-host]")) {
		const base = doc.createElement("style");
		base.dataset.frameHost = "";
		base.textContent = FRAME_HOST_CSS;
		shadow.prepend(base);
	}
	const token = String(Number(host.dataset.frameRender ?? "0") + 1);
	host.dataset.frameRender = token;
	const frame = buildFrameDocument(html, baseUrl, doc);
	const next = doc.createElement("div");
	next.dataset.frameDoc = "";
	next.dataset.loading = "";
	next.append(frame.root);
	shadow.append(next);
	await Promise.race([Promise.all([declareFonts(frame, doc), stylesLoaded(next, 1500)]), new Promise((resolve) => setTimeout(resolve, 2000))]);
	if (host.dataset.frameRender !== token) {
		next.remove();
		return false;
	}
	for (const old of shadow.querySelectorAll("[data-frame-doc]")) if (old !== next) old.remove();
	delete next.dataset.loading;
	paintCanvasBackground(host, frame.root);
	return true;
}

/**
 * A page's background fills its whole window, even past a short body; a
 * frame's host takes it on: the root's, or else the body's.
 */
function paintCanvasBackground(host: HTMLElement, root: HTMLElement): void {
	const view = host.ownerDocument.defaultView;
	if (!view) return;
	const body = root.querySelector(":scope > body");
	const transparent = (style: CSSStyleDeclaration) => style.backgroundImage === "none" && /^(?:transparent|rgba\(0, 0, 0, 0\))$/.test(style.backgroundColor);
	const rootStyle = view.getComputedStyle(root);
	const source = !transparent(rootStyle) ? rootStyle : body ? view.getComputedStyle(body) : null;
	host.style.background = source && !transparent(source) ? source.background : "";
}

/** The frame's `body` in a host drawn by renderFrameDocument. */
export function frameBody(host: Element): HTMLElement | null {
	return host.shadowRoot?.querySelector<HTMLElement>("[data-frame-doc]:not([data-loading]) > html > body") ?? null;
}

/** An element's comments path from the frame's body: `body>main:1>h1:1`. */
export function framePathOf(element: Element, body: Element): string | null {
	const parts: string[] = [];
	let el: Element | null = element;
	for (; el && el !== body; el = el.parentElement) {
		if (!el.parentElement) return null;
		let n = 1;
		for (let sibling = el.previousElementSibling; sibling; sibling = sibling.previousElementSibling) if (sibling.localName === el.localName) n += 1;
		parts.unshift(`${el.localName}:${n}`);
	}
	return el ? ["body", ...parts].join(">") : null;
}

/** The element at a comments path in a frame, or null. */
export function frameElementAt(body: Element, path: string): HTMLElement | null {
	const steps = path.length <= 2048 ? path.split(">") : [];
	if (steps.shift() !== "body") return null;
	let el: Element | null = body;
	for (const step of steps) {
		const match = PATH_STEP.exec(step);
		if (!match || !el) return null;
		let n = Number(match[2]);
		let found: Element | null = null;
		for (let child: Element | null = el.firstElementChild; child; child = child.nextElementSibling) {
			if (child.localName === match[1]!.toLowerCase() && --n === 0) {
				found = child;
				break;
			}
		}
		el = found;
	}
	return el instanceof HTMLElement || el instanceof SVGElement ? (el as HTMLElement) : null;
}

/** A frame's scale on screen: its host's drawn width over its own. */
function frameScale(host: Element, frameWidth: number): { rect: DOMRect; scale: number } {
	const rect = host.getBoundingClientRect();
	return { rect, scale: frameWidth > 0 && rect.width > 0 ? rect.width / frameWidth : 1 };
}

/**
 * An element as the canvas reads it, in the frame's own pixels: the shape
 * render_bootstrap.js answered with (readPickedElement reads it).
 */
export function describeFrameElement(element: Element, body: Element, host: Element, frameWidth: number): Record<string, unknown> {
	const view = element.ownerDocument.defaultView ?? window;
	const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
	const name = text ? "" : (element.getAttribute("alt") ?? element.getAttribute("aria-label") ?? element.getAttribute("title") ?? "").replace(/\s+/g, " ").trim();
	const computed = view.getComputedStyle(element);
	const style: Record<string, string> = {};
	for (const prop of DESIGN_PROPS) style[prop] = computed.getPropertyValue(prop);
	// The design bar shows, and saves, the family the page names.
	style["font-family"] = pageFontFamily(style["font-family"] ?? "");
	const { rect: hostRect, scale } = frameScale(host, frameWidth);
	const box = element.getBoundingClientRect();
	// Text is editable only when it is read whole: an edit replaces all of it.
	const plainText = element.childElementCount === 0 && text.length <= MAX_TEXT && !/^(?:img|svg|video|canvas|iframe|input|textarea|select)$/.test(element.localName);
	return {
		path: framePathOf(element, body),
		tag: element.localName,
		text: text.slice(0, MAX_TEXT),
		name: name.slice(0, 200),
		rect: { x: (box.left - hostRect.left) / scale, y: (box.top - hostRect.top) / scale, w: box.width / scale, h: box.height / scale },
		style,
		plainText,
	};
}

/**
 * The smallest element at least 8×8 under a point of the frame (its own
 * pixels), not the page itself, as a comment click picks it; or null.
 */
export function frameElementAtPoint(host: HTMLElement, frameWidth: number, x: number, y: number): Element | null {
	const shadow = host.shadowRoot;
	const body = frameBody(host);
	if (!shadow || !body) return null;
	const { rect, scale } = frameScale(host, frameWidth);
	// Frames ignore the pointer (the board owns it), so hit testing lets them take it for a moment.
	const previous = host.style.pointerEvents;
	host.style.pointerEvents = "auto";
	let hits: Element[];
	try {
		hits = shadow.elementsFromPoint(rect.left + x * scale, rect.top + y * scale);
	} finally {
		host.style.pointerEvents = previous;
	}
	// The board's own chips and pins may sit over the frame: the first hit in the page counts.
	const hit = hits.find((el) => body.contains(el)) ?? null;
	const html = body.parentElement;
	for (let el = hit; el && el !== html; el = el.parentElement) {
		if (el === body) return null;
		if (!body.contains(el)) return null;
		const box = el.getBoundingClientRect();
		if (box.width / scale >= 8 && box.height / scale >= 8) return el;
	}
	return null;
}

/** Previews a design edit on one element of a drawn frame: styles inline ("" removes one), text when it holds text alone. */
export function applyFrameDesign(element: HTMLElement, style: DesignStyle, text: string | undefined): void {
	for (const prop of DESIGN_PROPS) {
		const value = style[prop];
		if (typeof value !== "string" || value.length > 200) continue;
		if (value) element.style.setProperty(prop, value);
		else element.style.removeProperty(prop);
	}
	if (typeof text === "string" && text.length <= 5000 && element.childElementCount === 0) element.textContent = text;
}
