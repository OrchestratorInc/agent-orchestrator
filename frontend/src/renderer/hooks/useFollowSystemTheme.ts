import { useEffect } from "react";
import { useUiStore } from "../stores/ui-store";

/**
 * Follows the OS appearance while Theme is System: updates resolvedTheme (and
 * so every theme consumer) without writing light/dark to storage.
 *
 * A media-query change can be missed while the window is hidden or the
 * machine sleeps, leaving the page on the old appearance over the window's
 * new material. So it also re-reads the appearance main applies whenever the
 * window comes back into focus or view.
 */
export function useFollowSystemTheme(): void {
	const themePreference = useUiStore((state) => state.themePreference);
	const syncSystemTheme = useUiStore((state) => state.syncSystemTheme);
	const recheckSystemTheme = useUiStore((state) => state.recheckSystemTheme);
	useEffect(() => {
		if (themePreference !== "system") return;
		const mediaQuery = window.matchMedia("(prefers-color-scheme: light)");
		const handleChange = () => syncSystemTheme();
		const recheck = () => {
			if (document.visibilityState !== "visible") return;
			recheckSystemTheme();
		};
		mediaQuery.addEventListener("change", handleChange);
		window.addEventListener("focus", recheck);
		document.addEventListener("visibilitychange", recheck);
		return () => {
			mediaQuery.removeEventListener("change", handleChange);
			window.removeEventListener("focus", recheck);
			document.removeEventListener("visibilitychange", recheck);
		};
	}, [themePreference, syncSystemTheme, recheckSystemTheme]);
}
