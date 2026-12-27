import { useSyncExternalStore } from "react";
import { aoBridge } from "./bridge";
import { hasMacWindowChrome } from "./window-chrome";

export const developerModeStorageKey = "ao.developerMode";
export const windowTranslucencyStorageKey = "ao.windowTranslucency";

let translucencyRestartRequired = false;
let applySeq = 0;
const restartListeners = new Set<() => void>();

function setTranslucencyRestartRequired(next: boolean): void {
	if (translucencyRestartRequired === next) return;
	translucencyRestartRequired = next;
	for (const listener of restartListeners) listener();
}

function subscribeTranslucencyRestartRequired(listener: () => void): () => void {
	restartListeners.add(listener);
	return () => {
		restartListeners.delete(listener);
	};
}

/** True when Window Transparency was enabled on a window that booted opaque and needs a restart. */
export function useWindowTranslucencyRestartRequired(): boolean {
	return useSyncExternalStore(
		subscribeTranslucencyRestartRequired,
		() => translucencyRestartRequired,
		() => false,
	);
}

/** The saved Appearance preference, defaulting to on for macOS only. */
export function readStoredWindowTranslucency(): boolean {
	if (typeof window === "undefined" || !window.localStorage || !hasMacWindowChrome()) return false;
	return window.localStorage.getItem(windowTranslucencyStorageKey) !== "false";
}

/**
 * Marks the document for the translucent styles (styles.css, "macOS window
 * transparency") and asks main for the native vibrancy behind them. Each new
 * document synchronizes the native window with its saved preference.
 *
 * When the window booted opaque (constructor-only in Electron), enabling
 * transparency persists the preference for the next launch and keeps the
 * current shell opaque until restart instead of rendering glass over a solid window.
 */
export function applyWindowTranslucency(enabled: boolean): void {
	if (typeof document === "undefined") return;
	const seq = ++applySeq;
	if (enabled) {
		if (!translucencyRestartRequired) {
			document.documentElement.dataset.windowTranslucent = "true";
		}
	} else {
		delete document.documentElement.dataset.windowTranslucent;
		setTranslucencyRestartRequired(false);
	}
	void aoBridge.theme
		?.setWindowTranslucent(enabled)
		?.then((result) => {
			if (seq !== applySeq) return;
			const requiresRestart = Boolean(enabled && result && result.requiresRestart);
			setTranslucencyRestartRequired(requiresRestart);
			if (enabled && result && !result.applied) {
				delete document.documentElement.dataset.windowTranslucent;
			}
		})
		.catch(() => undefined);
}
