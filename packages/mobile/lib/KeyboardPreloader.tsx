import { useEffect } from "react";
import { Platform } from "react-native";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";
import { KEYBOARD_PRELOAD_DELAY_MS, shouldPreloadKeyboard } from "./keyboardPreload";

/**
 * Headless. Loads the system keyboard once the launch is over, instead of
 * during it (see keyboardPreload.ts). Mounted inside KeyboardProvider, whose
 * own `preload` is off. iOS only: the library's Android preload does nothing.
 */
export function KeyboardPreloader() {
	useEffect(() => {
		if (Platform.OS !== "ios") return;
		let shownSinceLaunch = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const shown = KeyboardEvents.addListener("keyboardWillShow", () => { shownSinceLaunch = true; });
		// Counted from the first frame, not from this mount: a slow launch gets the same room.
		const frame = requestAnimationFrame(() => {
			timer = setTimeout(() => {
				const state = { shownSinceLaunch, visible: KeyboardController.isVisible(), focusedTarget: KeyboardController.state()?.target ?? -1 };
				if (shouldPreloadKeyboard(state)) KeyboardController.preload();
			}, KEYBOARD_PRELOAD_DELAY_MS);
		});
		return () => {
			cancelAnimationFrame(frame);
			if (timer) clearTimeout(timer);
			shown.remove();
		};
	}, []);
	return null;
}
