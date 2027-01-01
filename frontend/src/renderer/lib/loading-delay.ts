export const LOADING_DELAY_MS = 200;

let delayMs = LOADING_DELAY_MS;

export function loadingDelayMs(): number {
	return delayMs;
}

export function setLoadingDelayForTest(ms: number): void {
	delayMs = ms;
}
