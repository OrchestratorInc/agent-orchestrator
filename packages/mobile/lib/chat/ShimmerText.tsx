import { useEffect, useState, type ReactNode } from "react";
import { StyleSheet, Text, View, type StyleProp, type TextStyle } from "react-native";
import Animated, { cancelAnimation, Easing, useAnimatedStyle, useSharedValue, withRepeat, withTiming, type SharedValue } from "react-native-reanimated";
import { useReducedMotion } from "../useReducedMotion";

/** One sweep across the label, as the desktop's `.chat-working-shimmer`. */
const SWEEP_MS = 2_400;
/**
 * The band is drawn as slices of the bright copy at stepped strengths, which
 * reads as a soft-edged highlight without a mask view (none is installed, and a
 * native one would need a store build).
 */
const SLICE_OPACITY = [0.18, 0.45, 0.8, 1, 0.8, 0.45, 0.18];

/**
 * A label that says "under way": the words in `color`, with a brighter band in
 * `highlight` sweeping across them, as the desktop's live row draws its step.
 *
 * Each slice is a clipping window moved with a transform while the copy inside
 * it is moved back by the same amount, so the words hold still and only the
 * light travels, on the UI thread. Under Reduce Motion, or when `active` is off,
 * the label is plain text.
 */
export function ShimmerText({ text, style, color, highlight, active }: {
	text: string;
	style: StyleProp<TextStyle>;
	color: string;
	highlight: string;
	active: boolean;
}) {
	const reduceMotion = useReducedMotion();
	const [width, setWidth] = useState(0);
	const progress = useSharedValue(0);
	const sweeping = active && !reduceMotion && width > 0;
	useEffect(() => {
		if (!sweeping) return;
		progress.value = 0;
		progress.value = withRepeat(withTiming(1, { duration: SWEEP_MS, easing: Easing.inOut(Easing.ease) }), -1, false);
		return () => cancelAnimation(progress);
	}, [progress, sweeping]);
	const band = Math.min(160, Math.max(28, width * 0.6));
	const slice = band / SLICE_OPACITY.length;
	return (
		<View style={styles.host}>
			<Text
				numberOfLines={1}
				style={[style, { color }]}
				onLayout={(event) => {
					const next = Math.round(event.nativeEvent.layout.width);
					setWidth((current) => (current === next ? current : next));
				}}
			>
				{text}
			</Text>
			{sweeping
				? SLICE_OPACITY.map((opacity, index) => (
					<ShimmerSlice key={index} index={index} slice={slice} band={band} width={width} progress={progress} opacity={opacity}>
						<Text numberOfLines={1} style={[style, { color: highlight, width }]}>{text}</Text>
					</ShimmerSlice>
				))
				: null}
		</View>
	);
}

function ShimmerSlice({ index, slice, band, width, progress, opacity, children }: {
	index: number;
	slice: number;
	band: number;
	width: number;
	progress: SharedValue<number>;
	opacity: number;
	children: ReactNode;
}) {
	// From fully off the left edge to fully off the right one.
	const windowStyle = useAnimatedStyle(() => ({
		transform: [{ translateX: -band + progress.value * (width + band) + index * slice }],
	}), [band, index, slice, width]);
	const copyStyle = useAnimatedStyle(() => ({
		transform: [{ translateX: -(-band + progress.value * (width + band) + index * slice) }],
	}), [band, index, slice, width]);
	return (
		<Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.slice, { width: slice, opacity }, windowStyle]}>
			<Animated.View style={copyStyle}>{children}</Animated.View>
		</Animated.View>
	);
}

const styles = StyleSheet.create({
	host: { flexShrink: 1, minWidth: 0, overflow: "hidden" },
	slice: { position: "absolute", top: 0, bottom: 0, left: 0, overflow: "hidden" },
});
