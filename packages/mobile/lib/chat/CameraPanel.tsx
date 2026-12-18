import { MenuView, type MenuAction, type NativeActionEvent } from "@expo/ui/community/menu";
import { CameraView, type CameraType, type FlashMode } from "expo-camera";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { BackHandler, Keyboard, Platform, Pressable, StyleSheet, View, useWindowDimensions, type LayoutChangeEvent } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { Easing, interpolateColor, useAnimatedStyle, useSharedValue, withDelay, withSpring, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { AppSymbol } from "../AppSymbol";
import { pickNormalLens } from "../cameraLens";
import { haptics } from "../haptics";
import { iconSize, onCamera, press, radius, space, stateOpacity, touchTarget } from "../tokens";
import { useReducedMotion } from "../useReducedMotion";
import { WindowOverlay } from "../WindowOverlay";
import { EMPHASIZED_DECELERATE, PANEL_CLOSE_MS, PANEL_OPEN_MS, PANEL_SPRING, PANEL_THROW_MS, REDUCED_FADE_MS, STANDARD } from "./attachMotion";
import { cameraMenuIcons } from "./cameraMenuIcons";
import { cameraPanelFrame, cameraPanelRest, dragShrink, pinchedZoom, shouldDismissDrag, throwTarget, type PanelBox } from "./cameraPanelLayout";
import { CAMERA_CAPTURE_FAILED, CAMERA_UNAVAILABLE, currentCameraPanel, registerCameraPanelHost, subscribeCameraPanel, type CameraPanelRequest } from "./cameraPanelStore";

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
 * over every page. The panel is drawn in the window's overlay, the layer the
 * attach menu's card is in, so it can grow straight out of the card.
 */
export function CameraPanelHost() {
	const request = useSyncExternalStore(subscribeCameraPanel, currentCameraPanel, currentCameraPanel);
	useEffect(() => registerCameraPanelHost(), []);
	// A field left focused would hold the keyboard over the shutter.
	useEffect(() => {
		if (request) Keyboard.dismiss();
	}, [request]);
	if (!request) return null;
	return <WindowOverlay><CameraPanel key={request.id} request={request} /></WindowOverlay>;
}

/** How the panel's fill and contents lead and trail its frame. */
const CONTENT_IN_DELAY_MS = 60;
const CONTENT_IN_MS = 240;
const CONTENT_OUT_MS = 120;
const TINT_MS = 200;
/** Where a panel opened with no card to grow from starts: a little low and faded. */
const RISE_FROM = 48;

/**
 * The app's own camera, as ChatGPT draws it: a live preview in a rounded
 * panel over the page it was opened from, with Close, the shutter and a "⋯"
 * menu (flip, flash) along its foot. One tap on the shutter takes the photo
 * and closes the panel, with no review step: the photo lands in the composer,
 * where it can be removed. A pinch zooms.
 *
 * Opened from the attach menu it grows out of the menu's card, and every way
 * of closing it (Close, a tap outside, Android's back, the shutter) shrinks it
 * back into the composer's plus. It can also be dragged away in any direction:
 * it follows the finger, shrinking as it goes, and let go far or fast enough it
 * is thrown off; otherwise it springs back.
 */
export function CameraPanel({ request }: { request: CameraPanelRequest }) {
	const insets = useSafeAreaInsets();
	const window = useWindowDimensions();
	const [area, setArea] = useState({ width: window.width, height: window.height });
	const ios = Platform.OS === "ios";
	const frame = cameraPanelFrame(area, ios && insets.bottom > 0);
	const rest = cameraPanelRest(frame, area, insets.bottom);
	const reduceMotion = useReducedMotion();
	const { origin } = request;
	const grows = origin !== null && !reduceMotion;

	const camera = useRef<CameraView>(null);
	const [ready, setReady] = useState(false);
	const [busy, setBusy] = useState(false);
	const [facing, setFacing] = useState<CameraType>("back");
	const [flash, setFlash] = useState<FlashMode>(lastFlash);
	const [zoom, setZoom] = useState(0);
	const [lens, setLens] = useState<string | undefined>(undefined);
	const zoomAtPinchStart = useRef(0);
	const started = useRef(false);

	// The frame runs from one box to another as `morph` goes 0 to 1: from the
	// card to the resting panel as it opens, and from there to the plus as it
	// closes. Its fill runs between two colours on `tint` the same way.
	const from = useSharedValue<PanelBox>(grows ? { ...origin.card, corner: origin.cardCorner } : rest);
	const to = useSharedValue<PanelBox>(rest);
	const morph = useSharedValue(grows ? 0 : 1);
	const fromColor = useSharedValue<string>(grows ? origin.cardColor : onCamera.backdrop);
	const toColor = useSharedValue<string>(onCamera.backdrop);
	const tint = useSharedValue(grows ? 0 : 1);
	const content = useSharedValue(grows ? 0 : 1);
	const alpha = useSharedValue(grows ? 1 : 0);
	const tx = useSharedValue(0);
	const ty = useSharedValue(grows || reduceMotion ? 0 : RISE_FROM);
	const scale = useSharedValue(1);
	const closing = useSharedValue(false);
	const armed = useSharedValue(false);

	useEffect(() => {
		if (!grows) {
			alpha.value = withTiming(1, { duration: reduceMotion ? REDUCED_FADE_MS : PANEL_OPEN_MS / 2 });
			if (!reduceMotion) ty.value = ios ? withSpring(0, PANEL_SPRING) : withTiming(0, { duration: PANEL_OPEN_MS, easing: EMPHASIZED_DECELERATE });
			return;
		}
		morph.value = ios ? withSpring(1, PANEL_SPRING) : withTiming(1, { duration: PANEL_OPEN_MS, easing: EMPHASIZED_DECELERATE });
		tint.value = withTiming(1, { duration: TINT_MS, easing: STANDARD });
		content.value = withDelay(CONTENT_IN_DELAY_MS, withTiming(1, { duration: CONTENT_IN_MS, easing: STANDARD }));
		// Runs once, as the panel opens.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// The overlay's own size, once laid out: the window's can leave out the
	// system bars on Android.
	useEffect(() => {
		if (!closing.value) to.value = rest;
	}, [rest.x, rest.y, rest.width, rest.height, rest.corner]); // eslint-disable-line react-hooks/exhaustive-deps
	const onLayout = (event: LayoutChangeEvent) => {
		const { width, height } = event.nativeEvent.layout;
		if (width !== area.width || height !== area.height) setArea({ width, height });
	};

	/**
	 * Closes the panel, shrinking it into the plus (or fading it, with no plus
	 * to go to or under reduced motion), then settles the request: the photo
	 * reaches the composer as the panel lands in it.
	 */
	const finish = useCallback(async (settle: () => void) => {
		if (closing.value) return;
		closing.value = true;
		const done = () => scheduleOnRN(settle);
		const button = origin && !reduceMotion ? await origin.measureButton() : null;
		if (!button) {
			alpha.value = withTiming(0, { duration: REDUCED_FADE_MS }, done);
			if (!reduceMotion) scale.value = withTiming(0.92, { duration: REDUCED_FADE_MS });
			return;
		}
		// From wherever the frame is now.
		const k = morph.value;
		const a = from.value;
		const b = to.value;
		from.value = {
			x: a.x + (b.x - a.x) * k,
			y: a.y + (b.y - a.y) * k,
			width: a.width + (b.width - a.width) * k,
			height: a.height + (b.height - a.height) * k,
			corner: a.corner + (b.corner - a.corner) * k,
		};
		to.value = { ...button, corner: Math.min(button.width, button.height) / 2 };
		morph.value = 0;
		fromColor.value = onCamera.backdrop;
		toColor.value = origin!.buttonColor;
		tint.value = 0;
		content.value = withTiming(0, { duration: CONTENT_OUT_MS, easing: STANDARD });
		tint.value = withDelay(CONTENT_OUT_MS / 2, withTiming(1, { duration: TINT_MS, easing: STANDARD }));
		morph.value = withTiming(1, { duration: PANEL_CLOSE_MS, easing: STANDARD }, done);
		// The last of it fades into the plus, which is drawn under it.
		alpha.value = withDelay(PANEL_CLOSE_MS * 0.7, withTiming(0, { duration: PANEL_CLOSE_MS * 0.3 }));
	}, [alpha, closing, content, from, fromColor, ios, morph, origin, reduceMotion, scale, tint, to, toColor]);

	const close = useCallback(() => void finish(() => request.resolve(null)), [finish, request]);

	useEffect(() => {
		const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
			close();
			return true;
		});
		return () => subscription.remove();
	}, [close]);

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
		if (!ready || busy || closing.value) return;
		setBusy(true);
		haptics.tap();
		try {
			const picture = await camera.current?.takePictureAsync({ quality: 0.82, base64: request.base64, imageType: "jpg", exif: false });
			if (!picture) throw new Error(CAMERA_CAPTURE_FAILED);
			const photo = { uri: picture.uri, width: picture.width, height: picture.height, mimeType: "image/jpeg", base64: picture.base64 ?? null };
			void finish(() => request.resolve(photo));
		} catch {
			void finish(() => request.reject(new Error(CAMERA_CAPTURE_FAILED)));
		}
	}

	const pinch = Gesture.Pinch()
		.runOnJS(true)
		.onStart(() => { zoomAtPinchStart.current = zoom; })
		.onUpdate((event) => setZoom(pinchedZoom(Platform.OS === "ios" ? "ios" : "android", zoomAtPinchStart.current, event.scale)));

	// A tick as the drag crosses the point where letting go closes, both ways.
	const tick = () => haptics.select();
	const thrown = () => {
		request.resolve(null);
	};
	const springBack = () => {
		"worklet";
		armed.value = false;
		tx.value = withSpring(0, PANEL_SPRING);
		ty.value = withSpring(0, PANEL_SPRING);
		scale.value = withSpring(1, PANEL_SPRING);
	};
	const drag = Gesture.Pan()
		.maxPointers(1)
		.minDistance(space.sm)
		.onUpdate((event) => {
			if (closing.value) return;
			tx.value = event.translationX;
			ty.value = event.translationY;
			scale.value = dragShrink(event.translationX, event.translationY);
			const past = shouldDismissDrag(event.translationX, event.translationY, 0, 0);
			if (past !== armed.value) {
				armed.value = past;
				scheduleOnRN(tick);
			}
		})
		.onEnd((event) => {
			if (closing.value) return;
			if (!shouldDismissDrag(event.translationX, event.translationY, event.velocityX, event.velocityY)) {
				springBack();
				return;
			}
			closing.value = true;
			const target = throwTarget(event.translationX, event.translationY, event.velocityX, event.velocityY);
			const out = { duration: PANEL_THROW_MS, easing: Easing.out(Easing.quad) };
			tx.value = withTiming(target.x, out);
			ty.value = withTiming(target.y, out);
			scale.value = withTiming(0.8, out);
			alpha.value = withTiming(0, out, () => scheduleOnRN(thrown));
		})
		.onFinalize((_event, success) => {
			if (!success && !closing.value) springBack();
		});

	const panelStyle = useAnimatedStyle(() => {
		const a = from.value;
		const b = to.value;
		const k = morph.value;
		return {
			left: a.x + (b.x - a.x) * k,
			top: a.y + (b.y - a.y) * k,
			width: a.width + (b.width - a.width) * k,
			height: a.height + (b.height - a.height) * k,
			borderRadius: Math.max(0, a.corner + (b.corner - a.corner) * k),
			backgroundColor: interpolateColor(tint.value, [0, 1], [fromColor.value, toColor.value]),
			opacity: alpha.value,
			transform: [{ translateX: tx.value }, { translateY: ty.value }, { scale: scale.value }],
		};
	});
	// The camera keeps its resting size while the frame around it grows and
	// shrinks, centred in it: the frame reveals it rather than squeezing it.
	const contentStyle = useAnimatedStyle(() => {
		const a = from.value;
		const b = to.value;
		const k = morph.value;
		return {
			left: (a.width + (b.width - a.width) * k - frame.width) / 2,
			top: (a.height + (b.height - a.height) * k - frame.height) / 2,
			opacity: content.value,
		};
	});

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
		<View style={StyleSheet.absoluteFill} onLayout={onLayout} accessibilityViewIsModal onAccessibilityEscape={close}>
			{/* The page above stays in view; a tap on it closes the camera, as on a sheet. */}
			<Pressable style={StyleSheet.absoluteFill} onPress={close} accessible={false} testID="camera-panel-outside" />
			<Animated.View style={[styles.panel, panelStyle]} testID="camera-panel">
				<Animated.View style={[styles.content, { width: frame.width, height: frame.height, borderRadius: frame.corner }, contentStyle]}>
					<GestureDetector gesture={Gesture.Simultaneous(pinch, drag)}>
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
								onMountError={() => { if (!started.current) void finish(() => request.reject(new Error(CAMERA_UNAVAILABLE))); }}
							/>
						</View>
					</GestureDetector>
					<View style={styles.controls} pointerEvents="box-none">
						<Pressable accessibilityRole="button" accessibilityLabel="Close camera" onPress={close} hitSlop={space.xs} style={({ pressed }) => [styles.disc, pressed && styles.pressed]} testID="camera-panel-close">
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
								<AppSymbol name="moreHorizontal" size={iconSize.lg} color={onCamera.controlMark} />
							</View>
						</MenuView>
					</View>
				</Animated.View>
			</Animated.View>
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
		backgroundColor: onCamera.control,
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
