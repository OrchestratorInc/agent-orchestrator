/**
 * When the system keyboard is loaded ahead of its first use.
 *
 * The first keyboard an iOS app shows takes a few hundred milliseconds to
 * build, so react-native-keyboard-controller loads it ahead of time by making
 * a hidden text field first responder on the main thread and resigning it.
 * Its provider does that as it mounts, which is the app's own launch: the
 * main thread spent about 280 ms on it (iPhone 17 Pro simulator, Release)
 * while the first screen was waiting to mount.
 *
 * No field can take focus before a screen that has one is open, so the load
 * waits until the first screen is drawn (see KeyboardPreloader). It must not
 * run once a field has focus: the hidden field would take the focus from it
 * and close the keyboard under the person typing. A keyboard that has already
 * shown needs no loading at all.
 *
 * Free of React Native imports so it can be unit-tested.
 */

/**
 * How long after the app's first frame the keyboard is loaded.
 *
 * The load still holds the main thread when it runs, so it is placed after
 * everything the launch itself still has to draw. The last of that is a chat
 * the launch reopened: its transcript is shown at the latest 600 ms after it
 * mounts (ChatTimeline's opening cap), and the board mounts its remaining rows
 * in the same stretch. Run 400 ms after the first frame, the load landed on
 * top of both, and that transcript was laid out about 350 ms later than
 * without it (iPhone 17 Pro simulator, Release).
 *
 * A tap or scroll that lands inside the load is answered when it ends, not
 * lost.
 */
export const KEYBOARD_PRELOAD_DELAY_MS = 800;

export type KeyboardPreloadState = {
	/** A keyboard has opened since launch. */
	shownSinceLaunch: boolean;
	/** The keyboard is on screen now. */
	visible: boolean;
	/** The focused field's tag, -1 for none (a hardware keyboard shows no keyboard for a focused field). */
	focusedTarget: number;
};

/** Whether loading the keyboard now is useful and takes focus from nothing. */
export function shouldPreloadKeyboard(state: KeyboardPreloadState): boolean {
	return !state.shownSinceLaunch && !state.visible && state.focusedTarget === -1;
}
