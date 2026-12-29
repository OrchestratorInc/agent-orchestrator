import { Image as ExpoImage } from "expo-image";
import { useEffect, useState, type ReactNode } from "react";
import { Modal, Platform, StyleSheet, Text, View, useWindowDimensions, type ViewProps } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { backdropOpacity, boundTranslation, clamp, DOUBLE_TAP_ZOOM, MAX_ZOOM, MIN_ZOOM, pageAfterDrag, shouldDismiss, zoomTranslation } from "./imageZoom";
import { NativeHeaderButton } from "./native-header-button";
import { useTheme } from "./ThemeProvider";
import { duration, fontScaleCap, radius, space, spring, touchTarget, type } from "./tokens";
import { useReducedMotion } from "./useReducedMotion";

/** A local file, or a daemon URL that needs the connection's Bearer header. */
export type ImageViewerSource = { uri: string; headers?: Record<string, string> };

/** How far a pinch may squeeze past the fitted size before it springs back. */
const UNDERSHOOT = 0.8;
/** How far an unzoomed drag goes before its direction is read. */
const DIRECTION_SLOP = 4;
/** A finger that moves further than this is swiping, so two quick swipes are not a double tap. */
const TAP_SLOP = 40;
/** The gap between two images as one is swiped to the next. */
const PAGE_GAP = space.xl;
/** How much a drag past the first or last image moves it. */
const EDGE_RESISTANCE = 0.3;

/**
 * Full-screen image at its own aspect ratio, over the page's own background as
 * Photos draws it. Pinch and double tap zoom, a drag moves the zoomed image,
 * and a drag or flick of the unzoomed one sends it away. The gestures run on
 * the UI thread, so they track the fingers on both platforms; a scroll view's
 * zoom does nothing on Android.
 */
export function ImageViewer({ visible, name, source, onClose }: { visible: boolean; name: string; source: ImageViewerSource; onClose(): void }) {
	const { width, height } = useWindowDimensions();
	const reduceMotion = useReducedMotion();
	return (
		<ViewerModal visible={visible} onClose={onClose}>
			<ZoomablePages count={1} onClose={onClose} renderPage={() => (
				<View accessible accessibilityRole="image" accessibilityLabel={name} style={{ width, height }}>
					{/* RN's Image downloads a large photo twice; no cache, so an edited file shows. */}
					<ExpoImage accessibilityIgnoresInvertColors autoplay={!reduceMotion} source={source} cachePolicy="none" contentFit="contain" style={sharpPicture(width, height)} />
				</View>
			)} />
		</ViewerModal>
	);
}

export type GalleryImage = { uri: string; name: string; /** Names it on screen, where the images need telling apart. */ title?: string };

/**
 * The same viewer over several public images, swiped from one to the next. They
 * come from the cache the page already filled, so one opens at once and GIFs
 * play. `index` is the image to open on; undefined keeps the viewer closed.
 */
export function ImageGallery({ images, index, onClose }: { images: readonly GalleryImage[]; index: number | undefined; onClose(): void }) {
	const { width, height } = useWindowDimensions();
	const reduceMotion = useReducedMotion();
	const picture = sharpPicture(width, height);
	return (
		<ViewerModal visible={index !== undefined} onClose={onClose}>
			<ZoomablePages
				count={images.length}
				initial={index}
				title={(page) => [images[page]?.title, images.length > 1 ? `${page + 1} of ${images.length}` : undefined].filter(Boolean).join(" · ")}
				onClose={onClose}
				renderPage={(page, stepping) => {
					const image = images[page]!;
					return (
						<View accessible accessibilityRole="image" accessibilityLabel={image.name} {...stepping} style={{ width, height }}>
							<ExpoImage accessibilityIgnoresInvertColors autoplay={!reduceMotion} source={{ uri: image.uri }} cachePolicy="memory-disk" contentFit="contain" style={picture} />
						</View>
					);
				}}
			/>
		</ViewerModal>
	);
}

// expo-image decodes to its view's size. Drawn at twice the screen and scaled
// back, the image stays sharp when zoomed, within the size Android can draw.
function sharpPicture(width: number, height: number) {
	return { position: "absolute", width: width * 2, height: height * 2, left: -width / 2, top: -height / 2, transform: [{ scale: 0.5 }] } as const;
}

function ViewerModal({ visible, onClose, children }: { visible: boolean; onClose(): void; children: ReactNode }) {
	return (
		<Modal visible={visible} transparent animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose}>
			{/* A modal is a window of its own on Android, outside the app's gesture root. */}
			<GestureHandlerRootView style={styles.fill}>
				{visible ? children : null}
			</GestureHandlerRootView>
		</Modal>
	);
}

