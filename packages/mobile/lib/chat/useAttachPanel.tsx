import { Image } from "expo-image";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { BackHandler, Platform, StyleSheet, useWindowDimensions, type LayoutChangeEvent } from "react-native";
import { Gesture } from "react-native-gesture-handler";
import Animated, { Easing, interpolateColor, useAnimatedStyle, useSharedValue, withDelay, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { haptics } from "../haptics";
import { onCamera, space } from "../tokens";
import { useReducedMotion } from "../useReducedMotion";
import { EMPHASIZED_DECELERATE, PANEL_CLOSE_MS, PANEL_OPEN_MS, PANEL_SPRING, PANEL_THROW_MS, PHOTO_DRAWN_WAIT_MS, PHOTO_FREEZE_MS, PHOTO_HANDOFF_MS, PHOTO_LAND_MS, REDUCED_FADE_MS, STANDARD } from "./attachMotion";
import type { AttachPanelRequest, CapturedPhoto } from "./attachPanelStore";
import { cameraPanelFrame, cameraPanelRest, dragOffset, panelFootGap, dragShrink, shouldDismissDrag, throwTarget, type PanelBox } from "./cameraPanelLayout";
import { photoFlight, type PhotoFlight } from "./photoFlight";
import { arrivePhotoLanding, endPhotoLanding, endPhotoLandingOf, expectPhotoLanding, landingPhotoKey, landingTileRevealed, landingTileShown, type PhotoLandingSpot } from "./photoLanding";

/** How the panel's fill and contents lead and trail its frame. */
const CONTENT_IN_DELAY_MS = 60;
const CONTENT_IN_MS = 240;
const CONTENT_OUT_MS = 120;
const TINT_MS = 200;
/** Where a panel opened with no card to grow from starts: a little low and faded. */
const RISE_FROM = 48;
/** How long a photo waits for its tile in the composer before going into the plus instead. */
const LANDING_WAIT_MS = 700;
/** How long the photo may sit on its tile, waiting for the tile to draw it, before fading off. */
const TILE_SHOWN_WAIT_MS = 800;
/** How long the photo may wait for its tile to be drawn again before fading off it. */
const TILE_REVEAL_WAIT_MS = 200;
/** A flight that goes nowhere: the photo where the panel is. */
const STAY: PhotoFlight = { x: 0, y: 0, scale: 1, cropX: 0, cropY: 0, corner: 0, imageScale: 1 };
const NO_BOX: PanelBox = { x: 0, y: 0, width: 0, height: 0, corner: 0 };
/** How far a flush panel is dragged down before its foot is as round as its top. */
const FOOT_ROUND_SPAN = 48;

type PhotoSize = { width: number; height: number };
/** Where a photo sits in a box it covers, centred: past the box on its long side. */
type PictureFrame = { left: number; top: number; width: number; height: number };

function coverFrame(box: PanelBox, photo: PhotoSize): PictureFrame {
	const k = Math.max(box.width / photo.width, box.height / photo.height);
	const width = photo.width * k;
	const height = photo.height * k;
	return { left: (box.width - width) / 2, top: (box.height - height) / 2, width, height };
}

function boxAt(a: PanelBox, b: PanelBox, k: number): PanelBox {
	"worklet";
	const aFoot = a.bottomCorner ?? a.corner;
	const bFoot = b.bottomCorner ?? b.corner;
	return {
		x: a.x + (b.x - a.x) * k,
		y: a.y + (b.y - a.y) * k,
		width: a.width + (b.width - a.width) * k,
		height: a.height + (b.height - a.height) * k,
		corner: Math.max(0, a.corner + (b.corner - a.corner) * k),
		bottomCorner: Math.max(0, aFoot + (bFoot - aFoot) * k),
	};
}

/**
 * The motion the attach panels (the camera, the recent photos) share, as
 * ChatGPT draws them: a rounded panel over the page it was opened from.
 *
 * Opened from the attach menu it grows out of the menu's card. Going back
 * (the panel's own Back, Android's back) shrinks it into the card again, which
 * opens where it now belongs; closing it (a tap outside) shrinks it into the
 * composer's plus. It can also be dragged down, or towards a bottom
 * corner, to close: it follows the finger, shrinking as it goes, and let go
 * far or fast enough it is thrown off; otherwise it springs back. It never
 * moves up. A photo it hands over flies down into its tile in the composer.
 * The drag is the panel's to attach: the photos panel leaves it off, so a
 * swipe down its grid only ever scrolls.
 */
export function useAttachPanel(request: AttachPanelRequest) {
	const insets = useSafeAreaInsets();
	const window = useWindowDimensions();
	const [area, setArea] = useState({ width: window.width, height: window.height });
	const ios = Platform.OS === "ios";
	const frame = cameraPanelFrame(area, ios && insets.bottom > 0);
	const rest = cameraPanelRest(frame, area, insets.bottom);
	const footGap = panelFootGap(frame, insets.bottom);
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
	// The photo being handed over, drawn over the panel in the panel's box, and
	// flown from there to the composer.
	const [still, setStill] = useState<{ uri: string; box: PanelBox; picture: PictureFrame | null } | null>(null);
	const stillBox = useRef<PanelBox | null>(null);
	const stillSize = useRef<PhotoSize | null>(null);
	const stillAlpha = useSharedValue(0);
	const drawn = useSharedValue(false);
	const drawnWaiters = useRef<(() => void)[]>([]);
	// Where the photo flies from and to (the tile, kept up to date by its tray
	// as the composer settles), what it is, and how far along it is.
	const flightFrom = useSharedValue<PanelBox>(NO_BOX);
	const flightTo = useSharedValue<PhotoLandingSpot | null>(null);
	const flightPhoto = useSharedValue<PhotoSize | null>(null);
	const fly = useSharedValue(0);
	const flightAlpha = useSharedValue(1);
	const held = useRef(false);
	const waiting = useRef(false);
	const landing = useRef(false);
	// A capture or photo read can finish after the panel is gone: it must not
	// start a landing then, or end the one a later panel has started.
	const alive = useRef(true);
	const controlsAlpha = useSharedValue(1);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
			if (landing.current) endPhotoLandingOf(flightTo);
		};
	}, [flightTo]);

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
		from.value = boxAt(from.value, to.value, morph.value);
		to.value = box;
		morph.value = 0;
	}, [from, morph, to]);

	/**
	 * Shrinks the panel into the plus (or fades it, with no plus to go to or
	 * under reduced motion), then settles the request. For a caller that has
	 * already marked the panel as closing: a shared value set here can't be read
	 * back until the UI thread has it, so clearing `closing` for `finish` to
	 * check would leave the panel up.
	 */
	const leave = useCallback(async (settle: () => void) => {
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
	}, [alpha, content, fromColor, morph, origin, reduceMotion, retarget, scale, tint, toColor]);

	const stopWaiting = useCallback(() => {
		const was = waiting.current;
		waiting.current = false;
		return was;
	}, []);

	const startClosing = useCallback(() => {
		if (!stopWaiting() && closing.value) return false;
		closing.value = true;
		return true;
	}, [closing, stopWaiting]);

	/** Closes the panel, unless it is already closing or handing over a photo that is ready. */
	const finish = useCallback(async (settle: () => void) => {
		if (startClosing()) await leave(settle);
	}, [leave, startClosing]);

	const close = useCallback(() => void finish(() => request.resolve(null)), [finish, request]);

	/**
	 * Back to the attach menu, as Codex goes back: the panel shrinks into the
	 * menu's card, drawn where the card will be now, and the card opens there,
	 * its rows fading in. With no menu to go back to it closes into the plus.
	 */
	const returnToMenu = useCallback(async () => {
		if (!startClosing()) return;
		const menu = origin ? await origin.backToMenu().catch(() => null) : null;
		if (!menu) {
			void leave(() => request.resolve(null));
			return;
		}
		// The card opens under the panel, which stays a frame or two longer: drawn
		// over the keyboard, in a window of its own, it could otherwise go before
		// the card is drawn, and nothing would show between them.
		const reopen = () => {
			menu.open();
			requestAnimationFrame(() => requestAnimationFrame(() => request.resolve(null)));
		};
		const done = () => scheduleOnRN(reopen);
		if (reduceMotion) {
			alpha.value = withTiming(0, { duration: REDUCED_FADE_MS }, done);
			return;
		}
		retarget({ ...menu.card, corner: menu.corner });
		fromColor.value = onCamera.backdrop;
		toColor.value = menu.color;
		tint.value = 0;
		content.value = withTiming(0, { duration: CONTENT_OUT_MS, easing: STANDARD });
		tint.value = withDelay(CONTENT_OUT_MS / 2, withTiming(1, { duration: TINT_MS, easing: STANDARD }));
		morph.value = withTiming(1, { duration: PANEL_CLOSE_MS, easing: STANDARD }, done);
	}, [alpha, content, fromColor, leave, morph, origin, reduceMotion, request, retarget, startClosing, tint, toColor]);

	// Android's back goes back a step, to the menu, as the panel's own Back does.
	useEffect(() => {
		const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
			void returnToMenu();
			return true;
		});
		return () => subscription.remove();
	}, [returnToMenu]);

	/**
	 * Freezes the panel on a photo about to be handed over: the controls fade
	 * and the photo fades in over the panel once drawn. Nothing else answers
	 * from then on. False when the panel is already closing. With its `size`
	 * the photo can be cropped to its tile's shape the way the tile crops it.
	 */
	const hold = useCallback((uri: string, size?: PhotoSize) => {
		// `held` as well: a second tap can come before `closing` reads back as set.
		if (closing.value || held.current) return false;
		closing.value = true;
		held.current = true;
		controlsAlpha.value = withTiming(0, { duration: PHOTO_FREEZE_MS });
		const box = boxAt(from.value, to.value, morph.value);
		const known = size && size.width > 0 && size.height > 0 ? { width: size.width, height: size.height } : null;
		stillBox.current = box;
		stillSize.current = known;
		setStill({ uri, box, picture: known ? coverFrame(box, known) : null });
		return true;
	}, [closing, controlsAlpha, from, morph, to]);

	/** Holds a photo that is still being read: the panel can be closed until stopWaiting, which is false if it was. */
	const holdWhileRead = useCallback((uri: string, size: PhotoSize) => {
		if (!hold(uri, size)) return false;
		waiting.current = true;
		return true;
	}, [hold]);

	/** Waits until the photo being handed over is drawn, or `timeoutMs` at most. */
	const stillDrawn = useCallback((timeoutMs: number) => new Promise<void>((resolve) => {
		if (drawn.value) return resolve();
		const timer = setTimeout(done, timeoutMs);
		function done() {
			clearTimeout(timer);
			drawnWaiters.current = drawnWaiters.current.filter((waiter) => waiter !== done);
			resolve();
		}
		drawnWaiters.current.push(done);
	}), [drawn]);

	/** After a hold that came to nothing (the photo couldn't be read): closes, settling as given. */
	const letGo = useCallback((settle: () => void) => {
		held.current = false;
		void leave(settle);
	}, [leave]);

	/**
	 * Carries the photo to the composer: the composer is handed the photo and
	 * adds its tile (hidden for now). Once the photo is drawn over the panel and
	 * the tile has a place, the panel goes and the photo alone flies onto the
	 * tile, shrinking and cropping to its shape. It moves by transforms only, so
	 * no frame lays the page out again. Once the tile is drawn under it, it fades
	 * off. With no tile to land on it goes into the plus instead.
	 */
	const land = useCallback(async (photo: CapturedPhoto) => {
		if (!alive.current) return;
		if (!held.current && !hold(photo.uri, photo)) return;
		if (reduceMotion) {
			letGo(() => request.resolve(photo));
			return;
		}
		// Where the photo flies from is known before the tile can say where it is,
		// so the flight is never worked out from an empty box.
		if (stillBox.current) flightFrom.value = stillBox.current;
		flightPhoto.value = stillSize.current;
		landing.current = true;
		const arriving = expectPhotoLanding(LANDING_WAIT_MS, flightTo);
		request.deliver(photo);
		const release = () => request.resolve(null);
		const giveUp = () => {
			landing.current = false;
			endPhotoLanding();
			letGo(release);
		};
		try {
			// A photo just taken can take a moment to decode: it flies once drawn, not as a blank.
			const [spot] = await Promise.all([arriving, stillDrawn(PHOTO_DRAWN_WAIT_MS)]);
			if (!alive.current) return;
			const box = stillBox.current;
			if (!spot || !box) return giveUp();
			const key = landingPhotoKey();
			const handOff = async () => {
				try {
					arrivePhotoLanding();
					await landingTileShown(TILE_SHOWN_WAIT_MS);
					const revealed = key ? landingTileRevealed(key, TILE_REVEAL_WAIT_MS) : Promise.resolve();
					landing.current = false;
					endPhotoLanding();
					await revealed;
				} finally {
					flightAlpha.value = withTiming(0, { duration: PHOTO_HANDOFF_MS }, () => scheduleOnRN(release));
				}
			};
			// Scheduled by reference: a function made inside a worklet can't run on the JS thread.
			const handOffSoon = () => void handOff();
			const arrived = (finished?: boolean) => {
				"worklet";
				if (finished) scheduleOnRN(handOffSoon);
			};
			flightFrom.value = box;
			flightPhoto.value = stillSize.current;
			if (!flightTo.value) flightTo.value = spot;
			// The photo covers the panel exactly, so the panel can go from under it.
			stillAlpha.value = 1;
			alpha.value = 0;
			fly.value = withTiming(1, { duration: PHOTO_LAND_MS, easing: STANDARD }, arrived);
		} catch {
			// Never leave the photo frozen over the page.
			giveUp();
		}
	}, [alpha, flightAlpha, flightFrom, flightPhoto, flightTo, fly, hold, letGo, reduceMotion, request, stillAlpha, stillDrawn]);

	const onStillShown = useCallback(() => {
		if (drawn.value) return;
		drawn.value = true;
		stillAlpha.value = withTiming(1, { duration: PHOTO_FREEZE_MS });
		for (const waiter of drawnWaiters.current) waiter();
	}, [drawn, stillAlpha]);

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
			const dx = event.translationX;
			const dy = event.translationY;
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
			const dx = event.translationX;
			const dy = event.translationY;
			const vx = event.velocityX;
			const vy = event.velocityY;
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
		const box = boxAt(from.value, to.value, morph.value);
		// A flush panel's square foot rounds off as it leaves the screen's foot,
		// dragged or thrown down, so it reads as a card the finger is holding.
		const lifted = Math.min(1, Math.max(0, ty.value) / FOOT_ROUND_SPAN);
		const foot = box.bottomCorner! + (box.corner - box.bottomCorner!) * lifted;
		return {
			left: box.x,
			top: box.y,
			width: box.width,
			height: box.height,
			borderTopLeftRadius: box.corner,
			borderTopRightRadius: box.corner,
			borderBottomLeftRadius: foot,
			borderBottomRightRadius: foot,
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
		};
	});
	const controlsStyle = useAnimatedStyle(() => ({ opacity: controlsAlpha.value }));
	const stillControlsStyle = useAnimatedStyle(() => ({ opacity: content.value * alpha.value }));
	// The photo over the panel follows the panel's own drag until it flies off
	// to the tile. Only transforms, opacity and corners change on the way.
	const stillStyle = useAnimatedStyle(() => {
		const k = fly.value;
		const f = flightTo.value ? photoFlight(flightFrom.value, flightTo.value, flightPhoto.value) : STAY;
		return {
			opacity: stillAlpha.value * content.value * flightAlpha.value,
			transform: [
				{ translateX: tx.value + (f.x - tx.value) * k },
				{ translateY: ty.value + (f.y - ty.value) * k },
				{ scale: scale.value + (f.scale - scale.value) * k },
			],
		};
	});
	// Two clips slid apart crop the photo to the tile's shape: the outer one
	// moves its top-left edges in and the inner one, moved back twice as far,
	// its bottom-right edges, so all four corners stay round. (The flight crops
	// one axis only; cropping both at once would square two corners.)
	const corner = still?.box.corner ?? 0;
	// A flush panel's foot is square: the photo over it starts so as well.
	const foot = still?.box.bottomCorner ?? corner;
	const outerClipStyle = useAnimatedStyle(() => {
		const k = fly.value;
		const f = flightTo.value ? photoFlight(flightFrom.value, flightTo.value, flightPhoto.value) : STAY;
		return {
			borderTopLeftRadius: corner + (f.corner - corner) * k,
			borderTopRightRadius: corner + (f.corner - corner) * k,
			borderBottomLeftRadius: foot + (f.corner - foot) * k,
			borderBottomRightRadius: foot + (f.corner - foot) * k,
			transform: [{ translateX: f.cropX * k }, { translateY: f.cropY * k }],
		};
	});
	const innerClipStyle = useAnimatedStyle(() => {
		const k = fly.value;
		const f = flightTo.value ? photoFlight(flightFrom.value, flightTo.value, flightPhoto.value) : STAY;
		return {
			borderTopLeftRadius: corner + (f.corner - corner) * k,
			borderTopRightRadius: corner + (f.corner - corner) * k,
			borderBottomLeftRadius: foot + (f.corner - foot) * k,
			borderBottomRightRadius: foot + (f.corner - foot) * k,
			// Until the photo is drawn, a dark box stands in for it.
			backgroundColor: drawn.value ? "transparent" : onCamera.backdrop,
			transform: [{ translateX: -2 * f.cropX * k }, { translateY: -2 * f.cropY * k }],
		};
	});
	const pictureStyle = useAnimatedStyle(() => {
		const k = fly.value;
		const f = flightTo.value ? photoFlight(flightFrom.value, flightTo.value, flightPhoto.value) : STAY;
		return {
			transform: [{ translateX: f.cropX * k }, { translateY: f.cropY * k }, { scale: 1 + (f.imageScale - 1) * k }],
		};
	});

	return {
		frame,
		/** How far above the panel's foot its controls sit (see panelFootGap). */
		footGap,
		ios,
		reduceMotion,
		closing,
		onLayout,
		finish,
		close,
		returnToMenu,
		holdWhileRead,
		stopWaiting,
		letGo,
		land,
		drag,
		panelStyle,
		contentStyle,
		controlsStyle,
		stillControlsStyle,
		still,
		stillStyle,
		outerClipStyle,
		innerClipStyle,
		pictureStyle,
		onStillShown,
	};
}

