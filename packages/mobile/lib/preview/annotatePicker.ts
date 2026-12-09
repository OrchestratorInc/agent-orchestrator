import type { BrowserAnnotationComputedStyle, BrowserAnnotationContext } from "../../../shared/browser/browser-annotations";

/** Tags the picker's messages so the screen ignores anything else the page posts. */
export const ANNOTATE_MESSAGE_TYPE = "ao-annotate";

const MAX_TEXT = 700;
const MAX_LABEL = 180;
const MAX_SELECTOR = 500;
const MAX_URL = 2_000;
const MAX_CLASSES = 8;
const STYLE_KEYS: Array<keyof BrowserAnnotationComputedStyle> = [
	"display", "position", "color", "backgroundColor", "fontFamily", "fontSize", "fontWeight", "opacity",
	"borderColor", "borderWidth", "borderRadius", "padding", "margin", "width", "height",
	"flexDirection", "alignItems", "justifyContent", "columnGap", "rowGap",
];

/**
 * Comment mode for the app preview's web view: the phone's counterpart of the
 * desktop's annotate preload. Installed on every page the web view loads, it
 * stays off until the screen turns it on with `annotateModeScript`. While on, a
 * tap picks the element under the finger instead of pressing it: the page's own
 * handlers never see it, the element is outlined, and its context (in the
 * desktop's `BrowserAnnotationContext` shape) is posted to the screen. A drag
 * still scrolls.
 *
 * Plain JavaScript in a string, not a function's source: Hermes compiles the
 * app's code to bytecode and keeps no source to inject.
 */
export const ANNOTATE_PICKER_SCRIPT = `(function () {
	if (window.__aoAnnotate) return;
	var on = false, accent = "#3b82f6", box = null, start = null;
	var STYLE_KEYS = ${JSON.stringify(STYLE_KEYS)};
	function compact(value, max) {
		var text = String(value || "").replace(/\\s+/g, " ").trim();
		return text.length <= max ? text : text.slice(0, max - 12).trim() + " [truncated]";
	}
	function esc(value) {
		return window.CSS && CSS.escape ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, "\\\\$&");
	}
	function nth(el) {
		var i = 1, s = el.previousElementSibling;
		while (s) { if (s.tagName === el.tagName) i++; s = s.previousElementSibling; }
		return i;
	}
	function twin(el) {
		var s = el.previousElementSibling;
		while (s) { if (s.tagName === el.tagName) return true; s = s.previousElementSibling; }
		s = el.nextElementSibling;
		while (s) { if (s.tagName === el.tagName) return true; s = s.nextElementSibling; }
		return false;
	}
	function selector(el) {
		var tag = el.tagName.toLowerCase();
		if (el.id) return tag + "#" + esc(el.id);
		var testId = el.getAttribute("data-testid");
		if (testId) return tag + '[data-testid="' + esc(testId) + '"]';
		var parts = [], cur = el;
		while (cur && cur.nodeType === 1 && parts.length < 6) {
			var name = cur.tagName.toLowerCase();
			if (name === "html") break;
			var part = name, classes = Array.prototype.slice.call(cur.classList, 0, 2);
			if (classes.length) part += "." + classes.map(esc).join(".");
			var index = nth(cur);
			if (index > 1 || twin(cur)) part += ":nth-of-type(" + index + ")";
			parts.unshift(part);
			cur = cur.parentElement;
		}
		return parts.join(" > ") || tag;
	}
	function ariaName(el) {
		var label = compact(el.getAttribute("aria-label"), ${MAX_LABEL});
		if (label) return label;
		var ids = el.getAttribute("aria-labelledby");
		if (!ids) return "";
		return compact(ids.split(/\\s+/).map(function (id) { var n = document.getElementById(id); return n ? n.textContent : ""; }).join(" "), ${MAX_LABEL});
	}
	function context(el) {
		var rect = el.getBoundingClientRect(), style = getComputedStyle(el), computed = {};
		STYLE_KEYS.forEach(function (key) { computed[key] = style[key]; });
		var text = compact(el.innerText != null ? el.innerText : el.textContent, ${MAX_TEXT});
		return {
			url: location.href,
			title: document.title || undefined,
			tag: el.tagName.toLowerCase(),
			id: el.id || undefined,
			testId: el.getAttribute("data-testid") || undefined,
			role: el.getAttribute("role") || undefined,
			classes: Array.prototype.slice.call(el.classList, 0, ${MAX_CLASSES}),
			selector: selector(el),
			size: { width: Math.round(rect.width), height: Math.round(rect.height) },
			rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
			visibleText: text || undefined,
			ariaLabel: ariaName(el) || undefined,
			computedStyle: computed
		};
	}
	function outline(el) {
		if (!box) {
			box = document.createElement("div");
			box.setAttribute("aria-hidden", "true");
			box.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;border-radius:4px;box-sizing:border-box;";
		}
		if (!el) { if (box.parentNode) box.parentNode.removeChild(box); return; }
		var r = el.getBoundingClientRect();
		box.style.border = "2px solid " + accent;
		box.style.background = accent + "22";
		box.style.left = r.left + "px"; box.style.top = r.top + "px";
		box.style.width = r.width + "px"; box.style.height = r.height + "px";
		(document.body || document.documentElement).appendChild(box);
	}
	function pick(x, y) {
		var el = document.elementFromPoint(x, y);
		if (!el || el === box) return;
		outline(el);
		window.ReactNativeWebView.postMessage(JSON.stringify({ type: "${ANNOTATE_MESSAGE_TYPE}", context: context(el) }));
	}
	function swallow(event) {
		if (!on) return;
		event.stopPropagation();
		event.stopImmediatePropagation();
	}
	function block(event) {
		if (!on) return;
		swallow(event);
		if (event.cancelable) event.preventDefault();
	}
	// Starting a touch is only swallowed, never cancelled, so the page still scrolls.
	window.addEventListener("touchstart", function (event) {
		if (!on) return;
		var t = event.touches[0];
		start = t ? { x: t.clientX, y: t.clientY } : null;
		swallow(event);
	}, { capture: true, passive: true });
	window.addEventListener("touchend", function (event) {
		if (!on) return;
		var t = event.changedTouches[0], from = start;
		start = null;
		swallow(event);
		if (!t || !from || Math.abs(t.clientX - from.x) > 10 || Math.abs(t.clientY - from.y) > 10) return;
		if (event.cancelable) event.preventDefault();
		pick(t.clientX, t.clientY);
	}, { capture: true, passive: false });
	["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "submit"].forEach(function (type) {
		window.addEventListener(type, block, { capture: true, passive: false });
	});
	window.addEventListener("scroll", function () { if (on) outline(null); }, true);
	window.__aoAnnotate = {
		set: function (enabled, color) {
			on = Boolean(enabled);
			if (typeof color === "string" && /^#[0-9a-fA-F]{6}$/.test(color)) accent = color;
			if (!on) outline(null);
		},
		clear: function () { outline(null); }
	};
})();
true;`;

