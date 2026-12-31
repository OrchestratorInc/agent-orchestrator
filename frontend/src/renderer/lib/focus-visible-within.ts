/**
 * Puts `data-focus-visible-within` on every ancestor of the element that has
 * keyboard focus (`:focus-visible`), up to but not including <body>.
 *
 * CSS then writes "a control inside X has keyboard focus" as
 * `X[data-focus-visible-within] …` instead of `X:has(:focus-visible) …`. The
 * two match the same elements: only the focused element can match
 * `:focus-visible`, so X has a focus-visible descendant exactly when it is an
 * ancestor of that element. The `:has()` form made Chromium re-check every
 * sidebar row and group on each DOM change anywhere in the app, about half the
 * style recalc of every streamed chat line. This runs only when focus moves.
 */

export const FOCUS_VISIBLE_WITHIN = "data-focus-visible-within";

let focused: Element | null = null;
let marked: Element[] = [];
let watch: ReturnType<typeof setTimeout> | undefined;
let observer: MutationObserver | undefined;

function keyboardFocused(doc: Document): Element | null {
	const active = doc.activeElement;
	if (!active || !active.isConnected || active === doc.body || active === doc.documentElement) return null;
	try {
		return active.matches(":focus-visible") ? active : null;
	} catch {
		return null;
	}
}

function clear(): void {
	for (const element of marked) element.removeAttribute(FOCUS_VISIBLE_WITHIN);
	marked = [];
	focused = null;
	stopWatching();
}

function stopWatching(): void {
	if (watch !== undefined) {
		clearTimeout(watch);
		watch = undefined;
	}
	if (observer !== undefined) {
		observer.disconnect();
		observer = undefined;
	}
}

/** An editor redraws what gets an attribute inside it, and would drop the focused control. */
const markedFrom = (element: Element): Element => element.closest('[contenteditable="true"]') ?? element;

/** Brings the attributes in line with where keyboard focus is now. */
export function syncFocusVisibleWithin(doc: Document = document): void {
	const next = keyboardFocused(doc);
	const from = next && markedFrom(next);
	// Same element under the same parent: nothing to change.
	if (next && next === focused && from?.parentElement === marked[0]) return;
	stopWatching();
	const wanted: Element[] = [];
	for (let element = from?.parentElement; element && element !== doc.body && element !== doc.documentElement; element = element.parentElement) wanted.push(element);
	// Ancestors both foci share keep their mark: re-marking the app shell restyles the whole window.
	const kept = new Set(wanted);
	for (const element of marked) if (!kept.has(element)) element.removeAttribute(FOCUS_VISIBLE_WITHIN);
	const had = new Set(marked);
	for (const element of wanted) if (!had.has(element)) element.setAttribute(FOCUS_VISIBLE_WITHIN, "");
	marked = wanted;
	focused = next;
	if (!next || !from) return;
	if (typeof MutationObserver !== "undefined") {
		observer = new MutationObserver(() => {
			if (!focused || !focused.isConnected || markedFrom(focused).parentElement !== marked[0]) syncFocusVisibleWithin(doc);
		});
		for (const element of marked) observer.observe(element, { childList: true });
		if (from !== next) observer.observe(from, { childList: true, subtree: true });
		const rootParent = marked[marked.length - 1]?.parentElement ?? from.parentElement;
		if (rootParent) observer.observe(rootParent, { childList: true });
	}
	watch = setTimeout(() => {
		watch = undefined;
		syncFocusVisibleWithin(doc);
	}, 200);
}

/**
 * `data-keyboard-focus` is on the element a key press moved focus to; CSS draws
 * the focus ring only there. `:focus-visible` cannot stand in for it: Chromium
 * also matches it when a script moves focus after a click, as a menu does to
 * the item under the pointer.
 */
export const KEYBOARD_FOCUS = "data-keyboard-focus";

let keyboard = false;
let ringed: Element | null = null;

function ring(element: Element | null): void {
	if (element === ringed) return;
	ringed?.removeAttribute(KEYBOARD_FOCUS);
	ringed = element;
	ringed?.setAttribute(KEYBOARD_FOCUS, "");
}

let installed = false;

export function installFocusVisibleWithin(doc: Document = document): void {
	if (installed) return;
	installed = true;
	doc.addEventListener("keydown", (event) => {
		if (!event.metaKey && !event.ctrlKey && !event.altKey) keyboard = true;
	}, true);
	doc.addEventListener("pointerdown", () => {
		keyboard = false;
		ring(null);
	}, true);
	// A menu focuses the item under a moving pointer; a still pointer also gets this event when content moves under it.
	doc.addEventListener("pointermove", (event) => {
		if (event.movementX || event.movementY) keyboard = false;
	}, true);
	doc.addEventListener("focusin", (event) => ring(keyboard && event.target instanceof Element ? event.target : null), true);
	const sync = () => syncFocusVisibleWithin(doc);
	const syncAsync = () => queueMicrotask(sync);
	doc.addEventListener("focusin", sync, true);
	// Focus leaving to nothing fires only focusout, and activeElement settles after it.
	doc.addEventListener("focusout", syncAsync, true);
	// A key press can turn a mouse-focused control focus-visible without moving focus.
	doc.addEventListener("keydown", sync, true);
	doc.addEventListener("pointerdown", syncAsync, true);
	doc.addEventListener("visibilitychange", sync);
	doc.defaultView?.addEventListener("blur", sync);
	sync();
}

/** Test-only: forget the installed listeners' state. */
export function resetFocusVisibleWithinForTests(): void {
	clear();
	ring(null);
	keyboard = false;
	installed = false;
}
