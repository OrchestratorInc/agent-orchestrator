import { MenuView, type MenuAction, type NativeActionEvent } from "@expo/ui/community/menu";
import { CameraView, type CameraType, type FlashMode } from "expo-camera";
import { Image } from "expo-image";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { BackHandler, Keyboard, Platform, Pressable, StyleSheet, View, useWindowDimensions, type LayoutChangeEvent } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { Easing, interpolateColor, useAnimatedStyle, useSharedValue, withDelay, withSequence, withSpring, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { AppSymbol } from "../AppSymbol";
import { NORMAL_LENS } from "../cameraLens";
import { haptics } from "../haptics";
import { iconSize, onCamera, press, radius, space, stateOpacity, touchTarget } from "../tokens";
import { useReducedMotion } from "../useReducedMotion";
import { WindowOverlay } from "../WindowOverlay";
import { EMPHASIZED_DECELERATE, PANEL_CLOSE_MS, PANEL_OPEN_MS, PANEL_SPRING, PANEL_THROW_MS, PHOTO_FREEZE_MS, PHOTO_HANDOFF_MS, PHOTO_LAND_MS, PHOTO_LAND_SPRING, REDUCED_FADE_MS, STANDARD } from "./attachMotion";
import { cameraMenuIcons } from "./cameraMenuIcons";
import { cameraPanelFrame, cameraPanelRest, dragOffset, dragShrink, pinchedZoom, shouldDismissDrag, throwTarget, type PanelBox } from "./cameraPanelLayout";
import { CAMERA_CAPTURE_FAILED, CAMERA_UNAVAILABLE, currentCameraPanel, registerCameraPanelHost, subscribeCameraPanel, type CameraPanelRequest, type CapturedPhoto } from "./cameraPanelStore";
import { endPhotoLanding, expectPhotoLanding, landingTileShown } from "./photoLanding";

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
/** How long a photo waits for its tile in the composer before going into the plus instead. */
const LANDING_WAIT_MS = 700;
/** How long the panel may wait for the tile to draw the photo before fading off it. */
const TILE_SHOWN_WAIT_MS = 250;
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
 * panel over the page it was opened from, with Close, the shutter and a "⋯"
 * menu (flip, flash) along its foot. One tap on the shutter takes the photo
 * with no review step: the picture freezes and flies down into its tile in the
 * composer, where it can be removed. A pinch zooms.
 *
 * Opened from the attach menu it grows out of the menu's card, and closing it
 * (Close, a tap outside, Android's back) shrinks it back into the composer's
 * plus. It can also be dragged down, or towards a bottom corner, to close: it
 * follows the finger, shrinking as it goes, and let go far or fast enough it
 * is thrown off; otherwise it springs back. It never moves up.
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
	const zoomAtPinchStart = useRef(0);
	const started = useRef(false);
	// Bumped to start the camera again (see CAMERA_START_WAIT_MS).
	const [cameraTry, setCameraTry] = useState(1);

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
	// The photo just taken, drawn over the camera while it flies to the composer.
	const [still, setStill] = useState<string | null>(null);
	const stillAlpha = useSharedValue(0);
	const landing = useRef(false);
	// While it flies, the camera scales with the frame rather than being cropped by it.
	const flying = useSharedValue(false);
	const controlsAlpha = useSharedValue(1);
	const blink = useSharedValue(0);
	// Dark over the preview until the camera is running, so it never shows starting up.
	const veil = useSharedValue(1);
	useEffect(() => () => { if (landing.current) endPhotoLanding(); }, []);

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

	/** Sends the frame from wherever it is now towards `box`, from morph 0. */
	const retarget = useCallback((box: PanelBox) => {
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
		to.value = box;
		morph.value = 0;
	}, [from, morph, to]);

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
		retarget({ ...button, corner: Math.min(button.width, button.height) / 2 });
		fromColor.value = onCamera.backdrop;
		toColor.value = origin!.buttonColor;
		tint.value = 0;
		content.value = withTiming(0, { duration: CONTENT_OUT_MS, easing: STANDARD });
		tint.value = withDelay(CONTENT_OUT_MS / 2, withTiming(1, { duration: TINT_MS, easing: STANDARD }));
		morph.value = withTiming(1, { duration: PANEL_CLOSE_MS, easing: STANDARD }, done);
		// The last of it fades into the plus, which is drawn under it.
		alpha.value = withDelay(PANEL_CLOSE_MS * 0.7, withTiming(0, { duration: PANEL_CLOSE_MS * 0.3 }));
	}, [alpha, closing, content, fromColor, morph, origin, reduceMotion, retarget, scale, tint, toColor]);

	const close = useCallback(() => void finish(() => request.resolve(null)), [finish, request]);

	useEffect(() => {
		const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
			close();
			return true;
		});
		return () => subscription.remove();
	}, [close]);

	useEffect(() => {
		if (ready) return;
		const timer = setTimeout(() => {
			if (started.current || closing.value) return;
			if (cameraTry < CAMERA_START_TRIES) setCameraTry(cameraTry + 1);
			else void finish(() => request.reject(new Error(CAMERA_UNAVAILABLE)));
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
			if (!picture) throw new Error(CAMERA_CAPTURE_FAILED);
			const photo = { uri: picture.uri, width: picture.width, height: picture.height, mimeType: "image/jpeg", base64: picture.base64 ?? null };
			void land(photo);
		} catch {
			void finish(() => request.reject(new Error(CAMERA_CAPTURE_FAILED)));
		}
	}

	/**
	 * Carries the photo to the composer: the composer is handed the photo and
	 * adds its tile (hidden for now), and the panel flies onto that tile, the
	 * camera scaling down with it and the photo itself fading in over it as soon
	 * as it is drawn. Once there it fades off the tile, which by then shows the
	 * photo. With no tile to land on it goes into the plus instead.
	 */
	async function land(photo: CapturedPhoto) {
		if (closing.value) return;
		if (reduceMotion) {
			void finish(() => request.resolve(photo));
			return;
		}
		closing.value = true;
		controlsAlpha.value = withTiming(0, { duration: PHOTO_FREEZE_MS });
		setStill(photo.uri);
		landing.current = true;
		const arriving = expectPhotoLanding(LANDING_WAIT_MS);
		request.deliver(photo);
		const spot = await arriving;
		if (!spot) {
			landing.current = false;
			endPhotoLanding();
			closing.value = false;
			void finish(() => request.resolve(null));
			return;
		}
		const release = () => request.resolve(null);
		const handOff = async () => {
			await landingTileShown(TILE_SHOWN_WAIT_MS);
			landing.current = false;
			endPhotoLanding();
			alpha.value = withTiming(0, { duration: PHOTO_HANDOFF_MS }, () => scheduleOnRN(release));
		};
		// Scheduled by reference: a function made inside a worklet can't run on the JS thread.
		const handOffSoon = () => void handOff();
		const arrived = (finished?: boolean) => {
			"worklet";
			if (finished) scheduleOnRN(handOffSoon);
		};
		flying.value = true;
		retarget(spot);
		morph.value = ios ? withSpring(1, PHOTO_LAND_SPRING, arrived) : withTiming(1, { duration: PHOTO_LAND_MS, easing: STANDARD }, arrived);
	}
	const onStillShown = () => {
		stillAlpha.value = withTiming(1, { duration: PHOTO_FREEZE_MS });
	};

	const pinch = Gesture.Pinch()
		.runOnJS(true)
		.onStart(() => { zoomAtPinchStart.current = zoom; })
		.onUpdate((event) => setZoom(pinchedZoom(Platform.OS === "ios" ? "ios" : "android", zoomAtPinchStart.current, event.scale)));

	// A tick as the drag crosses the point where letting go closes, both ways.
	// The panel follows the finger down and across, never above where it rests.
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
			const offset = dragOffset(event.translationX, event.translationY);
			tx.value = offset.x;
			ty.value = offset.y;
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
		const width = a.width + (b.width - a.width) * k;
		const height = a.height + (b.height - a.height) * k;
		return {
			left: (width - frame.width) / 2,
			top: (height - frame.height) / 2,
			opacity: content.value,
			// Flying to a tile, it fills the frame as the tile's picture does.
			transform: [{ scale: flying.value ? Math.max(width / frame.width, height / frame.height) : 1 }],
		};
	});
	const controlsStyle = useAnimatedStyle(() => ({ opacity: controlsAlpha.value }));
	const blinkStyle = useAnimatedStyle(() => ({ opacity: Math.max(blink.value, veil.value) }));

	// The still fills the frame as it shrinks, so the photo itself goes into the tile.
	const stillStyle = useAnimatedStyle(() => ({ opacity: stillAlpha.value * content.value }));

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
								onMountError={() => { if (!started.current) void finish(() => request.reject(new Error(CAMERA_UNAVAILABLE))); }}
							/>
						</View>
					</GestureDetector>
					<Animated.View style={[styles.blink, blinkStyle]} pointerEvents="none" />
					<Animated.View style={[styles.controls, controlsStyle]} pointerEvents="box-none">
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
					</Animated.View>
				</Animated.View>
				{still ? (
					<Animated.View style={[StyleSheet.absoluteFill, stillStyle]} pointerEvents="none" testID="camera-panel-still">
						<Image source={{ uri: still }} contentFit="cover" style={StyleSheet.absoluteFill} onDisplay={onStillShown} accessibilityIgnoresInvertColors />
					</Animated.View>
				) : null}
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
