import { useNavigation } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useCallback, useLayoutEffect, useMemo, useRef, type ReactElement } from "react";
import { Platform, StyleSheet, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming, type SharedValue } from "react-native-reanimated";
import { BAR_SEAM, Frost, FROST_TAIL, frostStops, SEAM_STOPS, type FrostStop } from "./frost";
import { useTheme } from "./ThemeProvider";
import { font, type } from "./tokens";

type ScrollHandler = (event: NativeSyntheticEvent<NativeScrollEvent>) => void;

/** How far the list scrolls before the bar's title settles from large to the bar's own size. */
export const LARGE_TITLE_COLLAPSE_AT = 28;

/** The title scales between its two sizes this fast. */
const SCALE_MS = 200;
/** The bar's collapsed title size, Material's top app bar title. */
const BAR_TITLE_SIZE = 20;
/** A solid bar's seam, and a lifted frost's tail, fade in and out this fast as the list leaves and returns to the top. */
const SEAM_MS = 150;

/**
 * What backs the Android bar the list runs on under.
 *
 * `frost`: the bar's frost (see `frost`), always up, dissolving into the page
 * over a long tail, so rows passing under it dim out.
 *
 * `solid`: the page's own colour, opaque, the bar's height and no deeper, so
 * nothing at all lies over the page at rest (the board's machine chips sat in
 * the frost's tail and read dimmed). Rows scrolling up meet the bar at a short
 * seam that comes up only once the list has left the top: at rest there is
 * nothing under the bar for it to soften.
 *
 * `lift` (the default): the frost over the bar, always up, with its tail
 * coming up only once the list has left the top. Rows scrolling up
 * still dissolve into the bar over the long tail, but at rest nothing lies over
 * the page, so the board's machine chips read at full strength.
 */
export type LargeTitleBackdrop = "frost" | "solid" | "lift";

export function seamShown(y: number): boolean {
	return y > 0;
}

export function largeTitleCollapsed(y: number): boolean {
	return y > LARGE_TITLE_COLLAPSE_AT;
}

/**
 * A board tab's large title on Android: the name set big in the bar itself, on
 * the row its actions sit on, scaling down to the bar's own title size once
 * the list scrolls and back up at the top. iOS's large-title bar does its own,
 * so there the hook adds nothing and hands `onScroll` back as given.
 *
 * The list runs on under the bar, which is always backed by its frost (see
 * `frost`): nearly opaque behind the bar's items, so the bar never reads as
 * see-through. The frost's fade into the page comes up only once the list
 * leaves the top, so rows passing under the bar dissolve rather than meet a
 * hard edge, while at rest nothing lies over the page's first rows (see
 * `LargeTitleBackdrop` for the other backings).
 *
 * `header` goes first in the page's scroll view and holds its content clear of
 * the bar (`topInset` says how far, for anything else pinned to the page's top); `edge`
 * goes in the page after the scroll view, under anything that floats; and the
 * scroll view takes `onScroll`, which calls the one passed in too.
 *
 * `resetKey` is the key a page replaces its scroll view by, as the board does
 * for each filter. A new list starts at its top without reporting a scroll, so
 * the title and the seam go back to their resting state when the key changes
 * instead of describing the list that was replaced.
 *
 * `titleAtRest: false` leaves the bar untitled at the top, for a page whose
 * first rows already say what it is; the title fades in at the bar's own size
 * once the list scrolls past `collapseAt` (a content offset, default
 * `LARGE_TITLE_COLLAPSE_AT`).
 */
