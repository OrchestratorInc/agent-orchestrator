import { useEffect, useState, type ReactNode } from "react";
import { StyleSheet, Text, View, type StyleProp, type TextStyle } from "react-native";
import Animated, { cancelAnimation, Easing, useAnimatedStyle, useSharedValue, withDelay, withRepeat, withSequence, withTiming, type SharedValue } from "react-native-reanimated";
import { useScreenActive } from "../screenActivity";
import { useForeground } from "../useForeground";
import { useReducedMotion } from "../useReducedMotion";

/** One sweep across the label, as the desktop's `.chat-working-shimmer`. */
const SWEEP_MS = 2_400;
/**
 * The desktop steps its sweep (`steps(9)`) rather than moving it every frame, so
 * the label redraws about four times a second, not sixty. Each position is held,
 * then jumped to, along the same ease-in-out path.
 */
const SWEEP_STEPS = 9;
const SWEEP_POSITIONS = Array.from({ length: SWEEP_STEPS }, (_, step) => Easing.inOut(Easing.ease)(step / (SWEEP_STEPS - 1)));
/**
 * The band is drawn as slices of the bright copy at stepped strengths, which
 * reads as a soft-edged highlight without a mask view (none is installed, and a
 * native one would need a store build).
 */
const SLICE_OPACITY = [0.18, 0.45, 0.8, 1, 0.8, 0.45, 0.18];

/**
 * A slice's colour, the label's colour moved toward the highlight by the slice's
 * strength. Mixed up front rather than drawn with view opacity: Android gives
 * every translucent view with children its own offscreen layer, redrawn on each
 * frame of the sweep, which cost about a third of a core on the RenderThread.
 */
function mix(from: string, to: string, amount: number): string | undefined {
	const a = hex(from);
	const b = hex(to);
	if (!a || !b) return undefined;
	const channel = (index: number) => Math.round(a[index]! + (b[index]! - a[index]!) * amount);
	return `rgb(${channel(0)},${channel(1)},${channel(2)})`;
}

function hex(color: string): number[] | undefined {
	const digits = /^#([0-9a-f]{6})$/i.exec(color)?.[1];
	if (!digits) return undefined;
	const value = Number.parseInt(digits, 16);
	return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/**
 * A label that says "under way": the words in `color`, with a brighter band in
 * `highlight` sweeping across them, as the desktop's live row draws its step.
 *
 * Each slice is a clipping window moved with a transform while the copy inside
 * it is moved back by the same amount, so the words hold still and only the
 * light travels, on the UI thread. Under Reduce Motion, when `active` is off, or
 * while the chat can't be seen, the label is plain text.
 */
export function ShimmerText({ text, style, color, highlight, active }: {
	text: string;
	style: StyleProp<TextStyle>;
	color: string;
	highlight: string;
	active: boolean;
}) {
	const reduceMotion = useReducedMotion();
	// Under another screen, or with the app in the background, the sweep stops, as the lattice does.
	const seen = useScreenActive();
	const foreground = useForeground();
	const [width, setWidth] = useState(0);
	const progress = useSharedValue(0);
	const sweeping = active && seen && foreground && !reduceMotion && width > 0;
	useEffect(() => {
		if (!sweeping) return;
		progress.value = 0;
		progress.value = withRepeat(withSequence(...SWEEP_POSITIONS.map((position) => withDelay(SWEEP_MS / SWEEP_STEPS, withTiming(position, { duration: 0 })))), -1, false);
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
				? SLICE_OPACITY.map((opacity, index) => {
					const mixed = mix(color, highlight, opacity);
					return <ShimmerSlice key={index} index={index} slice={slice} band={band} width={width} progress={progress} opacity={mixed ? 1 : opacity}>
						<Text numberOfLines={1} style={[style, { color: mixed ?? highlight, width }]}>{text}</Text>
					</ShimmerSlice>;
				})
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
	}));
	const copyStyle = useAnimatedStyle(() => ({
		transform: [{ translateX: -(-band + progress.value * (width + band) + index * slice) }],
	}));
	return (
		<Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.slice, { width: slice }, opacity < 1 ? { opacity } : null, windowStyle]}>
			<Animated.View style={copyStyle}>{children}</Animated.View>
		</Animated.View>
	);
}

const styles = StyleSheet.create({
	host: { flexShrink: 1, minWidth: 0, overflow: "hidden" },
	slice: { position: "absolute", top: 0, bottom: 0, left: 0, overflow: "hidden" },
});
