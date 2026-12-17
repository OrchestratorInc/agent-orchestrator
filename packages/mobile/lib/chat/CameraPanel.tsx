import { MenuView, type MenuAction, type NativeActionEvent } from "@expo/ui/community/menu";
import { CameraView, type CameraType, type FlashMode } from "expo-camera";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Keyboard, Modal, Platform, Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppSymbol } from "../AppSymbol";
import { pickNormalLens } from "../cameraLens";
import { haptics } from "../haptics";
import { iconSize, onCamera, onImage, press, radius, space, stateOpacity, touchTarget } from "../tokens";
import { useReducedMotion } from "../useReducedMotion";
import { cameraMenuIcons } from "./cameraMenuIcons";
import { cameraPanelFrame, PANEL_INSET, pinchedZoom } from "./cameraPanelLayout";
import { CAMERA_CAPTURE_FAILED, CAMERA_UNAVAILABLE, currentCameraPanel, subscribeCameraPanel, type CameraPanelRequest } from "./cameraPanelStore";

/** The shutter's ring and the white button inside it. */
export const SHUTTER_SIZE = 68;
const SHUTTER_RING = 3;
const SHUTTER_GAP = 3;
/** The dark discs either side of the shutter. */
const DISC_SIZE = touchTarget;

const FLASH_MODES: readonly { mode: FlashMode; title: string; icon: keyof typeof cameraMenuIcons }[] = [
	{ mode: "off", title: "Off", icon: "flashOff" },
	{ mode: "auto", title: "Auto", icon: "flashAuto" },
	{ mode: "on", title: "On", icon: "flashOn" },
];

// Kept while the app runs, so the flash stays as it was last set.
let lastFlash: FlashMode = "off";

/**
 * Answers takeAttachmentPhoto's requests (see ./cameraPanelStore). Mount once,
 * over every page: the panel is a modal so it covers sheets as well.
 */
export function CameraPanelHost() {
	const request = useSyncExternalStore(subscribeCameraPanel, currentCameraPanel, currentCameraPanel);
	const reduceMotion = useReducedMotion();
	// The keyboard's window sits above a modal's, so a field left focused would
	// cover the shutter.
	useEffect(() => {
		if (request) Keyboard.dismiss();
	}, [request]);
	return (
		<Modal
			visible={request !== null}
			transparent
			animationType={reduceMotion ? "fade" : "slide"}
			statusBarTranslucent
			navigationBarTranslucent
			onRequestClose={() => request?.resolve(null)}
		>
			{/* A modal is a window of its own on Android, outside the app's gesture root. */}
			<GestureHandlerRootView style={styles.fill}>
				{request ? <CameraPanel key={request.id} request={request} /> : null}
			</GestureHandlerRootView>
		</Modal>
	);
}

/**
 * The app's own camera, as ChatGPT draws it: a live preview in a panel that
 * rises from the foot of the screen over the page it was opened from, with
 * Close, the shutter and a "⋯" menu (flip, flash) along its foot. One tap on
 * the shutter takes the photo and closes the panel, with no review step: the
 * photo lands in the composer, where it can be removed. A pinch zooms.
 */
