// AO Browser Bridge content script. Injected on demand into the session's
// tabs (isolated world) and answers the service worker's DOM requests. Page
// JavaScript cannot see this world, its listeners, or its element refs.

import { chromeApi } from "./chrome-api";
import {
	annotations,
	clickSynthetic,
	elementChecked,
	elementValue,
	fill,
	frameOffset,
	geometry,
	highlight,
	hoverSynthetic,
	pressSynthetic,
	scrollPage,
	selectOption,
	setChecked,
	typeText,
	unhighlight,
	waitFor,
	type WaitKind,
} from "./dom-actions";
import { describeApprovalTarget } from "../shared/browser-approval-describe";
import { pageText } from "../shared/browser-page-text";
import { BridgeError, isRecord } from "./protocol";
import { buildSnapshot, RefRegistry } from "./snapshot";

export type ContentRequest = { aoBridge: 1; op: string; [key: string]: unknown };
export type ContentResponse = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } };

// One id per document: a navigation (or a replaced document) gets a new one,
// so an approval bound to the old document cannot act on the new one.
const documentIds = new WeakMap<Document, string>();
function documentId(document: Document): string {
	let id = documentIds.get(document);
	if (!id) {
		id = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
		documentIds.set(document, id);
	}
	return id;
}

// Focus ids the approval gate checks: Enter goes wherever focus is, so an
// approved Enter must still find the element that was focused when described.
const focusIds = new WeakMap<Element, string>();
function focusIdOf(document: Document, mark: boolean): string {
	const el = document.activeElement;
	if (!el || el === document.body) return "";
	let id = focusIds.get(el);
	if (!id && mark) {
		id = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
		focusIds.set(el, id);
	}
	return id ?? "";
}

// A trusted (CDP) key can land after focus moved, since page script runs
// between any check and Chrome delivering the key. The guard checks the key
// event's own target, which is fixed when it is dispatched, and cancels the
// key there if it is not the approved element.
let pressGuard: { stop: () => void; mismatch: boolean } | undefined;
// A guard only ever covers the one key it was armed for: it stops listening
// once that key has landed (or been held back), and on its own after a short
// time, so a missed disarm can never hold back the page's later keys. A
// recorded mismatch stays until the executor reads it.
const PRESS_GUARD_TTL_MS = 2000;
function armPressGuard(document: Document, expectFocus: string): void {
	pressGuard?.stop();
	const view = document.defaultView;
	if (!view) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const guard = {
		mismatch: false,
		stop: () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			view.removeEventListener("keydown", check, true);
			view.removeEventListener("keypress", check, true);
			view.removeEventListener("keyup", check, true);
		},
	};
	function check(event: Event) {
		const target = event.target instanceof view!.Element ? event.target : null;
		if (!guard.mismatch && target && focusIds.get(target) === expectFocus) {
			// The key reached the approved element: nothing more to guard.
			guard.stop();
			return;
		}
		// A key that went astray is cancelled, and so are the rest of its
		// events (keypress, keyup); the guard ends with its keyup.
		guard.mismatch = true;
		event.preventDefault();
		event.stopImmediatePropagation();
		if (event.type === "keyup") guard.stop();
	}
	view.addEventListener("keydown", check, true);
	view.addEventListener("keypress", check, true);
	view.addEventListener("keyup", check, true);
	timer = setTimeout(guard.stop, PRESS_GUARD_TTL_MS);
	pressGuard = guard;
}

