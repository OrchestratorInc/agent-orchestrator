// One Restore at a time, as on desktop, whichever screen sends it. The board
// and an archived conversation each had their own guard, so opening another
// archived worker while the board's Restore was in flight let a second one start.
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
