/**
 * The app's interface was the "Interface v2" preview and is now the only one.
 * `styles.css` still scopes its rules under `html[data-new-desktop-ui]`, so this
 * sets that attribute before React so the first paint is already in it.
 */
export function applyNewDesktopUi(): void {
	if (typeof document === "undefined") return;
	document.documentElement.dataset.newDesktopUi = "true";
}