// A trusted release (a drag's drop, a click's up) lands on whatever is under
// the pointer then, and page script can replace the approved target in place
// after any check. The guard checks each release, and for a click each press,
// as it is dispatched. It looks at the topmost element under the pointer, which
// is what the browser delivers to (an overlay over the target counts as
// missing it). For a drag that is all: pointer capture can pin its release to
// the dragged element. A click (presses) must also start at the approved
// element, press, release, and the click itself, so the page cannot capture
// the pointer to another element and have that one clicked. An event that
// misses is cancelled, along with the clicks that would follow it, and once
// one has missed, every later one is cancelled too.
//
// In any other document of the tab (outside), any such event missed it: an
// event that reaches the approved frame never reaches another one. The
// approved frame's guard also records whether a release reached it at all,
// so a release that went to a frame without a guard is still noticed.
//
// The executor arms and disarms a guard while it holds the tab's debugger,
// and only the gesture that armed one (its token) can disarm it. A guard that
// outlives its time stops listening, so a later event is not checked; it
// records a miss, so the gesture still fails. What keeps late events out is
// the executor, which sends nothing after its own shorter window.
//
// It judges only input the browser delivers: trusted events, including those
// it derives (a label's click on its control). A page's own el.click() or
// dispatchEvent is neither the approved input nor something the guard could
// keep the page from sending at any other time, so it is let through.
type ReleaseGuard = { token: string; stop: () => void; mismatch: boolean; released: boolean };
// Tests stand in for the browser here: jsdom marks no event trusted.
export const inputEvents = { trusted: (event: Event) => event.isTrusted };
let releaseGuard: ReleaseGuard | undefined;
// The topmost element at (x, y), followed into open shadow roots, where
// snapshot refs can live: the document's own hit test stops at the host.
// Anything inside skip (a drag's source, which drag UIs often keep under the
// pointer) is looked through.
function hitAt(document: Document, x: number, y: number, skip?: Element): Element | null {
	const topmost = (root: Document | ShadowRoot) =>
		skip ? ((root.elementsFromPoint?.(x, y) ?? []).find((element) => !within(skip, element)) ?? null) : (root.elementFromPoint?.(x, y) ?? null);
	let hit = topmost(document);
	for (let root = hit?.shadowRoot; hit && root; root = hit.shadowRoot) {
		const inner = topmost(root);
		if (!inner || inner === hit) break;
		hit = inner;
	}
	return hit;
}
// Whether an element is the target or inside it, counting an element inside a
// shadow root as inside its host (contains() stops at shadow boundaries).
function within(target: Element, element: Element | null): boolean {
	for (let node = element; node; ) {
		if (target.contains(node)) return true;
		const root = node.getRootNode();
		node = "host" in root ? (root as ShadowRoot).host : null;
	}
	return false;
}
// Longer than the executor's own window for a guarded gesture.
const RELEASE_GUARD_TTL_MS = 10_000;
const RELEASE_EVENTS = ["pointerup", "mouseup", "drop"];
const PRESS_EVENTS = ["pointerdown", "mousedown"];
const AFTER_RELEASE_EVENTS = ["click", "auxclick", "dblclick"];
function armReleaseGuard(document: Document, target: Element | null, presses: boolean, source?: Element): string {
	releaseGuard?.stop();
	const token = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
	const view = document.defaultView;
	const checked = presses ? [...RELEASE_EVENTS, ...PRESS_EVENTS, ...AFTER_RELEASE_EVENTS] : RELEASE_EVENTS;
	const types = [...new Set([...checked, ...AFTER_RELEASE_EVENTS])];
	let timer: ReturnType<typeof setTimeout> | undefined;
	const guard: ReleaseGuard = {
		token,
		mismatch: false,
		released: false,
		stop: () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			for (const type of types) view?.removeEventListener(type, check, true);
		},
	};
	function check(event: Event) {
		if (!inputEvents.trusted(event)) return;
		if (checked.includes(event.type)) {
			if (!guard.mismatch && target) {
				const { clientX, clientY } = event as MouseEvent;
				// Where the event starts, through shadow roots it was retargeted out of.
				const origin = event.composedPath()[0] ?? event.target;
				// A label's click activates its control with a click of its own,
				// which starts at the control and carries no pointer position.
				const control = event.type === "click" && target.tagName === "LABEL" ? (target as HTMLLabelElement).control : null;
				if (control && origin instanceof Element && within(control, origin)) return;
				// A control's labels stand in for it: a hidden checkbox is pressed
				// through the styled label over it.
				const labels = "labels" in target ? [...((target as HTMLInputElement).labels ?? [])] : [];
				const approved = (element: Element | null) => within(target, element) || labels.some((label) => within(label, element));
				const reached = !presses || (origin instanceof Element && approved(origin));
				if (reached && approved(hitAt(document, clientX, clientY, source))) {
					if (RELEASE_EVENTS.includes(event.type)) guard.released = true;
					return;
				}
			}
			guard.mismatch = true;
		} else if (!guard.mismatch) {
			return;
		}
		event.preventDefault();
		event.stopImmediatePropagation();
	}
	if (view) {
		for (const type of types) view.addEventListener(type, check, true);
		timer = setTimeout(() => {
			guard.mismatch = true;
			guard.stop();
		}, RELEASE_GUARD_TTL_MS);
	} else {
		// Nothing can be guarded here.
		guard.mismatch = true;
	}
	releaseGuard = guard;
	return token;
}

