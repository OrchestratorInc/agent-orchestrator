import { useEffect, useState } from "react";
import { aoBridge } from "../lib/bridge";
import { isMacPlatform } from "../lib/platform";

function useMacWindowState(kind: "fullScreen" | "maximized"): boolean {
	const [state, setState] = useState(false);
	useEffect(() => {
		if (!isMacPlatform()) return;
		const bridge = aoBridge.window;
		const seed = kind === "fullScreen" ? bridge.isFullScreen : bridge.isMaximized;
		const subscribe = kind === "fullScreen" ? bridge.onFullScreen : bridge.onMaximized;

		let live = true;
		// Push events bump the version so a late seed cannot overwrite a newer
		// enter/leave notification.
		let version = 0;

		const off = subscribe((value) => {
			version += 1;
			setState(value);
		});

		const seedVersion = version;
		void seed().then((value) => {
			if (live && seedVersion === version) setState(value);
		});

		return () => {
			live = false;
			off?.();
		};
	}, [kind]);
	return state;
}

/**
 * Whether the Electron BrowserWindow is in native fullscreen. macOS-only: used
 * to drop the traffic-light clearance above TitlebarNav when the lights are gone.
 * No-ops on Win/Linux (TitlebarNav / drag strip are not mounted there).
 */
export function useWindowFullScreen(): boolean {
	return useMacWindowState("fullScreen");
}

/** Whether the macOS window is zoomed to fill the screen. No-ops on Win/Linux. */
export function useWindowMaximized(): boolean {
	return useMacWindowState("maximized");
}
