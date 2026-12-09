/**
 * Optimistic selection for sidebar rows. A click marks the row as the selected
 * one at once, in the DOM only, so the fill does not wait for the route to
 * change and no row re-renders. The mark outlives the moment the clicked row
 * becomes active: the row that was selected can stay active for a few frames
 * longer, and dropping the mark early gave it its fill back for that time.
 */
const CLEAR_AFTER_MS = 3000;
/** How long the mark stays once the clicked row is really active. */
const SETTLE_MS = 300;
let clearTimer: ReturnType<typeof setTimeout> | undefined;

export function clearNavRowPending(): void {
	clearTimeout(clearTimer);
	// The timer can outlive the page it was set in.
	if (typeof document === "undefined") return;
	for (const el of document.querySelectorAll<HTMLElement>("[data-nav-pending]")) delete el.dataset.navPending;
}

export function markNavRowPending(row: HTMLElement | null): void {
	const sidebar = row?.closest<HTMLElement>('[data-slot="sidebar"]');
	if (!row || !sidebar) return;
	clearNavRowPending();
	row.dataset.navPending = "";
	sidebar.dataset.navPending = "";
	clearTimer = setTimeout(clearNavRowPending, CLEAR_AFTER_MS);
}

/** The marked row is now really active: let the rest of the switch land, then drop the mark. */
export function settleNavRowPending(row: HTMLElement | null): void {
	if (!row || !("navPending" in row.dataset)) return;
	clearTimeout(clearTimer);
	clearTimer = setTimeout(clearNavRowPending, SETTLE_MS);
}
