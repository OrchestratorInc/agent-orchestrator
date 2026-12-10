/**
 * The wait after Open URL on a blank tab. The host says nothing for a moment,
 * then reports the new URL, its loading flag and its first frame as separate
 * messages in any order, all over the blank page's white frame. Until the new
 * page has drawn, the pane shows "Waiting for the browser…": never the empty
 * state's Open URL (a second tap starts another navigation), and never the
 * blank page's frame as if it were the new page.
 *
 * Frames are counted by arrival, not compared by bytes: a page can draw the
 * same white as the blank one, and a desktop drops a frame identical to the
 * last, so such a page may send none at all. A finished load is not enough on
 * its own: on a Pixel 7 the host said "loaded" before the page's first frame,
 * so a load ends the wait only on the next frame, or after a short grace with
 * none (that dropped-frame page).
 */
export type OpeningWait =
	| { kind: "idle" }
	| {
		kind: "opening";
		/** The active tab it was sent from; undefined until the host names one. */
		tab: string | undefined;
		/** Frames received when the URL first left blank, or null while it is blank. */
		leftBlankAt: number | null;
		/** The new URL has been reported loading. */
		sawLoading: boolean;
		/** The last state's loading flag. */
		loading: boolean;
		/** A new stream's frames don't count until its first state: the first one resends the frame on screen. */
		resync: boolean;
		/** Frames received when Open URL was sent. */
		framesAtOpen: number;
		/** When the new page reported loaded (ms), or null. */
		loadedAt: number | null;
		/** When a navigation the host never made gives up (ms). */
		deadline: number;
		/** When the wait ends whatever the page says (ms): a page that never stops loading and draws the blank page's white. */
		ceiling: number;
	};

export type OpeningEvent =
	| { kind: "open"; tab: string | undefined; frames: number; now: number }
	/** A page state; the stream's own reconnect (no page) is not one. */
	| { kind: "state"; blank: boolean; loading: boolean; tab: string | undefined; frames: number; now: number }
	| { kind: "frame"; frames: number }
	| { kind: "tick"; now: number }
	/** The stream reconnected: its first frame is the current one again, not a new paint. */
	| { kind: "reconnect"; frames: number }
	/** The host refused a command (the Open URL may be the one). */
	| { kind: "refused" }
	| { kind: "session" };

export const idleWait: OpeningWait = { kind: "idle" };

/** How long an Open URL from a blank tab waits for the host to navigate. */
export const OPENING_TIMEOUT_MS = 15_000;

/** How long a loaded page may go without a frame before the one on screen is taken as its own. */
export const LOADED_GRACE_MS = 1_500;

/** How long the wait may last at all, whatever the page reports. */
export const OPENING_CEILING_MS = 45_000;

/** When the wait next needs a tick after `now`, or null. */
export function openingWakeAt(wait: OpeningWait, now: number): number | null {
	if (wait.kind !== "opening") return null;
	const times = [wait.deadline, wait.ceiling, wait.loadedAt === null ? Infinity : wait.loadedAt + LOADED_GRACE_MS];
	const ahead = times.filter((at) => at > now);
	return ahead.length ? Math.min(...ahead) : now;
}

export function openingStep(wait: OpeningWait, event: OpeningEvent): OpeningWait {
	if (event.kind === "session") return idleWait;
	if (event.kind === "open") {
		return { kind: "opening", tab: event.tab, resync: false, framesAtOpen: event.frames, leftBlankAt: null, sawLoading: false, loading: false, loadedAt: null, deadline: event.now + OPENING_TIMEOUT_MS, ceiling: event.now + OPENING_CEILING_MS };
	}
	if (wait.kind === "idle") return wait;
	switch (event.kind) {
		case "refused":
			return idleWait;
		case "reconnect":
			// A new stream resends the frame on screen, which may still be the
			// blank page's white: only a frame after this counts as the new page's.
			return { ...wait, resync: true, framesAtOpen: Math.max(wait.framesAtOpen, event.frames) };
		case "state": {
			// Only a real change of active tab cancels: an unnamed tab is adopted.
			if (wait.tab !== undefined && event.tab !== undefined && event.tab !== wait.tab) return idleWait;
			const tab = wait.tab ?? event.tab;
			if (event.blank) return { ...wait, tab, resync: false, leftBlankAt: null, sawLoading: false, loading: event.loading, loadedAt: null };
			// After a reconnect, the new stream's first state moves the mark up.
			const leftBlankAt = wait.resync ? Math.max(wait.leftBlankAt ?? 0, event.frames) : wait.leftBlankAt ?? event.frames;
			const sawLoading = wait.sawLoading || event.loading;
			// Loaded, after being seen loading or with a frame drawn since Open URL
			// (a desktop sends a fast page's first frame before the state naming
			// its URL, and that state may already say loaded): the grace starts
			// (see openingWakeAt). Loaded with neither is Cloud's URL arriving
			// before its loading flag, which keeps waiting.
			const drawn = event.frames > wait.framesAtOpen;
			const loadedAt = event.loading ? null : wait.sawLoading || drawn ? wait.loadedAt ?? event.now : wait.loadedAt;
			return { ...wait, tab, resync: false, leftBlankAt, sawLoading, loading: event.loading, loadedAt };
		}
		case "frame":
			// A frame that arrived after the URL left blank is the new page's.
			return !wait.resync && wait.leftBlankAt !== null && event.frames > wait.leftBlankAt ? idleWait : wait;
		case "tick":
			if (event.now >= wait.ceiling) return idleWait;
			// Loaded and no frame through the grace: the page drew the blank
			// page's white, and the frame on screen is already its own.
			if (wait.loadedAt !== null && event.now >= wait.loadedAt + LOADED_GRACE_MS) return idleWait;
			if (event.now < wait.deadline) return wait;
			// The host never navigated: the empty state again.
			if (wait.leftBlankAt === null) return idleWait;
			// It navigated and says the page is done, but sent no frame: the page
			// drew the blank page's white, which is what shows.
			if (!wait.loading) return idleWait;
			// Still loading: the blank page's frame stays hidden until the new one draws.
			return wait;
	}
}
