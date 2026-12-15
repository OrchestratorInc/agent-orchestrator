export const pointerCursorStorageKey = "ao.pointerCursor";

export function readStoredPointerCursor(): boolean {
	try {
		if (typeof window === "undefined" || !window.localStorage) return false;
		return window.localStorage.getItem(pointerCursorStorageKey) === "true";
	} catch {
		return false;
	}
}

export function applyPointerCursor(enabled: boolean): void {
	if (typeof document === "undefined") return;
	if (enabled) document.documentElement.dataset.pointerCursor = "true";
	else delete document.documentElement.dataset.pointerCursor;
}