export type AttachPanel = ReturnType<typeof useAttachPanel>;

/**
 * The photo being handed over: over the panel, in the panel's box, and flown
 * from there into its tile. Render it after the panel, not inside it.
 * `children` are drawn over the photo while it waits.
 */
export function PanelStill({ panel, children }: { panel: AttachPanel; children?: ReactNode }) {
	if (!panel.still) return null;
	const { box } = panel.still;
	return (
		<Animated.View style={[styles.still, { left: box.x, top: box.y, width: box.width, height: box.height }, panel.stillStyle]} pointerEvents="none" testID="attach-panel-still">
			<Animated.View style={[styles.clip, panel.outerClipStyle]}>
				<Animated.View style={[styles.clip, panel.innerClipStyle]}>
					{/* The whole photo, past the box on its long side, so shrinking it
					    to the tile's crop shows what the tile's own picture shows. */}
					<Animated.View style={[panel.still.picture ? { position: "absolute", ...panel.still.picture } : StyleSheet.absoluteFill, panel.pictureStyle]}>
						<Image source={{ uri: panel.still.uri }} contentFit="cover" style={StyleSheet.absoluteFill} onDisplay={panel.onStillShown} accessibilityIgnoresInvertColors />
					</Animated.View>
				</Animated.View>
			</Animated.View>
			{children}
		</Animated.View>
	);
}

const styles = StyleSheet.create({
	still: { position: "absolute" },
	clip: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, overflow: "hidden", borderCurve: "continuous" },
});
