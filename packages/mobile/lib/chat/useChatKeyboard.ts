import { useHeaderHeight } from "expo-router/build/react-navigation/elements";
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Keyboard, Platform } from "react-native";
import { KeyboardEvents } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
	CHAT_KEYBOARD_HIDDEN,
	chatDockRiseOverride,
	dockRestingInset,
	KEYBOARD_DOCK_GAP,
	KEYBOARD_END_GAP_TUCK,
	keyboardVerticalOffset,
	PLATFORM_KEYBOARD_SETTLE_MS,
	reduceChatKeyboard,
	type ChatKeyboardSignal,
	type ChatKeyboardState,
} from "../session/keyboardInset";

const platform = Platform.OS === "ios" ? "ios" : "android";

/**
 * Longest a touch holds React Native's keyboard reports back (see `touch`), in
 * case its release is never heard.
 */
export const TOUCH_HOLD_MAX_MS = 10_000;

/**
 * How soon after a close keyboard-controller reported at a drag's end React
 * Native's "shown" proves it wrong (see the `keyboardDidHide` listener).
 */
const DRAG_END_CONTRADICTION_MS = 300;

function initialState(insetsBottom: number): ChatKeyboardState {
	// A screen can mount with the keyboard already up (focus kept across a push).
	// React Native's own record is the one that cannot have gone stale.
	if (!Keyboard.isVisible()) return CHAT_KEYBOARD_HIDDEN;
	const height = Keyboard.metrics()?.height ?? 0;
	return reduceChatKeyboard(platform, CHAT_KEYBOARD_HIDDEN, { kind: "platform-shown", height, insetsBottom });
}

/**
 * Keyboard avoidance shared by the session chat and the reviewer chat, so the
 * two composers sit in the same place and recover the same way. See
 * `reduceChatKeyboard` for why it listens to two sources.
 *
 * iOS keeps keyboard-controller's avoiding view, which interpolates its padding
 * with the keyboard. Android pads the root by hand: edge-to-edge defeats
 * `adjustResize`, so the window no longer shrinks for the keyboard.
 *
 * `underHeader`: the screen is laid out under a clear header, from the
 * window's top (iOS 26's glass bar), so the avoiding view owes it nothing.
 */
