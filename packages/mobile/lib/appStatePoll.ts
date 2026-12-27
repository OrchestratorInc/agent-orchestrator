import type { AppStateStatus } from "react-native";

// shouldPoll decides whether the REST poll runs for a given AppState. The poll is
// also the daemon's liveness signal, so stopping it is what makes the desktop's
// live dot go dark when the app is backgrounded — within the daemon's 20s TTL,
// deterministically, instead of whenever the OS happens to suspend the timer.
//
// "inactive" keeps polling on purpose: iOS reports it for the app switcher,
// Control Centre, and permission prompts, none of which mean the user left.
//
// Kept out of store.tsx (which pulls in React Native and can't be imported by
// vitest — see appStatePoll.test.ts) so this predicate stays unit-testable,
// mirroring shouldKeepPolling in connectionError.ts.
// `AppState.currentState` is typed `string | null | undefined` since React Native
// 0.88; a state not known yet is not "background", so it keeps polling.
export function shouldPoll(state: AppStateStatus | string | null | undefined): boolean {
	return state !== "background";
}

let appActive = true;
const listeners = new Set<(active: boolean) => void>();

/** Current foreground polling state, updated by AppProvider's single AppState listener. */
export function isAppActive(): boolean {
	return appActive;
}

/** Records AppState transitions once for all pollers without importing react-native in pure modules. */
export function setAppStateForPolling(state: AppStateStatus | string | null | undefined): void {
	const next = shouldPoll(state);
	if (next === appActive) return;
	appActive = next;
	listeners.forEach((listener) => listener(next));
}

export function subscribeAppActive(listener: (active: boolean) => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