export function handleContentRequest(document: Document, registry: RefRegistry, request: ContentRequest): unknown | Promise<unknown> {
	const element = () => registry.resolve(String(request.ref ?? ""));
	switch (request.op) {
		case "ping":
			return {
				url: document.location?.href ?? "",
				title: document.title,
				visibility: document.visibilityState,
				documentId: documentId(document),
				focusId: focusIdOf(document, false),
				viewport: { width: document.defaultView?.innerWidth ?? 0, height: document.defaultView?.innerHeight ?? 0 },
				dpr: document.defaultView?.devicePixelRatio ?? 1,
			};
		case "snapshot": {
			const result = buildSnapshot(document, registry, { interactive: request.interactive === true });
			return { snapshot: result.snapshot, refs: result.refs, truncated: result.truncated };
		}
		case "geometry":
			return geometry(element());
		case "focus":
			(element() as HTMLElement).focus?.();
			return { focused: true };
		case "scrollintoview":
			(element() as HTMLElement).scrollIntoView?.({ block: "center", inline: "center" });
			return { scrolled: true };
		case "fill":
			fill(element(), String(request.text ?? ""));
			return { filled: true };
		case "type":
			typeText(element(), String(request.text ?? ""));
			return { typed: true };
		case "select":
			return { value: selectOption(element(), String(request.value ?? "")) };
		case "check":
		case "uncheck":
			return { checked: setChecked(element(), request.op === "check") };
		case "click":
			clickSynthetic(element(), request.clicks === 2 ? 2 : 1);
			return { clicked: true };
		case "hover":
			hoverSynthetic(element());
			return { hovered: true };
		case "arm-press":
			if (request.expectDocument !== documentId(document)) {
				throw new BridgeError(
					"BROWSER_TARGET_CHANGED",
					"The page changed while the action waited for approval, so it no longer acts on what the user approved. Take a new snapshot and try again.",
				);
			}
			armPressGuard(document, String(request.expectFocus ?? ""));
			return { armed: true };
		case "arm-release": {
			if (request.outside === true) return { token: armReleaseGuard(document, null, request.presses === true) };
			if (request.expectDocument !== documentId(document)) {
				throw new BridgeError(
					"BROWSER_TARGET_CHANGED",
					"The page changed while the action waited for approval, so it no longer acts on what the user approved. Take a new snapshot and try again.",
				);
			}
			let target: Element;
			try {
				target = element();
			} catch {
				throw new BridgeError("BROWSER_TARGET_CHANGED", "The element the user approved is no longer on the page. Take a new snapshot and try again.");
			}
			// A drag's source, if it is still on the page.
			let source: Element | undefined;
			try {
				source = typeof request.source === "string" ? registry.resolve(request.source) : undefined;
			} catch {
				source = undefined;
			}
			return { token: armReleaseGuard(document, target, request.presses === true, source) };
		}
		case "disarm-release": {
			// No guard at all: this is a new document, most likely one the release
			// itself navigated to. Another gesture's guard means this one's was
			// replaced while it ran, so it was not guarded throughout.
			if (!releaseGuard) return { mismatch: false, gone: true };
			if (releaseGuard.token !== request.token) return { mismatch: true };
			const { mismatch, released } = releaseGuard;
			releaseGuard.stop();
			releaseGuard = undefined;
			return { mismatch, released };
		}
		case "disarm-press": {
			const mismatch = pressGuard?.mismatch ?? false;
			pressGuard?.stop();
			pressGuard = undefined;
			return { mismatch };
		}
		case "press":
			// An approved press must land on the document and focus approved.
			if (
				(request.expectDocument !== undefined && request.expectDocument !== documentId(document)) ||
				(typeof request.expectFocus === "string" && request.expectFocus !== focusIdOf(document, false))
			) {
				throw new BridgeError(
					"BROWSER_TARGET_CHANGED",
					"Focus moved while the action waited for approval, so Enter would not reach what the user approved. Focus the field again and retry.",
				);
			}
			pressSynthetic(document, String(request.key ?? ""));
			return { pressed: true };
		case "scroll":
			return scrollPage(document, String(request.direction ?? ""), Number(request.amount) || 600, request.ref ? element() : undefined);
		case "get": {
			const property = String(request.property ?? "");
			if (property === "url") return { value: document.location?.href ?? "" };
			if (property === "title") return { value: document.title };
			if (property === "text") return { value: pageText(document, request.ref ? element() : undefined) };
			if (property === "value") return { value: elementValue(element()) };
			if (property === "checked") return { value: elementChecked(element()) };
			throw new BridgeError("INVALID_ARGUMENT", "property must be url, title, text, value, or checked");
		}
		case "wait":
			return waitFor(document, String(request.kind) as WaitKind, String(request.value ?? ""), Math.max(1, Number(request.timeoutMs) || 10_000)).then(
				(satisfied) => ({ satisfied }),
			);
		case "highlight":
			highlight(element());
			return { highlighted: true };
		case "unhighlight":
			unhighlight(document);
			return { highlighted: false };
		case "annotations":
			return { annotations: annotations(document, registry), dpr: document.defaultView?.devicePixelRatio ?? 1 };
		case "frameOffset":
			return frameOffset(element());
		case "describe":
			// The approval gate's read of what an action would act on.
			return {
				facts: request.ref
					? describeApprovalTarget(document, { mode: "element" }, element())
					: describeApprovalTarget(document, { mode: "focused" }),
				viewport: { width: document.defaultView?.innerWidth ?? 0, height: document.defaultView?.innerHeight ?? 0 },
				dpr: document.defaultView?.devicePixelRatio ?? 1,
				documentId: documentId(document),
				// The described document's own address: in a selected frame this is
				// the frame's site, which the approval is scoped to.
				url: document.location?.href ?? "",
				title: document.title,
				...(request.ref ? {} : { focusId: focusIdOf(document, true) }),
			};
		default:
			throw new BridgeError("INVALID_ARGUMENT", `Unknown content operation: ${request.op}`);
	}
}

