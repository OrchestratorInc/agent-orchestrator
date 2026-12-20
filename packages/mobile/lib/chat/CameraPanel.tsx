import { MenuView, type MenuAction, type NativeActionEvent } from "@expo/ui/community/menu";
import { CameraView, type CameraType, type FlashMode } from "expo-camera";
import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSequence, withTiming } from "react-native-reanimated";
import { AppSymbol } from "../AppSymbol";
import { NORMAL_LENS } from "../cameraLens";
import { haptics } from "../haptics";
import { iconSize, onCamera, press, radius, space, stateOpacity, touchTarget } from "../tokens";
import { STANDARD } from "./attachMotion";
import { CAMERA_CAPTURE_FAILED, CAMERA_UNAVAILABLE, type AttachPanelRequest } from "./attachPanelStore";
import { cameraMenuIcons } from "./cameraMenuIcons";
import { pinchedZoom, frameCorners } from "./cameraPanelLayout";
import { ControlGlass } from "./control-glass";
import { PanelStill, useAttachPanel } from "./useAttachPanel";
import { AoError } from "../../../shared/telemetry/ao-error";

/** The shutter's ring and the white button inside it. */
export const SHUTTER_SIZE = 68;
const SHUTTER_RING = 3;
const SHUTTER_GAP = 3;
/** The glass discs either side of the shutter. */
const DISC_SIZE = touchTarget;

const FLASH_MODES: readonly { mode: FlashMode; title: string; icon: keyof typeof cameraMenuIcons }[] = [
	{ mode: "off", title: "Off", icon: "flashOff" },
	{ mode: "auto", title: "Auto", icon: "flashAuto" },
	{ mode: "on", title: "On", icon: "flashOn" },
];

// Kept while the app runs, so the flash stays as it was last set.
let lastFlash: FlashMode = "off";

/**
 * How long the camera gets to start before it is started again, and how many
 * times. Android's camera can be left off by another camera view letting go of
 * it, so a dark preview is restarted rather than left as it is.
 */
const CAMERA_START_WAIT_MS = 3000;
const CAMERA_START_TRIES = 3;
/** The preview fading in from dark once the camera is running. */
const VEIL_OUT_MS = 160;
/** The shutter's blink over the preview, as the photo is taken. */
const BLINK_IN_MS = 40;
const BLINK_OUT_MS = 200;
const BLINK_DEPTH = 0.6;

/**
 * The app's own camera, as ChatGPT draws it: a live preview in a rounded
 * panel over the page it was opened from, with Back, the shutter and a "⋯"
 * menu (flip, flash) along its foot. One tap on the shutter takes the photo
 * with no review step: the picture freezes and flies down into its tile in the
 * composer, where it can be removed. A pinch zooms. It opens, closes and is
 * dragged away as the photos panel is (see ./useAttachPanel).
 */