export function useChatKeyboard({ underHeader = false, floating = false }: {
	underHeader?: boolean;
	/**
	 * The composer floats over a conversation that moves itself with the
	 * keyboard, so a close starting changes no state: re-rendering the screen
	 * then stalled the keyboard's animation.
	 */
	floating?: boolean;
} = {}) {
	const headerHeight = useHeaderHeight();
	const insets = useSafeAreaInsets();
	const insetsBottom = useRef(insets.bottom);
	insetsBottom.current = insets.bottom;
	const [state, dispatch] = useReducer(
		(current: ChatKeyboardState, signal: ChatKeyboardSignal) => reduceChatKeyboard(platform, current, signal),
		insets.bottom,
		initialState,
	);
	// The keyboard is on its way down. Only the conversation's padding hears it
	// (see rootStyle); the composer's own handling waits for the close as before.
	const [closing, setClosing] = useState(false);
	// keyboard-controller reported this opening, so the list made its own room.
	const [controllerOpen, setControllerOpen] = useState(false);
	// A finger is on the screen, and the platform report its settle found while
	// it was there, with the opens seen when it was reported (see `touch`).
	const touching = useRef(false);
	const heldReport = useRef<{ signal: Extract<ChatKeyboardSignal, { kind: "platform-shown" | "platform-hidden" }>; opensAtReport: number } | undefined>(undefined);
	const releaseTouch = useRef<() => void>(() => {});

	// A drag that can take hold of the keyboard (the chat's KeyboardGestureArea)
	// takes over its insets as soon as it moves down, and React Native reads that
	// as the keyboard closing although it is still up, often staying there. Its
	// report waits for the finger: let go, the keyboard either came back (React
	// Native says so) or closed (keyboard-controller says so), and only then is
	// the report checked again.
	//
	// `onTouchCancel` is left out on purpose: a native scroll (the list) cancels
	// the touch React sees while the finger is still down and still dragging
	// the keyboard. keyboard-controller's next settled report
	// (`keyboardDidShow`/`keyboardDidHide`, sent as the drag's release ends the
	// keyboard's movement) lets go instead, and `TOUCH_HOLD_MAX_MS` in case
	// neither comes.
	const holdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(holdTimer.current), []);
	const touch = useMemo(() => {
		const release = () => {
			clearTimeout(holdTimer.current);
			if (!touching.current) return;
			touching.current = false;
			releaseTouch.current();
		};
		return {
			release,
			handlers: {
				onTouchStart: () => {
					touching.current = true;
					clearTimeout(holdTimer.current);
					holdTimer.current = setTimeout(release, TOUCH_HOLD_MAX_MS);
				},
				onTouchEnd: release,
			},
		};
	}, []);

	useEffect(() => {
		// React Native's reports wait out the keyboard's own animation; see
		// reduceChatKeyboard. Only the latest one is kept, and it is dropped if React
		// Native's own record has moved on by the time it would apply.
		let settle: ReturnType<typeof setTimeout> | undefined;
		// Bumped by every open either source reports. Android sends the two in
		// either order: keyboard-controller's keyboardWillShow can land before
		// React Native's keyboardDidShow, while Keyboard.isVisible() still says
		// hidden, so visibility alone cannot tell a close that is stale.
		let opens = 0;
		// When keyboard-controller last reported a close as a drag ended (see below).
		let dragEndHideAt = -Infinity;
		// A report held under a finger keeps the opens seen when it was made, so an
		// open during the hold still makes a held close stale.
		const settleThenCorrect = (signal: Extract<ChatKeyboardSignal, { kind: "platform-shown" | "platform-hidden" }>, opensAtReport = opens) => {
			if (settle) clearTimeout(settle);
			heldReport.current = undefined;
			settle = setTimeout(() => {
				settle = undefined;
				// Under a finger the keyboard is not settled: checked again once it lets go.
				if (touching.current) {
					heldReport.current = { signal, opensAtReport };
					return;
				}
				if (Keyboard.isVisible() !== (signal.kind === "platform-shown")) return;
				if (signal.kind === "platform-hidden") {
					// An open since this close was reported owns the keyboard now.
					if (opens !== opensAtReport) return;
					// A close only React Native saw ends a reported open too.
					setControllerOpen(false);
				}
				dispatch(signal);
			}, PLATFORM_KEYBOARD_SETTLE_MS);
		};
		const subscriptions = [
			KeyboardEvents.addListener("keyboardWillShow", (event) => {
				opens += 1;
				setClosing(false);
				setControllerOpen(true);
				dispatch({ kind: "controller-show", height: event.height });
			}),
			...(floating ? [] : [KeyboardEvents.addListener("keyboardWillHide", () => setClosing(true))]),
			KeyboardEvents.addListener("keyboardDidHide", () => {
				// A drag that never reached the keyboard can still end with
				// keyboard-controller reading its height as 0 (Android): it reports a
				// close and drops the composer behind keys that stayed up. React
				// Native says so at once (below).
				if (touching.current) dragEndHideAt = Date.now();
				setClosing(false);
				setControllerOpen(false);
				dispatch({ kind: "controller-hidden" });
				touch.release();
			}),
			// Settled open: it makes a close held under a finger stale, even before
			// React Native catches up, and ends the hold.
			KeyboardEvents.addListener("keyboardDidShow", () => {
				opens += 1;
				touch.release();
			}),
			Keyboard.addListener("keyboardDidShow", (event) => {
				opens += 1;
				const signal = { kind: "platform-shown", height: event.endCoordinates.height, insetsBottom: insetsBottom.current } as const;
				// The keyboard never moved, so there is no animation to wait out: the
				// composer goes back on it now rather than after the settle.
				if (Date.now() - dragEndHideAt < DRAG_END_CONTRADICTION_MS && Keyboard.isVisible()) {
					dragEndHideAt = -Infinity;
					if (settle) clearTimeout(settle);
					settle = undefined;
					heldReport.current = undefined;
					dispatch(signal);
					return;
				}
				settleThenCorrect(signal);
			}),
			Keyboard.addListener("keyboardDidHide", () => settleThenCorrect({ kind: "platform-hidden" })),
		];
		releaseTouch.current = () => {
			const held = heldReport.current;
			if (held) settleThenCorrect(held.signal, held.opensAtReport);
		};
		return () => {
			if (settle) clearTimeout(settle);
			releaseTouch.current = () => {};
			subscriptions.forEach((subscription) => subscription.remove());
		};
	}, [floating, touch]);

	return {
		keyboardVisible: state.visible,
		/** For the view a drag can take the keyboard from (see `touch`). */
		touchHandlers: touch.handlers,
		// Released as the keyboard starts down, not once it has gone: the composer
		// rides the keyboard down frame by frame, and a conversation still padded
		// for the open keyboard left an empty band above it until the close ended.
		// Unpadded, the conversation runs on under the closing keyboard, which
		// uncovers it as it goes.
		rootStyle: platform === "android" ? { paddingBottom: state.visible && !closing ? state.height : 0 } : undefined,
		behavior: platform === "ios" ? "padding" as const : undefined,
		keyboardVerticalOffset: platform === "ios" ? keyboardVerticalOffset(underHeader ? 0 : headerHeight) : 0,
		restingInset: dockRestingInset(insets.bottom),
		// A floating composer's conversation rises with the keyboard by its height
		// less the gap the dock closes, less the end gap it gives up.
		listKeyboardOffset: dockRestingInset(insets.bottom) - KEYBOARD_DOCK_GAP + KEYBOARD_END_GAP_TUCK,
		// Only when keyboard-controller missed the open (see reduceChatKeyboard):
		// the list never heard it either, so the root makes the room instead. A
		// height that merely disagrees with an open it reported is the list's.
		floatingRootStyle: platform === "android" && state.visible && !state.progressTrusted && !controllerOpen ? { paddingBottom: state.height } : undefined,
		dockRiseOverride: platform === "android" ? chatDockRiseOverride(state) : undefined,
		// How far the composer stands above the screen's bottom when the keyboard's
		// own progress cannot be trusted; `undefined` rides it (see KeyboardFollower).
		// A closed keyboard always rests it at the bottom: put away while the app
		// was in the background, the keyboard never ran the animation the follower
		// rides, which stayed at the open height and held the composer up there.
		composerLift: platform === "android" ? (state.visible ? (state.progressTrusted ? undefined : state.height) : 0) : undefined,
	};
}
