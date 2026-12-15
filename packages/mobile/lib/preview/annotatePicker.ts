import { MAX_BROWSER_ANNOTATION_BODY_LENGTH, type BrowserAnnotationComputedStyle, type BrowserAnnotationContext } from "../../../shared/browser/browser-annotations";

export const ANNOTATE_MESSAGE_TYPE = "ao-annotate";

const MAX_TEXT = 700;
const MAX_LABEL = 180;
const MAX_SELECTOR = 500;
const MAX_URL = 2_000;
const MAX_CLASSES = 8;
const MAX_BODY = MAX_BROWSER_ANNOTATION_BODY_LENGTH;
const MARKDOWN_TARGETS = "h1, h2, h3, h4, h5, h6, p, ul, ol, li, blockquote, pre, table, th, td, figure, figcaption, img, hr, details, summary";
const STYLE_KEYS: Array<keyof BrowserAnnotationComputedStyle> = [
	"display", "position", "color", "backgroundColor", "fontFamily", "fontSize", "fontWeight", "opacity",
	"borderColor", "borderWidth", "borderRadius", "padding", "margin", "width", "height",
	"flexDirection", "alignItems", "justifyContent", "columnGap", "rowGap",
];

export type AnnotateTheme = Partial<Record<"background" | "foreground" | "muted" | "mutedForeground" | "border" | "accent" | "accentForeground", string>>;

export type AnnotateMark = { id: string; number: number; url: string; selector: string; body: string };

export type AnnotateState = { enabled: boolean; theme?: AnnotateTheme; marks: AnnotateMark[] };

export type AnnotateAction =
	| { action: "add"; context: BrowserAnnotationContext; body: string }
	| { action: "update"; id: string; body: string }
	| { action: "remove"; id: string }
	| { action: "composing"; open: boolean }
	| { action: "unsupported" };

