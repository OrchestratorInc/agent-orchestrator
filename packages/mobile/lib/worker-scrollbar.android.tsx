import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Animated, Easing, StyleSheet, View, useAnimatedValue, type FlatList } from "react-native";
import { space, type } from "./tokens";
import { useTheme } from "./ThemeProvider";
import type { BoardRow } from "./worker-board-list";

const THUMB_WIDTH = 3;

export function useWorkerScrollbar(list: RefObject<FlatList<BoardRow> | null>, count: number, fontScale: number, top: number, bottom: number) {
	const t = useTheme();
	const [track, setTrack] = useState(0);
	const measured = useRef(0);
	const offset = useAnimatedValue(0);
	const scale = useAnimatedValue(0);
	const opacity = useAnimatedValue(0);
	useEffect(() => {
		const scroll = list.current?.getNativeScrollRef();
		if (!scroll) return;
		const binding = Animated.attachNativeEvent(scroll, "onScroll", [{ nativeEvent: { contentOffset: { y: offset } } }], undefined);
		return () => binding.detach();
	}, [list, offset, fontScale]);

	const viewport = track + top + bottom;
	const rowHeight = 2 * space.md + space.xxs + (22 + type.subheadline.lineHeight) * fontScale;
	// FlatList excludes unmeasured tail rows from its scroll range.
	const estimate = count * Math.max(64, rowHeight) + bottom;
	const target = useRef(0);
	const resize = useCallback(() => {
		if (!track) return;
		const extent = Math.max(measured.current, estimate > 4 * viewport ? estimate : 0);
		const next = extent > viewport ? viewport / extent : 0;
		if (next === target.current) return;
		if (target.current && next) {
			Animated.timing(scale, { toValue: next, duration: 420, easing: Easing.linear, useNativeDriver: true }).start();
		} else {
			scale.setValue(next);
		}
		target.current = next;
	}, [estimate, scale, track, viewport]);
	useEffect(resize, [resize]);
	const onContentSizeChange = useCallback((_: number, height: number) => {
		measured.current = height;
		resize();
	}, [resize]);
	const { translateY, length, stretch, alpha } = useMemo(() => {
		const minimum = THUMB_WIDTH / Math.max(track, THUMB_WIDTH + 1);
		const length = scale.interpolate({
			inputRange: [minimum, 1],
			outputRange: [0, Math.max(0, track - THUMB_WIDTH)],
			extrapolate: "clamp",
		});
		return {
			translateY: Animated.multiply(Animated.multiply(offset, scale), track / Math.max(1, viewport)),
			length,
			stretch: Animated.multiply(length, 1 / Math.max(1, track)),
			alpha: Animated.multiply(opacity, scale.interpolate({ inputRange: [0, minimum], outputRange: [0, 1], extrapolate: "clamp" })),
		};
	}, [offset, opacity, scale, track, viewport]);
	const show = useCallback(() => opacity.setValue(0.65), [opacity]);
	const hide = useCallback(() => {
		Animated.timing(opacity, { toValue: 0, delay: 350, duration: 200, useNativeDriver: true }).start();
	}, [opacity]);
	const indicator = (
		<View pointerEvents="none" importantForAccessibility="no-hide-descendants" style={[styles.track, { top, bottom }]} onLayout={(event) => setTrack(event.nativeEvent.layout.height)}>
			<Animated.View needsOffscreenAlphaCompositing style={{ flex: 1, opacity: alpha, transform: [{ translateY }] }}>
				<View style={[styles.cap, { backgroundColor: t.textTertiary }]} />
				<Animated.View style={[styles.stem, { backgroundColor: t.textTertiary, transform: [{ scaleY: stretch }] }]} />
				<Animated.View style={[styles.cap, { backgroundColor: t.textTertiary, transform: [{ translateY: length }] }]} />
			</Animated.View>
		</View>
	);
	return { indicator, props: { showsVerticalScrollIndicator: false, onContentSizeChange, onScrollBeginDrag: show, onMomentumScrollBegin: show }, hide };
}

const styles = StyleSheet.create({
	track: { position: "absolute", right: 0, width: THUMB_WIDTH, overflow: "hidden" },
	cap: { position: "absolute", width: THUMB_WIDTH, height: THUMB_WIDTH, borderRadius: THUMB_WIDTH / 2 },
	stem: { flex: 1, top: THUMB_WIDTH / 2, transformOrigin: "top" },
});
