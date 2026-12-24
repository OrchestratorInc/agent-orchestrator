import { useEffect, useRef } from "react";
import { aoBridge } from "./bridge";

/**
 * Escape for an artifact surface (a full-screen viewer, a preview, an open
 * Find bar), also from inside its framed page. Keys pressed in a framed page
 * never reach this document, so its own Escape listeners cannot see them;
 * while such a surface is open, main reports Escape pressed anywhere in the
 * shell instead.
 */

type Surface = {
	container: () => Element | null;
	onEscape: () => void;
	/** The page keeps this Escape (e.g. focus is in its own text field): nothing is dispatched. */
	leaves?: (page: Element) => boolean;
};

// Open surfaces share one bridge subscription, so one press is dispatched once
// and closes one layer, however many surfaces are nested around the page.
const surfaces = new Set<Surface>();
let unsubscribe: (() => void) | undefined;

/** The framed page that holds focus, whose keys this document never sees. */
function focusedFramedPage(): Element | null {
	const active = document.activeElement;
	return active instanceof HTMLIFrameElement || active?.tagName === "WEBVIEW" ? active : null;
}

function dispatch() {
	const page = focusedFramedPage();
	if (!page) return;
	const holding = Array.from(surfaces).flatMap((surface) => {
		const container = surface.container();
		return container?.contains(page) ? [{ surface, container }] : [];
	});
	if (!holding.length) return;
	const innermost = holding.find((candidate) => holding.every((other) => other === candidate || other.container.contains(candidate.container)));
	if (innermost?.surface.leaves?.(page)) return;
	dispatchedAt.set(page, performance.now());
	// Dispatched on the frame itself, so the topmost layer over the page takes it first.
	const escape = new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true, composed: true });
	if (!page.dispatchEvent(escape)) return;
	// Nobody took it: the innermost surface around the page closes.
	innermost?.surface.onEscape();
}

/** Also true just after main dispatched an Escape on it, so the page's own report is not handled twice. */
export function heldByEscapeSurface(element: Element): boolean {
	return Array.from(surfaces).some((surface) => surface.container()?.contains(element) ?? false) || escapeJustDispatchedOn(element);
}

/** Two reports of one press arrive within this long of each other. */
export const SAME_ESCAPE_MS = 300;
// When main's report of an Escape was last dispatched on each framed page.
const dispatchedAt = new WeakMap<Element, number>();

/** A surface that held it may have closed on main's Escape, before the page's own report of it arrives. */
export function escapeJustDispatchedOn(element: Element): boolean {
	const at = dispatchedAt.get(element);
	return at !== undefined && performance.now() - at < SAME_ESCAPE_MS;
}

function register(surface: Surface): () => void {
	surfaces.add(surface);
	if (surfaces.size === 1) {
		aoBridge.artifactEscape.setArmed(true);
		unsubscribe = aoBridge.artifactEscape.onEscape(dispatch);
	}
	return () => {
		if (!surfaces.delete(surface) || surfaces.size) return;
		unsubscribe?.(); unsubscribe = undefined;
		aoBridge.artifactEscape.setArmed(false);
	};
}

/**
 * While `active`, handles Escape pressed with focus in a framed page inside
 * `container` as if it had been pressed on the frame itself: it is dispatched
 * there, so the topmost layer over the page takes it first. A menu opened over
 * the page while focus stayed in it closes, and the surface stays; with
 * nothing over the page, the surface's own Escape handling runs. Only if none
 * took it is `onEscape` called, and only for the innermost active surface
 * whose container holds the page. If that innermost surface's `leaves` says
 * the page keeps this Escape, nothing is dispatched at all. Escape with focus
 * anywhere else already reaches this document, so it is left to its own
 * listeners.
 */
export function useArtifactFrameEscape(active: boolean, container: () => Element | null, onEscape: () => void, leaves?: (page: Element) => boolean): void {
	const containerRef = useRef(container);
	containerRef.current = container;
	const onEscapeRef = useRef(onEscape);
	onEscapeRef.current = onEscape;
	const leavesRef = useRef(leaves);
	leavesRef.current = leaves;
	useEffect(() => {
		if (!active) return;
		return register({ container: () => containerRef.current(), onEscape: () => onEscapeRef.current(), leaves: (page) => leavesRef.current?.(page) ?? false });
	}, [active]);
}
