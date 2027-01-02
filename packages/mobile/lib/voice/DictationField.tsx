import { memo, useEffect, useState } from "react";
import { StyleSheet, Text, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, useDerivedValue, useFrameCallback, useSharedValue, type SharedValue } from "react-native-reanimated";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, space, type } from "../tokens";
import { useReducedMotion } from "../useReducedMotion";
import type { VoiceState } from "./types";

/** The waveform keeps this many of the latest input levels, newest at the trailing end. */
const WAVEFORM_BARS = 28;
/** The most a waveform that fills its row keeps: more than any phone's row holds. */
const MAX_BARS = 120;
const BAR_WIDTH = 3;
const BAR_GAP = 2;
/** A bar at silence, and at full voice. */
const BAR_MIN = 3;
const BAR_MAX = 22;
const BAR_PITCH = BAR_WIDTH + BAR_GAP;
/** Bars waiting past the trailing edge, for levels that arrive in a burst. */
const LEAD_BARS = 8;
/** How long the strip takes to catch up with the newest level: about two meter intervals. */
const GLIDE_MS = 160;
const HALVES = ["top", "bottom"] as const;
type Half = (typeof HALVES)[number];
const RING = MAX_BARS + LEAD_BARS;
const SILENCE: Trace = { newest: 0, levels: Array.from({ length: RING }, () => 0) };

/**
 * Dictation drawn in the composer's own field: what has been heard so far (or
 * "Listening…") and a waveform of the input level, in the place the text
 * field takes the rest of the time.
 *
 * It replaced a banner over the composer that came up as "Keep holding…" while
 * the mic warmed up and changed to "Listening…" a moment later, so it flickered
 * on every tap. The field keeps one label for the whole recording; the warm-up
 * shows as the waveform lying flat in a quiet tint, and the trace takes the
 * recording colour once the mic captures, alongside the haptic that says so.
 *
 * `waveformOnly` draws the trace alone across the whole field, for a composer
 * that hides everything but the stop button while the mic is open. The label
 * is still what a screen reader hears.
 */
export function DictationField({ state, partial, subscribeLevel, style, waveformOnly }: {
	state: VoiceState;
	/** The live transcript; empty until the recogniser has heard something. */
	partial: string;
	subscribeLevel(listener: (level: number) => void): () => void;
	style?: StyleProp<ViewStyle>;
	waveformOnly?: boolean;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const capturing = state === "recording";
	const label = partial || (state === "transcribing" ? "Transcribing…" : "Listening…");
	if (waveformOnly) return (
		<View style={[styles.field, style]} accessibilityLiveRegion="polite" accessible accessibilityLabel={label}>
			<VoiceWaveform live={capturing} subscribeLevel={subscribeLevel} fill />
		</View>
	);
	return (
		<View style={[styles.field, style]} accessibilityLiveRegion="polite" accessible accessibilityLabel={label}>
			{/* The latest words matter most, so a long transcript gives up its start. */}
			<Text numberOfLines={1} ellipsizeMode="head" maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.label, { color: partial ? t.textPrimary : capturing ? t.textSecondary : t.textFaint }]}>
				{label}
			</Text>
			<VoiceWaveform live={capturing} subscribeLevel={subscribeLevel} />
		</View>
	);
}

/**
 * The input level over the last couple of seconds, as a strip of bars gliding
 * from the trailing end. With `fill` it takes its row's width.
 *
 * Only transforms move, since animating each bar's height laid the screen out on
 * every frame. A bar slides out from the centre line, one end in each half,
 * because scaling it would squash its round ends.
 */
