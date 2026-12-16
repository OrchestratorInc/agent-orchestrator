/**
 * How long a running action waits before its button shows the working state.
 * Most actions finish sooner, and a spinner that appears and vanishes reads as
 * a flicker. Clicks are blocked from the first moment either way.
 */
export const LOADING_DELAY_MS = 200;

let delayMs = LOADING_DELAY_MS;

export function loadingDelayMs(): number {
	return delayMs;
}

/** Tests assert the working state right after a click, so the suite runs with no delay. */
export function setLoadingDelayForTest(ms: number): void {
	delayMs = ms;
}
