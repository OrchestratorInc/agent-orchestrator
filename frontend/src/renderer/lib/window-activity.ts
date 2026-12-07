import { aoBridge } from "./bridge";

/**
 * Mirrors document visibility and OS window focus onto `<html>` data attributes
 * so CSS can pause decorative infinite animations while the window is hidden or
 * unfocused, preventing unnecessary GPU compositor and WindowServer wakeups.
 *
 * Uses the OS BaseWindow's focus state via `aoBridge.window.onFocused` when
 * available so clicking into a child WebContentsView (such as the embedded
 * Browser panel) does not falsely mark the app window inactive.
 */
export function installWindowActivityState(): () => void {
	if (typeof document === "undefined" || typeof window === "undefined") {
		return () => undefined;
	}
	const root = document.documentElement;
	let disposed = false;
	const hasBridgeFocus = typeof aoBridge.window?.onFocused === "function";
	let windowFocused = hasBridgeFocus ? true : document.hasFocus();

	const sync = () => {
		const hidden = document.hidden;
		const inactive = hidden || !windowFocused;
		if (hidden) root.dataset.windowHidden = "true";
		else delete root.dataset.windowHidden;
		if (inactive) root.dataset.windowInactive = "true";
		else delete root.dataset.windowInactive;
	};
	sync();

	let unsubscribeFocus: () => void;
	if (hasBridgeFocus) {
		unsubscribeFocus = aoBridge.window.onFocused((focused) => {
			if (disposed) return;
			windowFocused = focused;
			sync();
		});
		void aoBridge.window
			.isFocused?.()
			.then((focused) => {
				if (disposed) return;
				windowFocused = focused;
				sync();
			})
			.catch(() => undefined);
	} else {
		const syncDomFocus = () => {
			windowFocused = document.hasFocus();
			sync();
		};
		window.addEventListener("focus", syncDomFocus);
		window.addEventListener("blur", syncDomFocus);
		unsubscribeFocus = () => {
			window.removeEventListener("focus", syncDomFocus);
			window.removeEventListener("blur", syncDomFocus);
		};
	}

	document.addEventListener("visibilitychange", sync);
	return () => {
		disposed = true;
		document.removeEventListener("visibilitychange", sync);
		unsubscribeFocus();
		delete root.dataset.windowHidden;
		delete root.dataset.windowInactive;
	};
}
