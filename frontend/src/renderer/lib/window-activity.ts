/**
 * Mirrors document visibility and OS window focus onto `<html>` data attributes
 * so CSS can pause decorative infinite animations while the window is hidden or
 * unfocused, preventing unnecessary GPU compositor and WindowServer wakeups.
 */
export function installWindowActivityState(): () => void {
	if (typeof document === "undefined" || typeof window === "undefined") {
		return () => undefined;
	}
	const root = document.documentElement;
	const sync = () => {
		const hidden = document.hidden;
		const inactive = hidden || !document.hasFocus();
		if (hidden) root.dataset.windowHidden = "true";
		else delete root.dataset.windowHidden;
		if (inactive) root.dataset.windowInactive = "true";
		else delete root.dataset.windowInactive;
	};
	sync();
	document.addEventListener("visibilitychange", sync);
	window.addEventListener("focus", sync);
	window.addEventListener("blur", sync);
	return () => {
		document.removeEventListener("visibilitychange", sync);
		window.removeEventListener("focus", sync);
		window.removeEventListener("blur", sync);
		delete root.dataset.windowHidden;
		delete root.dataset.windowInactive;
	};
}