function ZoomablePages({ count, initial = 0, title, renderPage, onClose }: { count: number; initial?: number; title?: (page: number) => string; renderPage: (page: number, stepping?: Stepping) => ReactNode; onClose(): void }) {
	const t = useTheme();
	const insets = useSafeAreaInsets();
	const { width, height } = useWindowDimensions();
	const reduceMotion = useReducedMotion();
	const [page, setPage] = useState(initial);
	const step = width + PAGE_GAP;

	/** The page the gestures act on; the pages sit in a row, moved by `strip`. */
	const current = useSharedValue(initial);
	const strip = useSharedValue(-initial * step);
	/** The unzoomed drag's direction, fixed by its first move: along the row, or towards closing. */
	const alongRow = useSharedValue<boolean | undefined>(undefined);
	const scale = useSharedValue(1);
	const x = useSharedValue(0);
	const y = useSharedValue(0);
	const startScale = useSharedValue(1);
	const startX = useSharedValue(0);
	const startY = useSharedValue(0);
	/** The unzoomed image's drag towards closing. */
	const drag = useSharedValue(0);

	// A rotation changes how far apart the pages are.
	useEffect(() => { strip.value = -current.value * step; }, [current, step, strip]);

	const settle = (value: number) => {
		"worklet";
		return reduceMotion ? withTiming(value, { duration: 0 }) : withSpring(value, spring.gentle);
	};
	const rest = () => {
		"worklet";
		scale.value = settle(MIN_ZOOM);
		x.value = settle(0);
		y.value = settle(0);
	};

	const pinch = Gesture.Pinch()
		.onStart(() => {
			startScale.value = scale.value;
			startX.value = x.value;
			startY.value = y.value;
		})
		.onUpdate((event) => {
			const next = clamp(startScale.value * event.scale, MIN_ZOOM * UNDERSHOOT, MAX_ZOOM);
			const factor = next / startScale.value;
			scale.value = next;
			x.value = zoomTranslation(startX.value, event.focalX - width / 2, factor);
			y.value = zoomTranslation(startY.value, event.focalY - height / 2, factor);
		})
		.onEnd(() => {
			const next = clamp(scale.value, MIN_ZOOM, MAX_ZOOM);
			if (next === MIN_ZOOM) {
				rest();
				return;
			}
			scale.value = settle(next);
			x.value = settle(boundTranslation(x.value, width, next));
			y.value = settle(boundTranslation(y.value, height, next));
		});

	// One finger: moves a zoomed image, drags an unzoomed one away, or swipes
	// along to the next. Two fingers belong to the pinch, which keeps the point
	// under them still.
	const pan = Gesture.Pan()
		.maxPointers(1)
		.onStart(() => {
			startX.value = x.value;
			startY.value = y.value;
			alongRow.value = count > 1 ? undefined : false;
		})
		.onUpdate((event) => {
			if (scale.value > MIN_ZOOM) {
				x.value = startX.value + event.translationX;
				y.value = startY.value + event.translationY;
				return;
			}
			if (alongRow.value === undefined) {
				// Android's first update can come before any movement.
				if (Math.max(Math.abs(event.translationX), Math.abs(event.translationY)) < DIRECTION_SLOP) return;
				alongRow.value = Math.abs(event.translationX) > Math.abs(event.translationY);
			}
			if (alongRow.value) {
				const past = event.translationX > 0 ? current.value === 0 : current.value === count - 1;
				strip.value = -current.value * step + event.translationX * (past ? EDGE_RESISTANCE : 1);
			} else {
				drag.value = event.translationY;
			}
		})
		.onEnd((event) => {
			if (scale.value > MIN_ZOOM) {
				x.value = settle(boundTranslation(x.value, width, scale.value));
				y.value = settle(boundTranslation(y.value, height, scale.value));
				return;
			}
			if (alongRow.value) {
				const next = pageAfterDrag(current.value, count, event.translationX, event.velocityX, width);
				strip.value = settle(-next * step);
				if (next !== current.value) {
					current.value = next;
					scheduleOnRN(setPage, next);
				}
				return;
			}
			if (shouldDismiss(drag.value, event.velocityY)) {
				const away = (drag.value || event.velocityY) < 0 ? -height : height;
				drag.value = withTiming(away, { duration: reduceMotion ? 0 : duration.slow }, (finished) => {
					if (finished) scheduleOnRN(onClose);
				});
				return;
			}
			drag.value = settle(0);
		});

	// In to where the finger landed, or back out to the whole image.
	const doubleTap = Gesture.Tap()
		.numberOfTaps(2)
		.maxDistance(TAP_SLOP)
		.onEnd((event, success) => {
			if (!success) return;
			if (scale.value > MIN_ZOOM) {
				rest();
				return;
			}
			scale.value = settle(DOUBLE_TAP_ZOOM);
			x.value = settle(boundTranslation(zoomTranslation(0, event.x - width / 2, DOUBLE_TAP_ZOOM), width, DOUBLE_TAP_ZOOM));
			y.value = settle(boundTranslation(zoomTranslation(0, event.y - height / 2, DOUBLE_TAP_ZOOM), height, DOUBLE_TAP_ZOOM));
		});

	const gesture = Gesture.Simultaneous(pinch, pan, doubleTap);
	const goTo = (next: number) => {
		if (next < 0 || next >= count) return;
		rest();
		current.value = next;
		strip.value = -next * step;
		setPage(next);
	};
	const backdropStyle = useAnimatedStyle(() => ({ opacity: backdropOpacity(drag.value, height) }));

	const heading = title?.(page);
	// A screen reader's way through the images, where a swipe is its own.
	const stepping: Stepping | undefined = count > 1 ? {
		accessibilityActions: PAGE_ACTIONS,
		onAccessibilityAction: (event) => goTo(page + (event.nativeEvent.actionName === "next" ? 1 : -1)),
	} : undefined;
	const motion = { current, strip, x, y, drag, scale };

	return (
		<View accessibilityViewIsModal onAccessibilityEscape={onClose} style={styles.fill}>
			<Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: t.bgBase }, backdropStyle]} />
			<GestureDetector gesture={gesture}>
				<View collapsable={false} style={styles.fill}>
					{Array.from({ length: count }, (_value, index) => index)
						.filter((index) => Math.abs(index - page) <= 1)
						.map((index) => <Page key={index} index={index} shown={index === page} step={step} motion={motion}>{renderPage(index, stepping)}</Page>)}
				</View>
			</GestureDetector>
			{heading ? (
				<Animated.View pointerEvents="none" style={[styles.heading, { top: insets.top + space.sm }, backdropStyle]}>
					<Text maxFontSizeMultiplier={fontScaleCap.chrome} numberOfLines={1} style={[styles.headingText, { maxWidth: width - HEADING_INSET * 2, color: t.textPrimary, backgroundColor: t.bgElevated, borderColor: t.borderSubtle }]}>{heading}</Text>
				</Animated.View>
			) : null}
			{/* iOS draws the button on glass; Android's is a bare glyph, lost over a picture of its own colour. */}
			<View style={[styles.close, Platform.OS === "android" && { backgroundColor: t.bgElevated }, { top: insets.top + space.sm, right: Math.max(insets.right, space.md) }]}>
				<NativeHeaderButton icon="close" label="Close image" onPress={onClose} />
			</View>
		</View>
	);
}

