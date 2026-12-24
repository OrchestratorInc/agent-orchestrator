import { getSyncItem, removeSyncItem, setSyncItem } from "./syncStorage";

// A restart into an update runs the app from the top in a process that is
// already on screen, which a cold start never is. Two things differ, and both
// have to be known before the first page is drawn, hence synchronous storage:
//
//   - The system still reports the link that first opened the app, perhaps hours
//     ago. It is dropped (auth-callback-intent.ts) rather than opened and then
//     replaced. UpdateRouteKeeper still does that where the storage is missing.
//   - No splash covers the wait for the fonts, so the dark window would show
//     through. The root layout paints the background the app had instead.

const KEY = "ao.updateRestart";

/** The reload takes seconds. An older mark is from one that never came back. */
export const RESTART_MARK_MAX_AGE_MS = 30 * 1000;

export type UpdateRestart = { background: string | null };

export function markUpdateRestart(now: number, background: string | null): void {
	setSyncItem(KEY, JSON.stringify({ at: now, background }));
}

export function clearUpdateRestart(): void {
	try {
		removeSyncItem(KEY);
	} catch {
		/* it goes stale on its own */
	}
}

/** The restart a mark stands for, or null when it is stale or unreadable. */
export function parseUpdateRestart(raw: string | null | undefined, now: number): UpdateRestart | null {
	if (!raw) return null;
	try {
		const { at, background } = JSON.parse(raw) as { at?: unknown; background?: unknown };
		if (typeof at !== "number" || now < at || now - at > RESTART_MARK_MAX_AGE_MS) return null;
		return { background: typeof background === "string" ? background : null };
	} catch {
		return null;
	}
}

let launch: UpdateRestart | null | undefined;

/** The restart into an update this launch is, or null. Read once, then the same for the whole run. */
export function updateRestart(): UpdateRestart | null {
	if (launch === undefined) {
		const raw = getSyncItem(KEY);
		if (raw) clearUpdateRestart();
		launch = parseUpdateRestart(raw, Date.now());
	}
	return launch;
}
