import { Image } from "expo-image";
import { useCallback, useEffect, useRef, useState } from "react";
import { BackHandler, Platform, StyleSheet, useWindowDimensions, type LayoutChangeEvent } from "react-native";
import { Gesture } from "react-native-gesture-handler";
import Animated, { Easing, interpolateColor, useAnimatedStyle, useSharedValue, withDelay, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { haptics } from "../haptics";
import { onCamera, space } from "../tokens";
import { useReducedMotion } from "../useReducedMotion";
import { EMPHASIZED_DECELERATE, PANEL_CLOSE_MS, PANEL_OPEN_MS, PANEL_SPRING, PANEL_THROW_MS, PHOTO_FREEZE_MS, PHOTO_HANDOFF_MS, PHOTO_LAND_MS, PHOTO_LAND_SPRING, REDUCED_FADE_MS, STANDARD } from "./attachMotion";
import type { AttachPanelRequest, CapturedPhoto } from "./attachPanelStore";
import { cameraPanelFrame, cameraPanelRest, dragOffset, dragShrink, shouldDismissDrag, throwTarget, type PanelBox } from "./cameraPanelLayout";
import { endPhotoLanding, expectPhotoLanding, landingTileShown } from "./photoLanding";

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
 * The motion the attach panels (the camera, the recent photos) share, as
 * ChatGPT draws them: a rounded panel over the page it was opened from.
 *
 * Opened from the attach menu it grows out of the menu's card, and closing it
 * (a tap outside, Android's back, the panel's own Close) shrinks it back into
 * the composer's plus. It can also be dragged down, or towards a bottom
 * corner, to close: it follows the finger, shrinking as it goes, and let go
 * far or fast enough it is thrown off; otherwise it springs back. It never
 * moves up. A photo it hands over flies down into its tile in the composer.
 *
 * `scrollOffset` is a list inside the panel's scroll position: while the list
 * is scrolled the drag scrolls it, and only once it is back at its top does
 * the panel follow the finger.
 */
export function useAttachPanel(request: AttachPanelRequest, { scrollOffset }: { scrollOffset?: SharedValue<number> } = {}) {
	const insets = useSafeAreaInsets();
	const window = useWindowDimensions();
	const [area, setArea] = useState({ width: window.width, height: window.height });
	const ios = Platform.OS === "ios";
	const frame = cameraPanelFrame(area, ios && insets.bottom > 0);
	const rest = cameraPanelRest(frame, area, insets.bottom);
	const reduceMotion = useReducedMotion();
	const { origin } = request;
	const grows = origin !== null && !reduceMotion;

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
	// Where the finger was when a scrolled list reached its top, so the panel
	// starts following from there rather than jumping; and whether it did.
	const dragBase = useSharedValue({ x: 0, y: 0 });
	const dragScrolled = useSharedValue(false);
	// The photo being handed over, drawn over the panel while it flies to the composer.
	const [still, setStill] = useState<string | null>(null);
	const stillAlpha = useSharedValue(0);
	const held = useRef(false);
	const landing = useRef(false);
	// While it flies, the content scales with the frame rather than being cropped by it.
	const flying = useSharedValue(false);
	const controlsAlpha = useSharedValue(1);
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
	 * to go to or under reduced motion), then settles the request.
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

	/**
	 * Freezes the panel on a photo about to be handed over: the controls fade
	 * and the photo fades in over the panel once drawn. Nothing else answers
	 * from then on. False when the panel is already closing.
	 */
	const hold = useCallback((uri: string) => {
		if (closing.value) return false;
		closing.value = true;
		held.current = true;
		controlsAlpha.value = withTiming(0, { duration: PHOTO_FREEZE_MS });
		setStill(uri);
		return true;
	}, [closing, controlsAlpha]);

	/** After a hold that came to nothing (the photo couldn't be read): closes, settling as given. */
	const letGo = useCallback((settle: () => void) => {
		held.current = false;
		closing.value = false;
		void finish(settle);
	}, [closing, finish]);

	/**
	 * Carries the photo to the composer: the composer is handed the photo and
	 * adds its tile (hidden for now), and the panel flies onto that tile, its
	 * content scaling down with it and the photo itself fading in over it as
	 * soon as it is drawn. Once there it fades off the tile, which by then shows
	 * the photo. With no tile to land on it goes into the plus instead.
	 */
	const land = useCallback(async (photo: CapturedPhoto) => {
		if (!held.current && !hold(photo.uri)) return;
		if (reduceMotion) {
			letGo(() => request.resolve(photo));
			return;
		}
		landing.current = true;
		const arriving = expectPhotoLanding(LANDING_WAIT_MS);
		request.deliver(photo);
		const spot = await arriving;
		if (!spot) {
			landing.current = false;
			endPhotoLanding();
			letGo(() => request.resolve(null));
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
	}, [alpha, flying, hold, ios, letGo, morph, reduceMotion, request, retarget]);

	const onStillShown = useCallback(() => {
		stillAlpha.value = withTiming(1, { duration: PHOTO_FREEZE_MS });
	}, [stillAlpha]);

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
		.onStart(() => {
			dragBase.value = { x: 0, y: 0 };
			dragScrolled.value = false;
		})
		.onUpdate((event) => {
			if (closing.value) return;
			if (scrollOffset && scrollOffset.value > 0) {
				// The list is scrolling: the panel waits for it to reach its top.
				dragBase.value = { x: event.translationX, y: event.translationY };
				dragScrolled.value = true;
				return;
			}
			const dx = event.translationX - dragBase.value.x;
			const dy = event.translationY - dragBase.value.y;
			const offset = dragOffset(dx, dy);
			tx.value = offset.x;
			ty.value = offset.y;
			scale.value = dragShrink(dx, dy);
			const past = shouldDismissDrag(dx, dy, 0, 0);
			if (past !== armed.value) {
				armed.value = past;
				scheduleOnRN(tick);
			}
		})
		.onEnd((event) => {
			if (closing.value) return;
			const dx = event.translationX - dragBase.value.x;
			const dy = event.translationY - dragBase.value.y;
			// A fling that began as a scroll only scrolls: it closes on distance alone.
			const vx = dragScrolled.value ? 0 : event.velocityX;
			const vy = dragScrolled.value ? 0 : event.velocityY;
			if (!shouldDismissDrag(dx, dy, vx, vy)) {
				springBack();
				return;
			}
			closing.value = true;
			const target = throwTarget(dx, dy, vx, vy);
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
	// The content keeps its resting size while the frame around it grows and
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
	// The still fills the frame as it shrinks, so the photo itself goes into the tile.
	const stillStyle = useAnimatedStyle(() => ({ opacity: stillAlpha.value * content.value }));

	return {
		frame,
		ios,
		reduceMotion,
		closing,
		onLayout,
		finish,
		close,
		hold,
		letGo,
		land,
		drag,
		panelStyle,
		contentStyle,
		controlsStyle,
		still,
		stillStyle,
		onStillShown,
	};
}

export type AttachPanel = ReturnType<typeof useAttachPanel>;

/** The photo being handed over, over everything else in the panel. */
export function PanelStill({ panel }: { panel: AttachPanel }) {
	if (!panel.still) return null;
	return (
		<Animated.View style={[StyleSheet.absoluteFill, panel.stillStyle]} pointerEvents="none" testID="attach-panel-still">
			<Image source={{ uri: panel.still }} contentFit="cover" style={StyleSheet.absoluteFill} onDisplay={panel.onStillShown} accessibilityIgnoresInvertColors />
		</Animated.View>
	);
}