export function CameraPanel({ request }: { request: AttachPanelRequest }) {
	const panel = useAttachPanel(request);
	const { frame, closing, finish, close, land } = panel;

	const camera = useRef<CameraView>(null);
	const [ready, setReady] = useState(false);
	const [busy, setBusy] = useState(false);
	const [facing, setFacing] = useState<CameraType>("back");
	const [flash, setFlash] = useState<FlashMode>(lastFlash);
	const [zoom, setZoom] = useState(0);
	const zoomAtPinchStart = useRef(0);
	const started = useRef(false);
	// Bumped to start the camera again (see CAMERA_START_WAIT_MS).
	const [cameraTry, setCameraTry] = useState(1);
	const blink = useSharedValue(0);
	// Dark over the preview until the camera is running, so it never shows starting up.
	const veil = useSharedValue(1);

	useEffect(() => {
		if (ready) return;
		const timer = setTimeout(() => {
			if (started.current || closing.value) return;
			if (cameraTry < CAMERA_START_TRIES) setCameraTry(cameraTry + 1);
			else void finish(() => request.reject(new AoError("CAMERA_UNAVAILABLE", CAMERA_UNAVAILABLE)));
		}, CAMERA_START_WAIT_MS);
		return () => clearTimeout(timer);
	}, [cameraTry, closing, finish, ready, request]);

	function onCameraReady() {
		started.current = true;
		setReady(true);
		veil.value = withTiming(0, { duration: VEIL_OUT_MS, easing: STANDARD });
	}

	async function capture() {
		if (!ready || busy || closing.value) return;
		setBusy(true);
		haptics.tap();
		blink.value = withSequence(withTiming(BLINK_DEPTH, { duration: BLINK_IN_MS }), withTiming(0, { duration: BLINK_OUT_MS }));
		try {
			const picture = await camera.current?.takePictureAsync({ quality: 0.82, base64: request.base64, imageType: "jpg", exif: false });
			if (!picture) throw new AoError("CAMERA_CAPTURE_EMPTY", CAMERA_CAPTURE_FAILED);
			const photo = { uri: picture.uri, width: picture.width, height: picture.height, mimeType: "image/jpeg", base64: picture.base64 ?? null };
			void land(photo);
		} catch {
			void finish(() => request.reject(new AoError("CAMERA_CAPTURE_FAILED", CAMERA_CAPTURE_FAILED)));
		}
	}

	const pinch = Gesture.Pinch()
		.runOnJS(true)
		.onStart(() => { zoomAtPinchStart.current = zoom; })
		.onUpdate((event) => setZoom(pinchedZoom(Platform.OS === "ios" ? "ios" : "android", zoomAtPinchStart.current, event.scale)));

	const blinkStyle = useAnimatedStyle(() => ({ opacity: Math.max(blink.value, veil.value) }));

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
		<View style={StyleSheet.absoluteFill} onLayout={panel.onLayout} accessibilityViewIsModal onAccessibilityEscape={() => void panel.returnToMenu()}>
			{/* The page above stays in view; a tap on it closes the camera, as on a sheet. */}
			<Pressable style={StyleSheet.absoluteFill} onPress={close} accessible={false} testID="camera-panel-outside" />
			<Animated.View style={[styles.panel, panel.panelStyle]} testID="camera-panel">
				<Animated.View style={[styles.content, { width: frame.width, height: frame.height, ...frameCorners(frame) }, panel.contentStyle]}>
					<GestureDetector gesture={Gesture.Simultaneous(pinch, panel.drag)}>
						<View style={StyleSheet.absoluteFill} collapsable={false}>
							<CameraView
								key={cameraTry}
								ref={camera}
								style={StyleSheet.absoluteFill}
								facing={facing}
								flash={flash}
								zoom={zoom}
								// iOS opens a multi-lens camera at its widest lens, 0.5x, and switching
								// once it runs shows as a jump. The plain 1x lens, which every iPhone
								// has, is asked for from the start (see ../cameraLens).
								selectedLens={Platform.OS === "ios" && facing === "back" ? NORMAL_LENS : undefined}
								onCameraReady={onCameraReady}
								// Android's own shutter whitens the whole window; the panel blinks instead.
								animateShutter={false}
								// Once running, a mount error is iOS resetting media services, and
								// the camera restarts itself.
								onMountError={() => { if (!started.current) void finish(() => request.reject(new AoError("CAMERA_UNAVAILABLE", CAMERA_UNAVAILABLE))); }}
							/>
						</View>
					</GestureDetector>
					<Animated.View style={[styles.blink, blinkStyle]} pointerEvents="none" />
					<Animated.View style={[styles.controls, { bottom: panel.footGap }, panel.controlsStyle]} pointerEvents="box-none">
						<Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={() => void panel.returnToMenu()} hitSlop={space.xs} style={({ pressed }) => [styles.disc, pressed && styles.pressed]} testID="camera-panel-back">
							<ControlGlass radius={DISC_SIZE / 2} />
							<AppSymbol name="back" size={iconSize.lg} color={onCamera.controlMark} />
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
						<MenuView colorScheme="dark" actions={actions} onPressAction={choose} testID="camera-panel-options">
							{/* The menu answers the tap on its label, so the trigger stays a plain view. */}
							<View accessible accessibilityRole="button" accessibilityLabel="Camera options" style={styles.disc}>
								<ControlGlass radius={DISC_SIZE / 2} />
								<AppSymbol name="moreHorizontal" size={iconSize.lg} color={onCamera.controlMark} />
							</View>
						</MenuView>
					</Animated.View>
				</Animated.View>
			</Animated.View>
			<PanelStill panel={panel} />
		</View>
	);
}

const styles = StyleSheet.create({
	panel: {
		position: "absolute",
		overflow: "hidden",
		borderCurve: "continuous",
	},
	content: {
		position: "absolute",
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
	},
	pressed: { opacity: stateOpacity.pressed },
	blink: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: onCamera.backdrop },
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
