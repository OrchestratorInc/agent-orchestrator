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
let watch: ReturnType<typeof setInterval> | undefined;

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
	if (watch !== undefined) {
		clearInterval(watch);
		watch = undefined;
	}
}

/** Brings the attributes in line with where keyboard focus is now. */
export function syncFocusVisibleWithin(doc: Document = document): void {
	const next = keyboardFocused(doc);
	// Same element under the same parent: nothing to change.
	if (next && next === focused && next.parentElement === marked[0]) return;
	clear();
	if (!next) return;
	focused = next;
	const body = doc.body;
	for (let element = next.parentElement; element && element !== body && element !== doc.documentElement; element = element.parentElement) {
		element.setAttribute(FOCUS_VISIBLE_WITHIN, "");
		marked.push(element);
	}
	// A focused element that is removed or moved fires no focus event, but
	// :has() would let go of its old ancestors at once. Check while one is marked.
	watch = setInterval(() => syncFocusVisibleWithin(doc), 200);
}

let installed = false;

export function installFocusVisibleWithin(doc: Document = document): void {
	if (installed) return;
	installed = true;
	const sync = () => syncFocusVisibleWithin(doc);
	doc.addEventListener("focusin", sync, true);
	// Focus leaving to nothing fires only focusout, and activeElement settles after it.
	doc.addEventListener("focusout", () => queueMicrotask(sync), true);
	// A key press can turn a mouse-focused control focus-visible without moving focus.
	doc.addEventListener("keydown", sync, true);
	sync();
}

/** Test-only: forget the installed listeners' state. */
export function resetFocusVisibleWithinForTests(): void {
	clear();
	installed = false;
}
