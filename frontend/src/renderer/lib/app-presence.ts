// Whether someone can see the app, and whether they used the computer lately.
// "away": the page is hidden, or the main process says nobody can see the
// window (hidden or minimized, screen locked, machine asleep). "idle": the
// window is shown but there was no input for 10 minutes; someone may be
// watching a long run. "active": otherwise. Reading Cloud data on a timer
// stops while away and slows down while idle.

import { aoBridge } from "./bridge";

export type PresenceLevel = "active" | "idle" | "away";

export interface PresenceSource {
	/** How present someone is now. */
	level(): PresenceLevel;
	/** Calls the listener when level() may have changed. Returns the unsubscribe. */
	subscribe(listener: () => void): () => void;
}

let mainLevel: PresenceLevel = "active";
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;

function pageVisible(): boolean {
	return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function notify(): void {
	for (const listener of [...listeners]) listener();
}

function setMainLevel(value: PresenceLevel): void {
	if (value === mainLevel) return;
	mainLevel = value;
	notify();
}

function start(): () => void {
	let heard = false;
	// A bridge double without the signal leaves presence to the page.
	const attention = aoBridge.attention;
	const stopMain = attention?.onPresenceChange?.((value) => {
		heard = true;
		setMainLevel(value);
	}) ?? (() => undefined);
	// A change heard first is newer than this answer.
	void attention?.getPresence?.().then((value) => {
		if (!heard) setMainLevel(value);
	}, () => undefined);
	const hasDocument = typeof document !== "undefined";
	if (hasDocument) document.addEventListener("visibilitychange", notify);
	return () => {
		stopMain();
		if (hasDocument) document.removeEventListener("visibilitychange", notify);
	};
}

export const appPresence: PresenceSource = {
	level: () => (pageVisible() ? mainLevel : "away"),
	subscribe(listener) {
		listeners.add(listener);
		stop ??= start();
		return () => {
			if (!listeners.delete(listener) || listeners.size > 0) return;
			stop?.();
			stop = undefined;
		};
	},
};