/** Turns comment mode on or off in the page on screen. `accent` must be a #rrggbb colour. */
export function annotateModeScript(enabled: boolean, accent: string): string {
	return `window.__aoAnnotate && window.__aoAnnotate.set(${enabled ? "true" : "false"}, ${JSON.stringify(accent)}); true;`;
}

/** Removes the outline left on the element last picked. */
export const ANNOTATE_CLEAR_SCRIPT = "window.__aoAnnotate && window.__aoAnnotate.clear(); true;";

/**
 * The element a picker message names, or null for anything else the page posts.
 * The page can post whatever it likes, so the context is rebuilt from known
 * fields with every string bounded rather than trusted as sent.
 */
export function parseAnnotatePick(data: string): BrowserAnnotationContext | null {
	let message: unknown;
	try {
		message = JSON.parse(data);
	} catch {
		return null;
	}
	if (!isRecord(message) || message.type !== ANNOTATE_MESSAGE_TYPE || !isRecord(message.context)) return null;
	const raw = message.context;
	const url = text(raw.url, MAX_URL);
	const tag = text(raw.tag, 40);
	const selector = text(raw.selector, MAX_SELECTOR);
	if (!url || !tag || !selector || !isRecord(raw.size) || !isRecord(raw.rect)) return null;
	const computedStyle: BrowserAnnotationComputedStyle = {};
	if (isRecord(raw.computedStyle)) {
		for (const key of STYLE_KEYS) {
			const value = text(raw.computedStyle[key], 200);
			if (value) computedStyle[key] = value;
		}
	}
	return {
		url,
		title: text(raw.title, MAX_LABEL),
		tag,
		id: text(raw.id, MAX_LABEL),
		testId: text(raw.testId, MAX_LABEL),
		role: text(raw.role, 40),
		classes: Array.isArray(raw.classes) ? raw.classes.slice(0, MAX_CLASSES).map((value) => text(value, 80)).filter((value): value is string => Boolean(value)) : [],
		selector,
		size: { width: num(raw.size.width), height: num(raw.size.height) },
		rect: { x: num(raw.rect.x), y: num(raw.rect.y), width: num(raw.rect.width), height: num(raw.rect.height) },
		visibleText: text(raw.visibleText, MAX_TEXT),
		ariaLabel: text(raw.ariaLabel, MAX_LABEL),
		computedStyle,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): string | undefined {
	return typeof value === "string" && value ? value.slice(0, max) : undefined;
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0;
}