type Stepping = Pick<ViewProps, "accessibilityActions" | "onAccessibilityAction">;
type Motion = Record<"current" | "strip" | "x" | "y" | "drag" | "scale", SharedValue<number>>;

/** One image in the row. Only the one the gestures act on takes the zoom and the drag. */
function Page({ index, shown, step, motion, children }: { index: number; shown: boolean; step: number; motion: Motion; children: ReactNode }) {
	const { current, strip, x, y, drag, scale } = motion;
	const style = useAnimatedStyle(() => {
		const row = strip.value + index * step;
		return current.value === index
			? { transform: [{ translateX: row + x.value }, { translateY: y.value + drag.value }, { scale: scale.value }] }
			: { transform: [{ translateX: row }, { translateY: 0 }, { scale: 1 }] };
	});
	return <Animated.View accessibilityElementsHidden={!shown} importantForAccessibility={shown ? "auto" : "no-hide-descendants"} style={[styles.page, style]}>{children}</Animated.View>;
}

const PAGE_ACTIONS = [{ name: "next", label: "Next image" }, { name: "previous", label: "Previous image" }];
/** Room either side of the heading for the close button. */
const HEADING_INSET = touchTarget + space.xl;

const styles = StyleSheet.create({
	fill: { flex: 1 },
	page: { position: "absolute", left: 0, top: 0 },
	heading: { position: "absolute", left: 0, right: 0, minHeight: touchTarget, alignItems: "center", justifyContent: "center" },
	headingText: { ...type.footnote, fontFamily: "DMSans_500Medium", fontWeight: "500", overflow: "hidden", paddingHorizontal: space.md, paddingVertical: space.xs, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth },
	close: { position: "absolute", borderRadius: radius.pill, borderCurve: "continuous" },
});
