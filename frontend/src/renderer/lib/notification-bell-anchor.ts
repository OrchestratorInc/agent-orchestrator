import { type RefObject, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { BELL_RING_SPRING, BELL_RING_VELOCITY, springSwing } from "./motion";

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

const ringListeners = new Set<() => void>();

/** Rings every bell on screen: a new notification popup just came out of it. */
export function ringNotificationBell() {
	for (const listener of ringListeners) listener();
}

let ringKeyframes: Keyframe[] | undefined;
let ringDurationMs = 0;

function bellRing(): { keyframes: Keyframe[]; durationMs: number } {
	if (!ringKeyframes) {
		const { values, durationMs } = springSwing(BELL_RING_SPRING, BELL_RING_VELOCITY);
		ringKeyframes = values.map((degrees) => ({ transform: `rotate(${degrees.toFixed(2)}deg)` }));
		ringDurationMs = durationMs;
	}
	return { keyframes: ringKeyframes, durationMs: ringDurationMs };
}

function prefersReducedMotion(): boolean {
	return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Swings the bell icon from its top when it rings, like a bell struck once:
 * out, back past centre and settling (BELL_RING_SPRING). Only `transform`
 * moves, so it runs on the compositor. A ring while one is still swinging
 * lets that one finish rather than jump; reduced motion keeps the bell still.
 */
export function useNotificationBellRing(icon: RefObject<Element | null>, enabled: boolean) {
	useEffect(() => {
		if (!enabled) return;
		let swing: Animation | undefined;
		const ring = () => {
			const element = icon.current;
			if (!element || typeof element.animate !== "function" || prefersReducedMotion()) return;
			if (swing && swing.playState === "running") return;
			const { keyframes, durationMs } = bellRing();
			swing = element.animate(keyframes, { duration: durationMs });
		};
		ringListeners.add(ring);
		return () => {
			ringListeners.delete(ring);
			swing?.cancel();
		};
	}, [enabled, icon]);
}