function toResponse(value: unknown): ContentResponse {
	return { ok: true, value };
}

function toError(error: unknown): ContentResponse {
	if (error instanceof BridgeError) return { ok: false, error: { code: error.code, message: error.message } };
	return { ok: false, error: { code: "BROWSER_COMMAND_FAILED", message: error instanceof Error ? error.message : String(error) } };
}

function install(): void {
	const scope = globalThis as unknown as { __aoBridgeContent?: boolean };
	if (scope.__aoBridgeContent) return;
	scope.__aoBridgeContent = true;
	const registry = new RefRegistry();
	chromeApi().runtime.onMessage.addListener((message, sender, sendResponse) => {
		if (!isRecord(message) || message.aoBridge !== 1) return;
		// Only the extension's own service worker may drive this script.
		if (sender.id !== chromeApi().runtime.id || sender.tab) return;
		try {
			const result = handleContentRequest(document, registry, message as ContentRequest);
			if (result instanceof Promise) {
				result.then((value) => sendResponse(toResponse(value)), (error) => sendResponse(toError(error)));
				return true as unknown as void;
			}
			sendResponse(toResponse(result));
		} catch (error) {
			sendResponse(toError(error));
		}
	});
}

if (typeof document !== "undefined" && (globalThis as { chrome?: { runtime?: unknown } }).chrome?.runtime) install();