// Runs in the page's realm, so the page can read drafts and forge messages: the send confirmation is the guard.
export function annotateOverlayScript(token: string): string {
	return String.raw`(function () {
	"use strict";
	if (window.__aoAnnotate) return;
	var apply = Reflect.apply, stringify = JSON.stringify, attachShadow = Element.prototype.attachShadow;
	var bridge = window.ReactNativeWebView;
	var postNative = bridge && bridge.postMessage ? bridge.postMessage.bind(bridge) : null;
	var TOKEN = ${JSON.stringify(token)};
	var STYLE_KEYS = ${JSON.stringify(STYLE_KEYS)};
	var GUTTER = 14, GAP = 10, WIDTH = 320, CONTROL = 32;
	var state = { enabled: false, theme: {}, marks: [] };
	var host = null, root = null, shield = null, selected = null, editing = null, touchStart = null, lastTouchPick = 0;

	function utf8Length(text) {
		return window.TextEncoder ? new TextEncoder().encode(text).length : unescape(encodeURIComponent(text)).length;
	}
	function post(action, fields) {
		var send = postNative || (window.ReactNativeWebView && window.ReactNativeWebView.postMessage.bind(window.ReactNativeWebView));
		if (!send) return;
		send(apply(stringify, JSON, [{ type: "${ANNOTATE_MESSAGE_TYPE}", token: TOKEN, action: action, id: fields.id, body: fields.body, context: fields.context, open: fields.open }]));
	}

	function compact(value, max) {
		var text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
		return text.length <= max ? text : text.slice(0, max - 12).trim() + " [truncated]";
	}
	function esc(value) {
		return window.CSS && CSS.escape ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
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
	function selectorFor(el) {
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
		var label = compact(el.getAttribute("aria-label") || el.getAttribute("alt"), ${MAX_LABEL});
		if (label) return label;
		var ids = el.getAttribute("aria-labelledby");
		if (!ids) return "";
		return compact(ids.split(/\s+/).map(function (id) { var n = document.getElementById(id); return n ? n.textContent : ""; }).join(" "), ${MAX_LABEL});
	}
	function contextFor(el) {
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
			selector: selectorFor(el),
			size: { width: Math.round(rect.width), height: Math.round(rect.height) },
			rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
			visibleText: text || undefined,
			ariaLabel: ariaName(el) || undefined,
			computedStyle: computed
		};
	}
	function hitAt(x, y) {
		var sheet = shield && shield.sheet;
		if (sheet) sheet.disabled = true;
		try { return document.elementFromPoint(x, y); } finally { if (sheet) sheet.disabled = false; }
	}
	function targetAt(x, y) {
		var el = hitAt(x, y);
		if (!el || el === host) return null;
		if (/^(IFRAME|EMBED|OBJECT)$/.test(el.tagName)) return el;
		var picked = (el.closest && (el.closest("button, a, input, textarea, select, [role], img, svg, video, picture, canvas") || (el.closest(".markdown-body") ? el.closest("${MARKDOWN_TARGETS}") : null) || el.closest("[data-testid], [id], [class]"))) || el;
		return picked === document.documentElement || picked === document.body ? null : picked;
	}
	function pageOf(url) {
		var at = String(url).indexOf("#");
		return at < 0 || /^#!?\//.test(String(url).slice(at)) ? String(url) : String(url).slice(0, at);
	}
	function samePage(a, b) {
		return pageOf(a) === pageOf(b);
	}
	function marksHere() {
		return state.marks.filter(function (mark) { return samePage(mark.url, location.href); });
	}
	function resolve(selector) {
		try { return document.querySelector(selector); } catch (e) { return null; }
	}

	function safeColor(value, fallback) {
		return typeof value === "string" && /^[#(),.%\w\s\/-]{1,64}$/.test(value) ? value : fallback;
	}
	function styles() {
		var t = state.theme || {};
		return ":host{all:initial;" +
			"--bg:" + safeColor(t.background, "oklch(0.210 0.002 250)") + ";" +
			"--fg:" + safeColor(t.foreground, "oklch(0.970 0.002 250)") + ";" +
			"--muted:" + safeColor(t.muted, "oklch(0.295 0.002 250)") + ";" +
			"--muted-fg:" + safeColor(t.mutedForeground, "oklch(0.720 0.002 250)") + ";" +
			"--border:" + safeColor(t.border, "oklch(1 0 0 / 10%)") + ";" +
			"--accent:" + safeColor(t.accent, "oklch(0.900 0.002 250)") + ";" +
			"--accent-fg:" + safeColor(t.accentForeground, "oklch(0.210 0.002 250)") + ";" +
			"--radius:8px;--control:" + CONTROL + "px;--pad:8px;--gap:8px;" +
			"font-family:system-ui,-apple-system,sans-serif;color:var(--fg);-webkit-tap-highlight-color:transparent}" +
		".hover{position:fixed;box-sizing:border-box;border:2px solid #4d8dff;border-radius:var(--radius);background:rgba(77,141,255,.10);pointer-events:none;transition:left .2s ease-in-out,top .2s ease-in-out,width .2s ease-in-out,height .2s ease-in-out}" +
		".marker{position:fixed;width:22px;height:22px;box-sizing:border-box;border:2px solid var(--bg);border-radius:50%;background:#74b98a;color:#101512;padding:0;display:flex;align-items:center;justify-content:center;font:600 11px/1 system-ui,-apple-system,sans-serif;font-variant-numeric:tabular-nums;pointer-events:auto;box-shadow:0 2px 8px rgba(0,0,0,.28);cursor:pointer}" +
		".marker::after{content:'';position:absolute;inset:-11px}" +
		".marker.orphan{background:var(--bg);color:var(--fg);border:1.5px dashed #74b98a}" +
		".composer.over{border-color:#e5484d}" +
		".composer{position:fixed;box-sizing:border-box;border:1px solid var(--border);border-radius:16px;background:var(--bg);color:var(--fg);box-shadow:0 8px 28px rgba(0,0,0,.32);pointer-events:auto;padding:var(--pad) 10px;transition:opacity .15s ease-out}" +
		".row{display:flex;min-width:0;align-items:flex-start;gap:var(--gap)}" +
		".note{display:block;box-sizing:border-box;min-width:0;flex:1;resize:none;border:0;background:transparent;color:var(--fg);caret-color:var(--fg);margin:0;padding:6px 0 0;height:" + CONTROL + "px;min-height:" + CONTROL + "px;font:400 16px/20px system-ui,-apple-system,sans-serif;outline:none;overflow-y:hidden;-webkit-appearance:none}" +
		".note::placeholder{color:var(--muted-fg)}" +
		".add{display:inline-flex;align-items:center;justify-content:center;width:var(--control);height:var(--control);flex:0 0 var(--control);border:0;border-radius:var(--radius);background:transparent;color:var(--muted-fg);padding:0;cursor:pointer;transition:background-color .1s ease-out,color .1s ease-out,transform .1s ease-out}" +
		".add:not(:disabled):active{background:var(--muted);color:var(--fg);transform:scale(.96)}" +
		".add:not(:disabled){color:var(--fg)}" +
		".add:disabled{opacity:.5}" +
		".add svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}" +
		"@media(prefers-reduced-motion:reduce){*{transition:none!important}}";
	}
	function ensureOverlay() {
		if (root && host && host.isConnected) return root;
		host = document.createElement("div");
		host.setAttribute("data-ao-annotation-root", "");
		host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none";
		(document.documentElement || document.body).appendChild(host);
		root = apply(attachShadow, host, [{ mode: "closed" }]);
		root.innerHTML = "<style></style><div class='hover' hidden></div><div class='markers'></div><div class='composer-mount'></div>";
		// Frames take their own touches, which never reach these listeners.
		shield = document.createElement("style");
		shield.textContent = "iframe,embed,object{pointer-events:none!important}";
		host.parentNode.insertBefore(shield, host);
		return root;
	}
	function removeOverlay() {
		if (host && host.parentNode) host.parentNode.removeChild(host);
		if (shield && shield.parentNode) shield.parentNode.removeChild(shield);
		host = null; root = null; shield = null;
	}
	// iOS measures rects from the visual viewport but places fixed boxes in the layout one.
	function shift() {
		var vv = window.visualViewport;
		return vv ? { x: window.scrollX - (vv.pageLeft - vv.offsetLeft), y: window.scrollY - (vv.pageTop - vv.offsetTop) } : { x: 0, y: 0 };
	}
	function placeBox(box, rect) {
		var d = shift();
		box.style.left = rect.left + d.x + "px"; box.style.top = rect.top + d.y + "px";
		box.style.width = rect.width + "px"; box.style.height = rect.height + "px";
	}
	function visible() {
		var vv = window.visualViewport;
		var width = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
		return vv ? { top: vv.offsetTop, height: vv.height, width: Math.min(width, vv.width) } : { top: 0, height: window.innerHeight, width: width };
	}
	function render() {
		if (!state.enabled) { removeOverlay(); return; }
		var shadow = ensureOverlay(), sheet = shadow.querySelector("style"), css = styles();
		if (sheet.textContent !== css) sheet.textContent = css;
		var hover = shadow.querySelector(".hover");
		if (selected && selected.isConnected) { hover.hidden = false; placeBox(hover, selected.getBoundingClientRect()); }
		else hover.hidden = true;
		var markers = shadow.querySelector(".markers");
		markers.innerHTML = "";
		var stacks = {}, orphans = 0;
		marksHere().forEach(function (mark) {
			var el = resolve(mark.selector), d = shift();
			var marker = document.createElement("button");
			marker.className = "marker";
			marker.type = "button";
			marker.textContent = String(mark.number);
			marker.setAttribute("aria-label", "Edit comment " + mark.number);
			if (el) {
				var rect = el.getBoundingClientRect();
				var key = Math.round(rect.left) + ":" + Math.round(rect.top);
				var offset = stacks[key] || 0;
				stacks[key] = offset + 1;
				marker.style.left = Math.min(rect.right + d.x - 11 + offset * 16, visible().width - 28) + "px";
				marker.style.top = Math.max(rect.top + d.y - 11, 2) + "px";
			} else {
				el = orphanAnchor(orphans++);
				var spot = el.getBoundingClientRect();
				marker.className = "marker orphan";
				marker.setAttribute("aria-label", "Edit comment " + mark.number + ", its element is gone");
				marker.style.left = spot.left + d.x + "px";
				marker.style.top = spot.top + d.y + "px";
			}
			marker.addEventListener("click", function (event) {
				event.stopPropagation();
				if (!editing) openComposer(el, mark);
			});
			markers.appendChild(marker);
		});
		placeComposer();
	}
	function orphanAnchor(index) {
		return {
			isConnected: false,
			getBoundingClientRect: function () {
				var view = visible(), perRow = Math.max(1, Math.floor((view.width - GUTTER * 2 + 6) / 28));
				var d = shift(), left = GUTTER + (index % perRow) * 28 - d.x, top = view.top + GUTTER + Math.floor(index / perRow) * 28 - d.y;
				return { left: left, top: top, right: left + 22, bottom: top + 22, width: 22, height: 22 };
			}
		};
	}
	function placeComposer() {
		var form = root && root.querySelector(".composer");
		if (!form || !selected) return;
		var view = visible();
		var width = Math.max(0, Math.min(WIDTH, view.width - GUTTER * 2));
		var height = form.getBoundingClientRect().height || 50;
		var rect = selected.getBoundingClientRect(), d = shift();
		var left = Math.min(Math.max(rect.left + d.x, GUTTER), Math.max(GUTTER, view.width - width - GUTTER));
		var bottom = view.top + view.height - GUTTER;
		var below = rect.bottom + d.y + GAP;
		var top = below + height <= bottom ? below : rect.top + d.y - GAP - height;
		top = Math.min(Math.max(top, view.top + GUTTER), bottom - height);
		form.style.width = width + "px";
		form.style.left = left + "px";
		form.style.top = top + "px";
	}

	var ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m-7 7 7-7 7 7"/></svg>';
	function openComposer(el, mark) {
		selected = el;
		editing = { mark: mark || null, context: mark ? null : contextFor(el) };
		render();
		var mount = root.querySelector(".composer-mount");
		mount.innerHTML = "<form class='composer' aria-label='Comment on this element'><div class='row'>" +
			"<textarea class='note' rows='1' maxlength='${MAX_BODY}' aria-label='Comment' placeholder='Add a comment...' enterkeyhint='done'></textarea>" +
			"<button type='submit' class='add' aria-label='" + (mark ? "Save comment" : "Add comment") + "'>" + ARROW + "</button></div></form>";
		var form = mount.querySelector("form"), note = form.querySelector(".note"), add = form.querySelector(".add");
		note.value = mark ? mark.body : "";
		var fits = function () { return utf8Length(note.value) <= ${MAX_BODY}; };
		var sync = function () {
			form.classList.toggle("over", !fits());
			note.setAttribute("aria-invalid", String(!fits()));
			add.disabled = !fits() || (!note.value.trim() && !mark);
			note.style.height = "0px";
			note.style.height = Math.min(Math.max(note.scrollHeight, ${32}), 160) + "px";
			placeComposer();
		};
		["keyup", "keypress", "input", "beforeinput"].forEach(function (type) {
			note.addEventListener(type, function (event) { event.stopPropagation(); });
		});
		note.addEventListener("input", sync);
		note.addEventListener("keydown", function (event) {
			event.stopPropagation();
			if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (fits()) save(note.value); }
			else if (event.key === "Escape") { event.preventDefault(); closeComposer(); }
		});
		form.addEventListener("submit", function (event) { event.preventDefault(); if (fits()) save(note.value); });
		sync();
		post("composing", { open: true });
		note.focus();
	}
	function closeComposer() {
		var wasOpen = Boolean(editing);
		selected = null; editing = null;
		if (root) root.querySelector(".composer-mount").innerHTML = "";
		render();
		if (wasOpen) post("composing", { open: false });
	}
	function save(text) {
		if (!editing) return;
		var body = String(text || "").trim();
		if (editing.mark) {
			if (body) post("update", { id: editing.mark.id, body: body });
			else post("remove", { id: editing.mark.id });
		} else if (body) {
			post("add", { context: editing.context, body: body });
		}
		closeComposer();
	}

	function inOverlay(event) {
		return Boolean(host && event.composedPath && event.composedPath().indexOf(host) >= 0);
	}
	function pickAt(x, y) {
		if (editing) { closeComposer(); return; }
		var el = targetAt(x, y);
		if (el) openComposer(el, null);
	}
	function swallow(event) {
		event.stopPropagation();
		event.stopImmediatePropagation();
	}
	window.addEventListener("touchstart", function (event) {
		if (!state.enabled || inOverlay(event)) return;
		var t = event.touches[0];
		touchStart = t ? { x: t.clientX, y: t.clientY } : null;
		swallow(event);
	}, { capture: true, passive: true });
	window.addEventListener("touchend", function (event) {
		if (!state.enabled || inOverlay(event)) return;
		var t = event.changedTouches[0], from = touchStart;
		touchStart = null;
		swallow(event);
		if (!t || !from || Math.abs(t.clientX - from.x) > 10 || Math.abs(t.clientY - from.y) > 10) return;
		if (event.cancelable) event.preventDefault();
		lastTouchPick = Date.now();
		pickAt(t.clientX, t.clientY);
	}, { capture: true, passive: false });
	window.addEventListener("click", function (event) {
		if (!state.enabled || inOverlay(event)) return;
		swallow(event);
		if (event.cancelable) event.preventDefault();
		if (Date.now() - lastTouchPick > 700) pickAt(event.clientX, event.clientY);
	}, { capture: true, passive: false });
	["pointerdown", "pointerup", "mousedown", "mouseup", "dblclick", "auxclick", "contextmenu", "submit"].forEach(function (type) {
		window.addEventListener(type, function (event) {
			if (!state.enabled || inOverlay(event)) return;
			swallow(event);
			if (event.cancelable) event.preventDefault();
		}, { capture: true, passive: false });
	});
	var reflow = function () { if (state.enabled) render(); };
	window.addEventListener("scroll", reflow, true);
	window.addEventListener("resize", reflow, true);
	if (window.visualViewport) {
		window.visualViewport.addEventListener("resize", reflow);
		window.visualViewport.addEventListener("scroll", reflow);
	}

	Object.defineProperty(window, "__aoAnnotate", {
		value: Object.freeze({
			sync: function (next) {
				var was = state.enabled;
				var html = document.documentElement && document.documentElement.namespaceURI === "http://www.w3.org/1999/xhtml";
				if (next && next.enabled && !html) { post("unsupported", {}); next = { enabled: false }; }
				state = {
					enabled: Boolean(next && next.enabled),
					theme: (next && next.theme) || {},
					marks: Array.isArray(next && next.marks) ? next.marks : []
				};
				if (!state.enabled && was) closeComposer();
				if (!state.enabled) selected = null;
				render();
			}
		})
	});
})();
true;`;
}

