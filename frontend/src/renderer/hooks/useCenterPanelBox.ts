import { useLayoutEffect, useState } from "react";
import type { ViewportRect } from "./useLiveBrowserViewportRect";

const PANEL_SELECTOR = ".center-panel-surface";
const TOPBAR_SELECTOR = ".workspace-topbar-container";
const OBSERVED_SELECTOR = `${PANEL_SELECTOR}, ${TOPBAR_SELECTOR}`;

/** The panel's rect and corner radius, and how far a top bar laid out along
 * its top edge reaches into it (0 without one). */
export type CenterPanelBox = ViewportRect & { radius: string; topInset: number };

function sameBox(a: CenterPanelBox | null, b: CenterPanelBox | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom && a.radius === b.radius && a.topInset === b.topInset;
}

function recordMayAffectPanels(records: MutationRecord[]): boolean {
	for (const record of records) {
		for (const node of record.addedNodes) {
			if (node.nodeType === 1) {
				const element = node as Element;
				if (element.matches(OBSERVED_SELECTOR) || element.querySelector(OBSERVED_SELECTOR)) return true;
			}
		}
		for (const node of record.removedNodes) {
			if (node.nodeType === 1) {
				const element = node as Element;
				if (element.matches(OBSERVED_SELECTOR) || element.querySelector(OBSERVED_SELECTOR)) return true;
			}
		}
	}
	return false;
}

const listeners = new Set<(box: CenterPanelBox | null) => void>();
let currentBox: CenterPanelBox | null = null;
let stopSharedObserver: (() => void) | undefined;

function publish(next: CenterPanelBox | null): void {
	if (sameBox(currentBox, next)) return;
	currentBox = next;
	for (const listener of listeners) listener(next);
}

function startSharedObserver(): () => void {
	let observed: Element[] = [];
	let syncFrame = 0;
	let measureFrame = 0;
	let cachedRadiusPanel: Element | null = null;
	let cachedRadiusKey = "";
	let cachedRadius = "";
	const measure = () => {
		measureFrame = 0;
		let next: CenterPanelBox | null = null;
		for (const panel of document.querySelectorAll(PANEL_SELECTOR)) {
			const rect = panel.getBoundingClientRect();
			if (rect.width === 0 || rect.height === 0) continue;
			const radiusKey = `${panel.className}|${panel.parentElement?.className ?? ""}`;
			if (panel !== cachedRadiusPanel || radiusKey !== cachedRadiusKey) {
				cachedRadiusPanel = panel;
				cachedRadiusKey = radiusKey;
				cachedRadius = getComputedStyle(panel).borderRadius;
			}
			next = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, radius: cachedRadius, topInset: 0 };
		}
		if (next) {
			for (const bar of document.querySelectorAll(TOPBAR_SELECTOR)) {
				const rect = bar.getBoundingClientRect();
				// Only a bar laid out across the panel's top edge counts.
				if (rect.height === 0 || rect.bottom <= next.top || rect.top >= next.top + (next.bottom - next.top) / 2 || rect.right <= next.left || rect.left >= next.right) continue;
				next.topInset = Math.max(next.topInset, Math.round(rect.bottom - next.top));
			}
		}
		publish(next);
	};
	const scheduleMeasure = () => {
		if (!measureFrame) measureFrame = requestAnimationFrame(measure);
	};
	const resizeObserver = new ResizeObserver(scheduleMeasure);
	// Panels and bars mount and unmount with routes; only a changed set is observed.
	const sync = () => {
		syncFrame = 0;
		const found = [...document.querySelectorAll(OBSERVED_SELECTOR)];
		if (found.length === observed.length && found.every((element, index) => element === observed[index])) return;
		resizeObserver.disconnect();
		observed = found;
		cachedRadiusPanel = null;
		for (const element of observed) resizeObserver.observe(element);
		measure();
	};
	const scheduleSync = () => {
		if (!syncFrame) syncFrame = requestAnimationFrame(sync);
	};
	sync();
	const mutationObserver = new MutationObserver((records) => {
		if (recordMayAffectPanels(records)) scheduleSync();
	});
	mutationObserver.observe(document.body, { childList: true, subtree: true });
	window.addEventListener("resize", scheduleMeasure);
	// The shell animates its inset (sidebar, fullscreen), which moves a panel
	// without resizing it.
	const onTransitionEnd = (event: TransitionEvent) => {
		if (event.target instanceof Element && observed.some((el) => el !== event.target && el.contains(event.target as Node))) return;
		cachedRadiusPanel = null;
		scheduleMeasure();
	};
	document.addEventListener("transitionend", onTransitionEnd);
	return () => {
		if (syncFrame) cancelAnimationFrame(syncFrame);
		if (measureFrame) cancelAnimationFrame(measureFrame);
		mutationObserver.disconnect();
		resizeObserver.disconnect();
		window.removeEventListener("resize", scheduleMeasure);
		document.removeEventListener("transitionend", onTransitionEnd);
		currentBox = null;
	};
}

function subscribeCenterPanelBox(listener: (box: CenterPanelBox | null) => void): () => void {
	listeners.add(listener);
	if (!stopSharedObserver) stopSharedObserver = startSharedObserver();
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0 && stopSharedObserver) {
			stopSharedObserver();
			stopSharedObserver = undefined;
		}
	};
}

/**
 * The visible framed center panel's window rect, corner radius and top-bar
 * inset, or null while none is laid out. Floating content that belongs to the panel uses it
 * to sit inside the panel and be clipped by its edge, without being rendered
 * inside it (Electron drag regions follow DOM order).
 */
export function useCenterPanelBox(): CenterPanelBox | null {
	const [box, setBox] = useState<CenterPanelBox | null>(() => currentBox);
	useLayoutEffect(() => {
		const listener = (next: CenterPanelBox | null) => {
			setBox((current) => (sameBox(current, next) ? current : next));
		};
		const unsubscribe = subscribeCenterPanelBox(listener);
		setBox((current) => (sameBox(current, currentBox) ? current : currentBox));
		return unsubscribe;
	}, []);
	return box;
}
