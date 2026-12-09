import { aoBridge } from "./bridge";

export const newDesktopUiStorageKey = "ao.newDesktopUi";

/**
 * Interface v2 is an Appearance preference, on by default (a missing preference
 * counts as on; only an explicit "false" turns it off). `styles.css` scopes
 * every rule for it under `html[data-new-desktop-ui]`, so turning it off
 * restores the classic UI.
 */
export function newDesktopUiEnabled(state: { newDesktopUi: boolean }): boolean {
	return state.newDesktopUi;
}

/** The saved Appearance preference, read before React so the first paint is already in the right UI. */
export function readStoredNewDesktopUi(): boolean {
	if (typeof window === "undefined" || !window.localStorage) return true;
	return window.localStorage.getItem(newDesktopUiStorageKey) !== "false";
}

/** What the main process last heard for this document. */
let reportedToMain: boolean | null = null;

export function applyNewDesktopUi(enabled: boolean): void {
	if (typeof document === "undefined") return;
	if (enabled) document.documentElement.dataset.newDesktopUi = "true";
	else delete document.documentElement.dataset.newDesktopUi;
	// The native window buttons move with the wider edge spacing (macOS). Report
	// once per document load and whenever the setting changes.
	if (enabled === reportedToMain) return;
	reportedToMain = enabled;
	void aoBridge.theme?.setInterfaceV2?.(enabled)?.catch(() => undefined);
}