// Marks go only to the document they were made on, checked when the script runs.
export function annotateSyncScript(state: AnnotateState, shownURL?: string): string {
	const call = (next: AnnotateState) => `window.__aoAnnotate && window.__aoAnnotate.sync(${JSON.stringify(next)}); true;`;
	if (!state.marks.length) return call(state);
	let shown: URL;
	try {
		shown = new URL(shownURL ?? "");
	} catch {
		return call({ ...state, marks: [] });
	}
	const same = [["origin", shown.origin], ["pathname", shown.pathname], ["search", shown.search]].map(([key, value]) => `location.${key} === ${JSON.stringify(value)}`).join(" && ");
	return `if (${same}) ${call(state)}`;
}

export function parseAnnotateMessage(data: string, token: string): AnnotateAction | null {
	let message: unknown;
	try {
		message = JSON.parse(data);
	} catch {
		return null;
	}
	if (!isRecord(message) || message.type !== ANNOTATE_MESSAGE_TYPE || !token || message.token !== token) return null;
	switch (message.action) {
		case "add": {
			const context = parseContext(message.context);
			const body = text(message.body, MAX_BODY)?.trim();
			return context && body ? { action: "add", context, body } : null;
		}
		case "update": {
			const id = text(message.id, 200);
			const body = text(message.body, MAX_BODY)?.trim();
			return id && body ? { action: "update", id, body } : null;
		}
		case "remove": {
			const id = text(message.id, 200);
			return id ? { action: "remove", id } : null;
		}
		case "composing":
			return typeof message.open === "boolean" ? { action: "composing", open: message.open } : null;
		case "unsupported":
			return { action: "unsupported" };
		default:
			return null;
	}
}

function parseContext(raw: unknown): BrowserAnnotationContext | null {
	if (!isRecord(raw)) return null;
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
