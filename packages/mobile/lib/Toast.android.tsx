import { Host, SnackbarHost, type SnackbarHostRef } from "@expo/ui/jetpack-compose";
import { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useThemeState } from "./ThemeProvider";
import type { ToastHostProps } from "./Toast.types";
import { gutter, space } from "./tokens";

export type { ToastController, ToastDuration, ToastHostProps, ToastMessage, ToastOptions, ToastTone } from "./Toast.types";

/**
 * The Android transient message: Material 3's own Snackbar, in the system's
 * colours, with Compose's timing, motion and TalkBack announcement.
 *
 * The host stays mounted and takes the snackbar's height, so it covers nothing
 * while no message is up. While one is up (or queued) the snackbar takes the
 * touches over itself, as a native one does: a dismissible one's close button
 * needs them, and so does TalkBack's explore-by-touch, to find any message.
 * Compose queues a message shown while another is up and cannot take one down
 * early, so `hide` has no effect on a snackbar already showing, except a
 * persistent one: that is taken down by remounting the host.
 */
export function ToastHost({ toast, bottomOffset }: ToastHostProps) {
	const { scheme } = useThemeState();
	const insets = useSafeAreaInsets();
	const snackbar = useRef<SnackbarHostRef>(null);
	// Snackbars that Compose has not finished with, on screen or queued.
	const [pending, setPending] = useState(0);
	// A new key remounts the host, which takes down whatever it shows.
	const [hostKey, setHostKey] = useState(0);
	// The persistent snackbar Compose is still showing, if any.
	const persistentOpen = useRef<number | null>(null);
	const { current, hide } = toast;

	// Compose can't take down a snackbar it shows, so a persistent one the app
	// cleared (it no longer applies) goes with its host, and the count of what
	// Compose holds starts again from none. The old host's snackbars still
	// settle ("dismissed", from Expo's view as it is disposed): each carries the
	// host it was shown on, and an older host's settling counts for nothing.
	const hostGeneration = useRef(0);
	const previous = useRef(current);
	useEffect(() => {
		const was = previous.current;
		previous.current = current;
		// Only the persistent message itself being cleared: a newer message ending
		// leaves a persistent one the person hasn't closed.
		if (current || !was || was.id !== persistentOpen.current) return;
		persistentOpen.current = null;
		hostGeneration.current++;
		setPending(0);
		setHostKey((key) => key + 1);
	}, [current]);

	useEffect(() => {
		if (!current) return;
		const shown = snackbar.current?.showSnackbar(current.persistent
			? { message: current.text, duration: "indefinite", withDismissAction: true }
			: { message: current.text, duration: current.duration, withDismissAction: current.dismissible });
		if (!shown) return;
		setPending((count) => count + 1);
		if (current.persistent) persistentOpen.current = current.id;
		const generation = hostGeneration.current;
		const done = () => {
			if (generation !== hostGeneration.current) return;
			if (persistentOpen.current === current.id) persistentOpen.current = null;
			hide(current.id);
			setPending((count) => Math.max(0, count - 1));
		};
		shown.then(done, done);
	}, [current, hide]);

	return (
		// The Compose host ignores `pointerEvents`, so this view decides whether
		// touches, and the hover events explore-by-touch rides on, reach the
		// snackbar. Not collapsable: flattening it away when it turns touchable
		// would move the host, and the snackbar with it.
		<View
			collapsable={false}
			pointerEvents={pending > 0 ? "box-none" : "none"}
			style={[styles.anchor, { bottom: bottomOffset ?? insets.bottom + space.xl }]}
		>
			<Host
				matchContents={{ vertical: true }}
				// The screen places the snackbar, so it does not also lift itself over
				// the keyboard: the same offset holds on both platforms.
				ignoreSafeAreaKeyboardInsets
				colorScheme={scheme}
			>
				<SnackbarHost key={hostKey} ref={snackbar} />
			</Host>
		</View>
	);
}

const styles = StyleSheet.create({
	anchor: { position: "absolute", left: gutter, right: gutter },
});
