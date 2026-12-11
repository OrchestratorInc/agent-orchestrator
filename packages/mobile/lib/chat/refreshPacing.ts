import { MAX_GAP_MS as REPLY_MAX_GAP_MS } from "./replyPacer";

// How often a live chat is re-read, paced by what showing the last read cost.
//
// Each read of a running turn returns the whole turn, and showing it renders
// and lays out that turn on the JS thread. On a fast phone that takes tens of
// milliseconds; on a slow one, with a long turn, it took several hundred, and
// at one read every 250 ms the JS thread spent half its time redrawing the
// chat (session 485's Android stall investigation). Spacing the reads by a
// multiple of that cost keeps the redraws to about a quarter of the thread
// on any phone, and leaves fast phones at the base pace.

/**
 * The most often a changing chat is re-read. The daemon reports a change
 * about every 100 ms while an agent writes; the first one is read at once and
 * the rest at this pace, so a steady reply shows a few times a second rather
 * than waiting for a pause that never comes (a debounce that restarted on
 * every change held a streaming reply back until it stopped).
 */
export const REFRESH_INTERVAL_MS = 250;
/** The gap is this many times what showing the last read cost. */
export const REFRESH_COST_FACTOR = 4;
/**
 * The longest gap, so a slow phone still shows a running turn move. No longer
 * than the reply pacer takes as a burst rhythm: past that it reads the gap as
 * a pause and reveals the text faster than the reads bring it.
 */
export const MAX_REFRESH_GAP_MS = REPLY_MAX_GAP_MS;

/**
 * Milliseconds on a clock that only moves forward, for pacing. A wall-clock
 * change (Date.now) between two reads would otherwise stretch or skip a gap.
 */
export function monotonicNow(): number {
	return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

/** The least time between two reads' starts, given what showing a read costs. */
export function refreshGapFor(costMs: number): number {
	if (!Number.isFinite(costMs) || costMs <= 0) return REFRESH_INTERVAL_MS;
	return Math.min(MAX_REFRESH_GAP_MS, Math.max(REFRESH_INTERVAL_MS, Math.round(costMs * REFRESH_COST_FACTOR)));
}

/**
 * The cost to pace by after a new sample: half the old estimate and half the
 * sample, so one slow redraw (a garbage collection, a big reply) does not hold
 * the chat back for long, and a run of them does.
 */
export function nextRefreshCost(previousMs: number, sampleMs: number): number {
	if (!Number.isFinite(sampleMs) || sampleMs < 0) return previousMs;
	if (!(previousMs > 0)) return sampleMs;
	return Math.round((previousMs + sampleMs) / 2);
}
