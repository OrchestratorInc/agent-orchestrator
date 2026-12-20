import { useSyncExternalStore } from "react";
import { aoBridge } from "./bridge";

// Whether the app's window has the OS focus, from the main process (a click
// into an embedded view keeps the window focused). TanStack Query's own focus
// is page visibility only, so it misses switching to another app while this
// window stays shown. One bridge subscription serves every listener.
let focused = true;
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;

function update(next: boolean): void {
	if (next === focused) return;
	focused = next;
	for (const listener of [...listeners]) listener();
}

/** Calls `listener` whenever the window gains or loses focus. Returns the unsubscribe. */
export function subscribeWindowFocus(listener: () => void): () => void {
	listeners.add(listener);
	const bridge = aoBridge.window;
	if (!stop && typeof bridge?.onFocused === "function") {
		stop = bridge.onFocused(update);
		void bridge.isFocused?.().then(update).catch(() => undefined);
	}
	return () => {
		listeners.delete(listener);
		if (listeners.size > 0) return;
		stop?.();
		stop = undefined;
	};
}

/** Whether the window has focus, as last reported to a subscriber. */
export function windowFocused(): boolean {
	return focused;
}

/** Whether the window has focus; re-renders when it changes. */
export function useWindowFocused(): boolean {
	return useSyncExternalStore(subscribeWindowFocus, windowFocused, () => true);
}

/** Forgets the focus state and its subscription. For tests. */
export function resetWindowFocusForTests(): void {
	stop?.();
	stop = undefined;
	listeners.clear();
	focused = true;
}
