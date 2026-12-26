import { contentHash } from "./contentHash";
import { getSyncItem, removeSyncItem, setSyncItem } from "./syncStorage";
import { RESUME_MAX_AGE_MS } from "./updateResume";

// A restart into an update runs the app from the top in a process that is
// already on screen, which a cold start never is. Two things differ, and both
// have to be known before the first page is drawn, hence synchronous storage:
//
//   - The system still reports the link that first opened the app, perhaps hours
//     ago. That link is dropped (auth-callback-intent.ts), and no other, rather
//     than opened and then replaced. UpdateRouteKeeper still does that where the storage is missing.
//   - No splash covers the wait for the fonts, so the dark window would show
//     through. The root layout paints the background the app had instead.

const KEY = "ao.updateRestart";

/** As long as the saved page, so a launch that could restore it also knows of the restart. */
export const RESTART_MARK_MAX_AGE_MS = RESUME_MAX_AGE_MS;

/** `links`: hashes of what the system reported as the link that opened the app. A pairing or sign-in link carries a code. */
export type UpdateRestart = { background: string | null; links: string[] };

export function markUpdateRestart(now: number, { background, links }: UpdateRestart): void {
	setSyncItem(KEY, JSON.stringify({ at: now, background, links: links.map(contentHash) }));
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
		const { at, background, links } = JSON.parse(raw) as { at?: unknown; background?: unknown; links?: unknown };
		if (typeof at !== "number" || now < at || now - at > RESTART_MARK_MAX_AGE_MS) return null;
		return {
			background: typeof background === "string" ? background : null,
			links: Array.isArray(links) ? links.filter((link) => typeof link === "string") : [],
		};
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

let newLink = false;

/** A link of its own opened this launch, so the restart never came back and its saved page must not replace the link. */
export function markOpenedByNewLink(): void {
	newLink = true;
}

export function openedByNewLink(): boolean {
	return newLink;
}
