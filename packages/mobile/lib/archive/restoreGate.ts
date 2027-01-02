// One Restore at a time, as on desktop, whichever screen sends it: opening
// another archived conversation while one's Restore is in flight must not let a
// second one start.
import { useSyncExternalStore } from "react";

let inFlight: string | undefined;
const listeners = new Set<() => void>();

function emit() {
	for (const listener of listeners) listener();
}

/** Claims the gate for `key`; false while another Restore holds it. */
export function beginRestore(key: string): boolean {
	if (inFlight !== undefined) return false;
	inFlight = key;
	emit();
	return true;
}

/** Releases the gate, if `key` holds it. */
export function endRestore(key: string): void {
	if (inFlight !== key) return;
	inFlight = undefined;
	emit();
}

/** Whether a Restore is in flight anywhere. */
export function useRestoreInFlight(): boolean {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => inFlight !== undefined,
	);
}
