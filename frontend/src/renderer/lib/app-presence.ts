// Whether someone can see the app: its page is visible and the main process
// says someone is present (window shown and not minimized, screen unlocked,
// machine awake, input within 10 minutes). Reading Cloud data on a timer
// pauses while nobody is present.

import { aoBridge } from "./bridge";

export interface PresenceSource {
	/** Whether someone can see the app now. */
	present(): boolean;
	/** Calls the listener when present() may have changed. Returns the unsubscribe. */
	subscribe(listener: () => void): () => void;
}

let mainPresent = true;
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;

function pageVisible(): boolean {
	return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function notify(): void {
	for (const listener of [...listeners]) listener();
}

function setMainPresent(value: boolean): void {
	if (value === mainPresent) return;
	mainPresent = value;
	notify();
}

function start(): () => void {
	let heard = false;
	// A bridge double without the signal leaves presence to the page.
	const attention = aoBridge.attention;
	const stopMain = attention?.onPresentChange?.((value) => {
		heard = true;
		setMainPresent(value);
	}) ?? (() => undefined);
	// A change heard first is newer than this answer.
	void attention?.getPresent?.().then((value) => {
		if (!heard) setMainPresent(value);
	}, () => undefined);
	const hasDocument = typeof document !== "undefined";
	if (hasDocument) document.addEventListener("visibilitychange", notify);
	return () => {
		stopMain();
		if (hasDocument) document.removeEventListener("visibilitychange", notify);
	};
}

export const appPresence: PresenceSource = {
	present: () => mainPresent && pageVisible(),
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
