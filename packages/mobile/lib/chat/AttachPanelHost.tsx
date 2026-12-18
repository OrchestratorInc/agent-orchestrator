import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Keyboard, Platform, StyleSheet, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { OverKeyboardView } from "react-native-keyboard-controller";
import { WindowOverlay } from "../WindowOverlay";
import { currentAttachPanel, markAttachPanelDrawn, registerAttachPanelHost, subscribeAttachPanel, type AttachPanelRequest } from "./attachPanelStore";
import { CameraPanel } from "./CameraPanel";
import { PhotoPanel } from "./PhotoPanel";

/**
 * Answers takeAttachmentPhoto's and pickAttachmentPhotos' requests (see
 * ./attachPanelStore) with the camera or the recent photos panel. Mount once,
 * over every page.
 */
export function AttachPanelHost() {
	const request = useSyncExternalStore(subscribeAttachPanel, currentAttachPanel, currentAttachPanel);
	useEffect(() => registerAttachPanelHost(), []);
	if (!request) return null;
	return <AttachPanelLayer key={request.id} request={request} />;
}

/**
 * Where the panel is drawn. With the keyboard up it goes over the keyboard, in
 * a window of its own (keyboard-controller's), and the keyboard stays where it
 * is under it: going back, the keyboard is still there, as in Codex, rather
 * than going down as the panel opens and coming up again after. Otherwise it
 * is drawn in the window's overlay, the layer the attach menu's card is in.
 * Either way it grows straight out of the card.
 */
function AttachPanelLayer({ request }: { request: AttachPanelRequest }) {
	// Decided as the panel opens: the keyboard can't move while it is covered.
	const [overKeyboard] = useState(() => Keyboard.isVisible());
	const panel = request.kind === "photos" ? <PhotoPanel request={request} /> : <CameraPanel request={request} />;

	// In the overlay the panel shows in the same frame as the card it replaces.
	useLayoutEffect(() => {
		if (!overKeyboard) markAttachPanelDrawn(request.id);
	}, [overKeyboard, request.id]);
	// A keyboard on its way up as the panel opened would come up over it.
	useEffect(() => {
		if (!overKeyboard) Keyboard.dismiss();
	}, [overKeyboard]);
	// On iOS the panel is drawn in the keyboard's own window, which hides as
	// the keyboard goes down: should anything put it down under the panel, the
	// panel would be gone from the screen while still open. It closes instead.
	useEffect(() => {
		if (!overKeyboard || Platform.OS !== "ios") return;
		const hidden = Keyboard.addListener("keyboardDidHide", () => request.resolve(null));
		return () => hidden.remove();
	}, [overKeyboard, request]);

	// Over the keyboard the window can show a frame or two after it is laid out.
	const frame = useRef<number | null>(null);
	useEffect(() => () => {
		if (frame.current !== null) cancelAnimationFrame(frame.current);
	}, []);
	const onLaidOut = () => {
		if (frame.current !== null) return;
		frame.current = requestAnimationFrame(() => {
			frame.current = requestAnimationFrame(() => markAttachPanelDrawn(request.id));
		});
	};

	if (!overKeyboard) return <WindowOverlay>{panel}</WindowOverlay>;
	return (
		<>
			{/* Keeps screen readers off the pages under it, as the overlay does. */}
			<WindowOverlay>
				<View style={StyleSheet.absoluteFill} pointerEvents="none" />
			</WindowOverlay>
			<OverKeyboardView visible>
				<GestureHandlerRootView style={styles.window} onLayout={onLaidOut} testID="attach-panel-over-keyboard">
					{panel}
				</GestureHandlerRootView>
			</OverKeyboardView>
		</>
	);
}

const styles = StyleSheet.create({
	window: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
});
