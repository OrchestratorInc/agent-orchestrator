import { useLayoutEffect, useState, useSyncExternalStore } from "react";

/** Where the bell is: the top bar, the sidebar's footer, or the collapsed sidebar's rail. */
export type NotificationBellPlacement = "topbar" | "footer" | "rail";

/** The bell on screen and its box, in window coordinates. */
export type NotificationBellAnchor = {
	placement: NotificationBellPlacement;
	top: number;
	left: number;
	right: number;
	bottom: number;
};

type Entry = { element: HTMLElement; placement: NotificationBellPlacement };

let entries: readonly Entry[] = [];
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function getEntries() {
	return entries;
}

/**
 * Tells the toast deck where a bell is, so notification popups come out of it.
 * Returns the call that takes it back, for when the bell unmounts or moves.
 */
export function registerNotificationBell(element: HTMLElement, placement: NotificationBellPlacement): () => void {
	const entry = { element, placement };
	entries = [...entries, entry];
	for (const listener of listeners) listener();
	return () => {
		entries = entries.filter((item) => item !== entry);
		for (const listener of listeners) listener();
	};
}

function sameAnchor(a: NotificationBellAnchor | null, b: NotificationBellAnchor | null) {
	return a === b || (a !== null && b !== null && a.placement === b.placement &&
		a.top === b.top && a.left === b.left && a.right === b.right && a.bottom === b.bottom);
}

/**
 * The bell the person can see, kept up to date as it moves (the sidebar
 * resizing or collapsing to its rail, the window resizing), or null when no
 * bell is on screen. With several, the one registered last wins.
 */
export function useNotificationBellAnchor(): NotificationBellAnchor | null {
	const registered = useSyncExternalStore(subscribe, getEntries, getEntries);
	const [anchor, setAnchor] = useState<NotificationBellAnchor | null>(null);
	useLayoutEffect(() => {
		if (registered.length === 0) {
			setAnchor(null);
			return;
		}
		const measure = () => {
			const width = document.documentElement.clientWidth;
			const height = document.documentElement.clientHeight;
			let next: NotificationBellAnchor | null = null;
			for (let index = registered.length - 1; index >= 0 && !next; index--) {
				const { element, placement } = registered[index];
				if (!element.isConnected) continue;
				const rect = element.getBoundingClientRect();
				// A bell with no box, or one moved off screen with a hidden sidebar, is not where anything comes from.
				if (rect.width === 0 || rect.height === 0 || rect.right <= 0 || rect.left >= width || rect.bottom <= 0 || rect.top >= height) continue;
				next = { placement, top: Math.round(rect.top), left: Math.round(rect.left), right: Math.round(rect.right), bottom: Math.round(rect.bottom) };
			}
			setAnchor((current) => (sameAnchor(current, next) ? current : next));
		};
		measure();
		// The bell moves when what holds it resizes (the sidebar, the top bar) or the window does.
		const observer = new ResizeObserver(measure);
		for (const { element } of registered) {
			observer.observe(element);
			if (element.parentElement) observer.observe(element.parentElement);
		}
		observer.observe(document.documentElement);
		window.addEventListener("resize", measure);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", measure);
		};
	}, [registered]);
	return anchor;
}