export function useLargeTitle(title: string, onScroll?: ScrollHandler, { backdrop = "lift", resetKey, titleAtRest = true, collapseAt = LARGE_TITLE_COLLAPSE_AT }: { backdrop?: LargeTitleBackdrop; resetKey?: string; titleAtRest?: boolean; collapseAt?: number } = {}): {
	header: ReactElement | null;
	edge: ReactElement | null;
	onScroll: ScrollHandler | undefined;
	topInset: number;
} {
	const android = Platform.OS === "android";
	const solid = backdrop === "solid";
	const lift = backdrop === "lift";
	const t = useTheme();
	const navigation = useNavigation();
	const headerHeight = useHeaderHeight();
	const topInset = android ? headerHeight : 0;
	const collapsed = useSharedValue(0);
	const last = useRef(0);
	/** The list's latest offset, so a moved `collapseAt` is weighed without waiting for a scroll. */
	const lastOffset = useRef(0);
	// A solid bar's seam, or a lifted frost's tail: up while the list is off the top.
	const scrolled = useSharedValue(0);
	const lastScrolled = useRef(0);
	const shownKey = useRef(resetKey);
	useLayoutEffect(() => {
		if (shownKey.current === resetKey) return;
		shownKey.current = resetKey;
		if (!android) return;
		if (last.current !== 0) collapsed.value = 0;
		if (lastScrolled.current !== 0) scrolled.value = 0;
		last.current = 0;
		lastScrolled.current = 0;
		lastOffset.current = 0;
	}, [android, collapsed, resetKey, scrolled]);
	// A page whose content above the list changes height (a banner going) moves
	// `collapseAt` with the list at rest: the title follows without a scroll.
	useLayoutEffect(() => {
		if (!android) return;
		const next = lastOffset.current > collapseAt ? 1 : 0;
		if (next !== last.current) collapsed.value = next;
		last.current = next;
	}, [android, collapseAt, collapsed]);
	useLayoutEffect(() => {
		if (!android) return;
		// Set once: the title reads the shared value, so collapsing never
		// registers the header again.
		navigation.setOptions({
			headerTitle: () => <BarTitle title={title} collapsed={collapsed} atRest={titleAtRest} />,
			headerTransparent: true,
			headerStyle: { backgroundColor: "transparent" },
		});
	}, [android, collapsed, navigation, title, titleAtRest]);
	const handle = useCallback<ScrollHandler>((event) => {
		lastOffset.current = event.nativeEvent.contentOffset.y;
		const next = lastOffset.current > collapseAt ? 1 : 0;
		if (next !== last.current) collapsed.value = next;
		last.current = next;
		if (solid || lift) {
			const off = seamShown(event.nativeEvent.contentOffset.y) ? 1 : 0;
			if (off !== lastScrolled.current) scrolled.value = off;
			lastScrolled.current = off;
		}
		onScroll?.(event);
	}, [collapseAt, collapsed, lift, onScroll, scrolled, solid]);
	const header = android ? <View style={{ height: headerHeight }} /> : null;
	const frost = useMemo(() => {
		if (!android) return null;
		if (solid) return <View pointerEvents="none" style={[styles.frost, { height: headerHeight, backgroundColor: t.bgBase }]} />;
		if (lift) return <Frost from="top" stops={splitStops(frostStops(headerHeight), headerHeight / (headerHeight + FROST_TAIL)).body} style={[styles.frost, { height: headerHeight }]} />;
		return <Frost from="top" stops={frostStops(headerHeight)} style={[styles.frost, { height: headerHeight + FROST_TAIL }]} />;
	}, [android, headerHeight, lift, solid, t.bgBase]);
	const seamStyle = useAnimatedStyle(() => ({ opacity: withTiming(scrolled.value, { duration: SEAM_MS }) }));
	const liftTail = splitStops(frostStops(headerHeight), headerHeight / (headerHeight + FROST_TAIL)).tail;
	const edge = android ? (
		<>
			{frost}
			{solid ? (
				<Animated.View pointerEvents="none" style={[styles.frost, { top: headerHeight, height: BAR_SEAM }, seamStyle]}>
					<Frost from="top" stops={SEAM_STOPS} style={StyleSheet.absoluteFill} />
				</Animated.View>
			) : null}
			{lift ? (
				<Animated.View pointerEvents="none" style={[styles.frost, { top: headerHeight, height: FROST_TAIL }, seamStyle]}>
					<Frost from="top" stops={liftTail} style={StyleSheet.absoluteFill} />
				</Animated.View>
			) : null}
		</>
	) : null;
	return { header, edge, onScroll: android ? handle : onScroll, topInset };
}

/**
 * A frost's stops cut at `at` (the bar's end), each half stretched back over
 * 0-1: `body` for a frost the bar's height, `tail` for one the tail's, drawn
 * just under it. Laid end to end they draw the uncut frost.
 */
export function splitStops(stops: readonly FrostStop[], at: number): { body: FrostStop[]; tail: FrostStop[] } {
	const opacityAt = (offset: number) => {
		const after = stops.findIndex(([o]) => o >= offset);
		if (after <= 0) return stops[Math.max(after, 0)][1];
		const [o0, a0] = stops[after - 1];
		const [o1, a1] = stops[after];
		return a0 + ((a1 - a0) * (offset - o0)) / (o1 - o0);
	};
	const edge = opacityAt(at);
	const body: FrostStop[] = [...stops.filter(([o]) => o < at).map(([o, a]): FrostStop => [o / at, a]), [1, edge]];
	const tail: FrostStop[] = [[0, edge], ...stops.filter(([o]) => o > at).map(([o, a]): FrostStop => [(o - at) / (1 - at), a])];
	return { body, tail };
}

function BarTitle({ title, collapsed, atRest = true }: { title: string; collapsed: SharedValue<number>; atRest?: boolean }) {
	const t = useTheme();
	// Scaled rather than re-laid out at a new size, from its leading edge so it
	// stays put against the bar's start. Without a title at rest it keeps the
	// bar's size and fades in instead. Opacity is set in both: Reanimated keeps
	// a key the style stops setting, and a title faded out while the page had
	// none at rest stayed hidden once it did.
	const scaled = useAnimatedStyle(() => (atRest
		? { opacity: 1, transform: [{ scale: withTiming(1 - collapsed.value * (1 - BAR_TITLE_SIZE / type.title1.fontSize), { duration: SCALE_MS }) }] }
		: { opacity: withTiming(collapsed.value, { duration: SCALE_MS }), transform: [{ scale: BAR_TITLE_SIZE / type.title1.fontSize }] }));
	return (
		<Animated.Text accessibilityRole="header" numberOfLines={1} style={[styles.bar, { color: t.textPrimary }, scaled]}>
			{title}
		</Animated.Text>
	);
}

const styles = StyleSheet.create({
	// The ramp's title1 (largeTitle read too big), set as heavy as iOS's (`largeTitleScreenOptions`), in the app's
	// own face: semibold read thin this big, and the system's Roboto at the same
	// weight looked foreign beside the DM Sans rows. No `fontWeight`: on Android
	// a bold weight asks for the family's bold style, which expo-font never
	// registers, and the text fell back to Roboto.
	bar: { fontFamily: font.bold, fontSize: type.title1.fontSize, lineHeight: type.title1.lineHeight, letterSpacing: type.title1.letterSpacing, transformOrigin: "left center" },
	frost: { position: "absolute", top: 0, start: 0, end: 0 },
});