export const VoiceWaveform = memo(function VoiceWaveform({ live, subscribeLevel, fill }: { live: boolean; subscribeLevel(listener: (level: number) => void): () => void; fill?: boolean }) {
	const t = useTheme();
	const reduceMotion = useReducedMotion();
	const [measured, setMeasured] = useState(0);
	const width = fill ? measured : WAVEFORM_BARS * BAR_PITCH - BAR_GAP;
	const count = width ? Math.min(MAX_BARS, Math.ceil(width / BAR_PITCH) + 1) + LEAD_BARS : 0;
	const trace = useSharedValue<Trace>(SILENCE);
	const scroll = useSharedValue(0);
	const glide = useFrameCallback(({ timeSincePreviousFrame }) => {
		"worklet";
		scroll.value = glideWaveform(scroll.value, trace.value.newest, timeSincePreviousFrame ?? 0);
	}, false);
	useEffect(() => {
		trace.value = SILENCE;
		scroll.value = 0;
		if (!live) return;
		let current = SILENCE;
		glide.setActive(!reduceMotion);
		const unsubscribe = subscribeLevel((level) => {
			const newest = current.newest + 1;
			const levels = current.levels.slice();
			levels[newest % RING] = level;
			current = { newest, levels };
			trace.value = current;
			if (reduceMotion) scroll.value = newest;
		});
		return () => {
			unsubscribe();
			glide.setActive(false);
		};
	}, [glide, live, reduceMotion, scroll, subscribeLevel, trace]);
	const strip = useAnimatedStyle(() => ({ transform: [{ translateX: width - BAR_WIDTH - scroll.value * BAR_PITCH }] }), [width]);
	return (
		<View
			importantForAccessibility="no-hide-descendants"
			accessibilityElementsHidden
			onLayout={fill ? (event: LayoutChangeEvent) => setMeasured(event.nativeEvent.layout.width) : undefined}
			style={[waveformStyles.row, fill ? waveformStyles.fill : { width }]}
		>
			{HALVES.map((half) => (
				<View key={half} style={waveformStyles.half}>
					<Animated.View style={[waveformStyles.strip, strip]}>
						{Array.from({ length: count }, (_, index) => (
							<WaveformBar key={index} half={half} index={index} count={count} trace={trace} color={live ? t.red : t.textFaint} />
						))}
					</Animated.View>
				</View>
			))}
		</View>
	);
});

function WaveformBar({ half, index, count, trace, color }: { half: Half; index: number; count: number; trace: SharedValue<Trace>; color: string }) {
	const sample = useDerivedValue(() => sampleOfBar(index, count, trace.value.newest), [index, count]);
	const level = useDerivedValue(() => trace.value.levels[((sample.value % RING) + RING) % RING] ?? 0);
	const place = useAnimatedStyle(() => {
		const hidden = ((BAR_MAX - BAR_MIN) / 2) * (1 - level.value);
		return { transform: [{ translateX: sample.value * BAR_PITCH }, { translateY: half === "top" ? hidden : -hidden }] };
	}, [half]);
	return <Animated.View style={[waveformStyles.bar, half === "top" ? waveformStyles.fromTop : waveformStyles.fromBottom, { backgroundColor: color }, place]} />;
}

type Trace = { newest: number; levels: number[] };

/** The latest sample whose turn falls on this bar: a bar that leaves the strip comes back as the newest. */
export function sampleOfBar(index: number, count: number, newest: number): number {
	"worklet";
	return newest - ((((newest - index) % count) + count) % count);
}

/** Follows the newest sample at a steady pace, so levels arriving unevenly don't show as steps. */
export function glideWaveform(scroll: number, newest: number, elapsedMs: number): number {
	"worklet";
	const behind = newest - scroll;
	if (behind <= 0) return scroll;
	const next = scroll + behind * (1 - Math.exp(-elapsedMs / GLIDE_MS));
	return Math.max(next, newest - LEAD_BARS + 1);
}

const waveformStyles = StyleSheet.create({
	row: { height: BAR_MAX, flexShrink: 0, overflow: "hidden" },
	fill: { flex: 1, flexShrink: 1, minWidth: 0 },
	half: { height: BAR_MAX / 2, overflow: "hidden" },
	strip: { position: "absolute", left: 0, top: 0, width: BAR_WIDTH, height: BAR_MAX / 2 },
	fromTop: { top: 0 },
	fromBottom: { bottom: 0 },
	bar: { position: "absolute", left: 0, width: BAR_WIDTH, height: BAR_MAX, borderRadius: BAR_WIDTH / 2 },
});

const makeStyles = (t: Theme) => StyleSheet.create({
	// The caller gives it the field's own resting height, so swapping the field
	// for this moves nothing.
	field: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm },
	label: { flex: 1, minWidth: 0, fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
});
