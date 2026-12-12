/**
 * Sessions whose Quick Details card should slide in when their view first shows
 * it. A new chat hands over to its session's view, which mounts with the card
 * already open; without this the card would appear all at once there, while a
 * session switch is meant to show it in place.
 */

// Long enough for the session's view to mount after the new chat page hands over.
const ENTRY_TTL_MS = 10_000;

const pending = new Map<string, number>();

/** The next view of this session (by UI key) slides its Quick Details card in. */
export function markQuickDetailsEntry(uiSessionId: string): void {
	pending.set(uiSessionId, Date.now());
}

/** Whether this session's card is still to slide in. Reading does not clear it. */
export function quickDetailsEntryPending(uiSessionId: string): boolean {
	const at = pending.get(uiSessionId);
	if (at === undefined) return false;
	if (Date.now() - at > ENTRY_TTL_MS) {
		pending.delete(uiSessionId);
		return false;
	}
	return true;
}

/** The card has slid in (or no longer needs to). */
export function clearQuickDetailsEntry(uiSessionId: string): void {
	pending.delete(uiSessionId);
}
