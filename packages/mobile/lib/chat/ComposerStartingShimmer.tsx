import { useEffect, useId, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { cancelAnimation, Easing, FadeIn, FadeOut, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from "react-native-reanimated";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { useTheme } from "../ThemeProvider";
import { useReducedMotion } from "../useReducedMotion";
import { COMPOSER_RADIUS } from "./composerStyles";

/** One sweep across the pill, as the desktop composer's chat-composer-starting. */
const SWEEP_MS = 1_500;

/**
 * The composer's start-up shimmer, as the desktop draws it
 * (.chat-composer-startup-shimmer): a faint wash over the pill with a lighter
 * band sweeping across it while the agent gets ready, so the field itself says
 * the session is starting, and that a message typed now waits for it. Under
 * Reduce Motion the wash stays still.
 */
export function ComposerStartingShimmer() {
	const t = useTheme();
	const reduceMotion = useReducedMotion();
	const id = useId().replace(/:/g, "");
	// The pill's size, measured: it grows as the field opens or gains lines, and
	// the band is drawn at it, so the sweep covers the whole composer, toolbar too.
	const [size, setSize] = useState({ width: 0, height: 0 });
	const { width, height } = size;
	const progress = useSharedValue(0);
	useEffect(() => {
		if (reduceMotion || !width) return;
		progress.value = 0;
		progress.value = withRepeat(withTiming(1, { duration: SWEEP_MS, easing: Easing.inOut(Easing.ease) }), -1, false);
		return () => cancelAnimation(progress);
	}, [progress, reduceMotion, width]);
	// The band is as wide as the pill and runs from fully off its left edge to
	// fully off its right, as the desktop's 200%-wide background does.
	const band = useAnimatedStyle(() => ({ transform: [{ translateX: (progress.value * 2 - 1) * width }] }), [width]);
	return (
		<Animated.View
			entering={FadeIn.duration(240)}
			exiting={FadeOut.duration(240)}
			pointerEvents="none"
			importantForAccessibility="no-hide-descendants"
			accessibilityElementsHidden
			style={styles.clip}
			onLayout={(event) => {
				const next = event.nativeEvent.layout;
				setSize((current) => (current.width === next.width && current.height === next.height ? current : { width: next.width, height: next.height }));
			}}
		>
			<View style={[StyleSheet.absoluteFill, { backgroundColor: t.textPrimary, opacity: 0.02 }]} />
			{reduceMotion || !width || !height ? null : (
				<Animated.View style={[StyleSheet.absoluteFill, band]}>
					<Svg width={width} height={height}>
						<Defs>
							<LinearGradient id={id} x1="0" y1="0" x2="1" y2="0">
								<Stop offset="0" stopColor={t.textPrimary} stopOpacity={0} />
								<Stop offset="0.5" stopColor={t.textPrimary} stopOpacity={0.06} />
								<Stop offset="1" stopColor={t.textPrimary} stopOpacity={0} />
							</LinearGradient>
						</Defs>
						<Rect width={width} height={height} fill={`url(#${id})`} />
					</Svg>
				</Animated.View>
			)}
		</Animated.View>
	);
}

const styles = StyleSheet.create({
	clip: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, borderRadius: COMPOSER_RADIUS, borderCurve: "continuous", overflow: "hidden" },
});