export function CameraPanel({ request }: { request: CameraPanelRequest }) {
	const insets = useSafeAreaInsets();
	const screen = useWindowDimensions();
	const frame = cameraPanelFrame(screen, Platform.OS === "ios" && insets.bottom > 0);
	const camera = useRef<CameraView>(null);
	const [ready, setReady] = useState(false);
	const [busy, setBusy] = useState(false);
	const [facing, setFacing] = useState<CameraType>("back");
	const [flash, setFlash] = useState<FlashMode>(lastFlash);
	const [zoom, setZoom] = useState(0);
	const [lens, setLens] = useState<string | undefined>(undefined);
	const zoomAtPinchStart = useRef(0);
	const started = useRef(false);

	const close = () => request.resolve(null);

	async function onCameraReady() {
		started.current = true;
		setReady(true);
		// iOS opens a multi-lens camera at its widest lens, 0.5x; the photo is
		// meant to show what the eye sees (see ../cameraLens).
		if (Platform.OS !== "ios" || lens) return;
		try {
			setLens(pickNormalLens((await camera.current?.getAvailableLensesAsync()) ?? []));
		} catch {
			/* keep the native default */
		}
	}

	async function capture() {
		if (!ready || busy) return;
		setBusy(true);
		haptics.tap();
		try {
			const picture = await camera.current?.takePictureAsync({ quality: 0.82, base64: request.base64, imageType: "jpg", exif: false });
			if (!picture) throw new Error(CAMERA_CAPTURE_FAILED);
			request.resolve({ uri: picture.uri, width: picture.width, height: picture.height, mimeType: "image/jpeg", base64: picture.base64 ?? null });
		} catch {
			request.reject(new Error(CAMERA_CAPTURE_FAILED));
		}
	}

	const pinch = Gesture.Pinch()
		.runOnJS(true)
		.onStart(() => { zoomAtPinchStart.current = zoom; })
		.onUpdate((event) => setZoom(pinchedZoom(Platform.OS === "ios" ? "ios" : "android", zoomAtPinchStart.current, event.scale)));

	// The front camera has no flash to set.
	const actions: MenuAction[] = [
		{ id: "flip", title: "Flip Camera", image: cameraMenuIcons.flip },
		...(facing === "back" ? [{
			id: "flash",
			title: "Flash",
			displayInline: true,
			subactions: FLASH_MODES.map(({ mode, title, icon }): MenuAction => ({ id: `flash-${mode}`, title, image: cameraMenuIcons[icon], state: flash === mode ? "on" : "off" })),
		} satisfies MenuAction] : []),
	];
	const choose = (event: NativeActionEvent) => {
		const id = event.nativeEvent.event;
		if (id === "flip") {
			setFacing((side) => (side === "back" ? "front" : "back"));
			setZoom(0);
			return;
		}
		const picked = FLASH_MODES.find(({ mode }) => id === `flash-${mode}`);
		if (picked) {
			lastFlash = picked.mode;
			setFlash(picked.mode);
		}
	};

	return (
		<View style={styles.fill} accessibilityViewIsModal onAccessibilityEscape={close}>
			{/* The page above stays in view; a tap on it closes the camera, as on a sheet. */}
			<Pressable style={styles.fill} onPress={close} accessible={false} testID="camera-panel-outside" />
			<View
				style={[styles.panel, { width: frame.width, height: frame.height, borderRadius: frame.corner, marginBottom: PANEL_INSET + (frame.corner === radius.xxl ? insets.bottom : 0) }]}
				testID="camera-panel"
			>
				<GestureDetector gesture={pinch}>
					<View style={StyleSheet.absoluteFill} collapsable={false}>
						<CameraView
							ref={camera}
							style={StyleSheet.absoluteFill}
							facing={facing}
							flash={flash}
							zoom={zoom}
							selectedLens={facing === "back" ? lens : undefined}
							onCameraReady={onCameraReady}
							// Once running, a mount error is iOS resetting media services, and
							// the camera restarts itself.
							onMountError={() => { if (!started.current) request.reject(new Error(CAMERA_UNAVAILABLE)); }}
						/>
					</View>
				</GestureDetector>
				<View style={styles.controls} pointerEvents="box-none">
					<Pressable accessibilityRole="button" accessibilityLabel="Close camera" onPress={close} hitSlop={space.xs} style={({ pressed }) => [styles.disc, pressed && styles.pressed]} testID="camera-panel-close">
						<AppSymbol name="back" size={iconSize.lg} color={onImage.mark} />
					</Pressable>
					<Pressable
						accessibilityRole="button"
						accessibilityLabel="Take photo"
						accessibilityState={{ disabled: !ready || busy }}
						disabled={!ready || busy}
						onPress={() => void capture()}
						style={styles.shutterRing}
						testID="camera-panel-shutter"
					>
						{({ pressed }) => <View style={[styles.shutter, (pressed || busy) && styles.shutterPressed]} />}
					</Pressable>
					<MenuView title="Camera" colorScheme="dark" actions={actions} onPressAction={choose} testID="camera-panel-options">
						{/* The menu answers the tap on its label, so the trigger stays a plain view. */}
						<View accessible accessibilityRole="button" accessibilityLabel="Camera options" style={styles.disc}>
							<AppSymbol name="moreHorizontal" size={iconSize.lg} color={onImage.mark} />
						</View>
					</MenuView>
				</View>
			</View>
		</View>
	);
}

const styles = StyleSheet.create({
	fill: { flex: 1 },
	panel: {
		alignSelf: "center",
		overflow: "hidden",
		borderCurve: "continuous",
		backgroundColor: onCamera.backdrop,
	},
	controls: {
		position: "absolute",
		left: space.xl,
		right: space.xl,
		bottom: space.xxl,
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
	},
	disc: {
		width: DISC_SIZE,
		height: DISC_SIZE,
		borderRadius: radius.pill,
		alignItems: "center",
		justifyContent: "center",
		backgroundColor: onImage.disc,
	},
	pressed: { opacity: stateOpacity.pressed },
	shutterRing: {
		width: SHUTTER_SIZE,
		height: SHUTTER_SIZE,
		borderRadius: radius.pill,
		borderWidth: SHUTTER_RING,
		borderColor: onCamera.shutterRing,
		alignItems: "center",
		justifyContent: "center",
	},
	shutter: {
		width: SHUTTER_SIZE - (SHUTTER_RING + SHUTTER_GAP) * 2,
		height: SHUTTER_SIZE - (SHUTTER_RING + SHUTTER_GAP) * 2,
		borderRadius: radius.pill,
		backgroundColor: onCamera.shutter,
	},
	shutterPressed: { transform: [{ scale: press.scale - 0.06 }], opacity: press.opacity },
});
