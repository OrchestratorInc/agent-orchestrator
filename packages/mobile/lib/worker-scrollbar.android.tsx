import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Animated, Easing, StyleSheet, View, useAnimatedValue, type FlatList } from "react-native";
import { space, type } from "./tokens";
import { useTheme } from "./ThemeProvider";
import type { BoardRow } from "./worker-board-list";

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
	const translateY = useMemo(() => Animated.multiply(Animated.multiply(offset, scale), track / Math.max(1, viewport)), [offset, scale, track, viewport]);
	const show = useCallback(() => opacity.setValue(0.65), [opacity]);
	const hide = useCallback(() => {
		Animated.timing(opacity, { toValue: 0, delay: 350, duration: 200, useNativeDriver: true }).start();
	}, [opacity]);
	const indicator = (
		<View pointerEvents="none" importantForAccessibility="no-hide-descendants" style={[styles.track, { top, bottom }]} onLayout={(event) => setTrack(event.nativeEvent.layout.height)}>
			<Animated.View style={[styles.thumb, { backgroundColor: t.textTertiary, opacity, transform: [{ translateY }, { scaleY: scale }] }]} />
		</View>
	);
	return { indicator, props: { showsVerticalScrollIndicator: false, onContentSizeChange, onScrollBeginDrag: show, onMomentumScrollBegin: show }, hide };
}

const styles = StyleSheet.create({
	track: { position: "absolute", right: 0, width: 3, overflow: "hidden" },
	thumb: { flex: 1, transformOrigin: "top", borderRadius: 2 },
});
