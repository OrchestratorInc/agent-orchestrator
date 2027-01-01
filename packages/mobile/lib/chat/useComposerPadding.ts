import { useCallback, useEffect, useRef } from "react";
import type { LayoutChangeEvent } from "react-native";
import { useAnimatedReaction, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useMountedCallback } from "../useMountedCallback";

/**
 * The conversation's padding for the composer: its measured height, plus the
 * controls row the closed pill does not draw (`deficit`), less the lines typed
 * (`growth`), so the padding holds the pill fully open and one line tall.
 *
 * It settles once the height and that correction have been still for
 * `settleMs`, and settles again when either changes. The correction is worked
 * out on the UI thread from the field row's layout. On a busy first frame it
 * can land after the composer's own layout has settled. Read once from JS at
 * that moment, it left the padding short by the controls row. The jump to the
 * newest message drops by the live deficit, so it then sat on the chips over
 * the pill.
 *
 * `measured` turns true once the correction is worked out. Until then it reads
 * 0 for want of the field row, not because the pill is open, so a padding
 * settled before then is short and only good for this moment: a screen that
 * remembers its padding for later openings (`composerOpening`) must not keep
 * it, or every later opening starts short.
 *
 * Returns the composer's `onLayout`; `onSettle` gets the padding, the height
 * as drawn, and whether the correction was measured.
 */
export function useComposerPadding(
	deficit: SharedValue<number>,
	growth: SharedValue<number>,
	measured: SharedValue<boolean>,
	settleMs: number,
	onSettle: (padding: number, drawn: number, measured: boolean) => void,
): (event: LayoutChangeEvent) => void {
	const settled = useRef(onSettle);
	settled.current = onSettle;
	const laidOut = useRef(0);
	const correction = useRef(0);
	const correctionMeasured = useRef(false);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	// A correction queued from the UI thread can land after unmount; it must not
	// arm a settle nothing clears, nor report a padding for a composer gone.
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			clearTimeout(timer.current);
		};
	}, []);
	const settle = useCallback(() => {
		clearTimeout(timer.current);
		timer.current = setTimeout(() => settled.current(Math.round(laidOut.current + correction.current), Math.round(laidOut.current), correctionMeasured.current), settleMs);
	}, [settleMs]);
	const takeCorrection = useMountedCallback((next: number, nextMeasured: boolean) => {
		correction.current = next;
		correctionMeasured.current = nextMeasured;
		if (mounted.current && laidOut.current) settle();
	});
	// Read together, so a settle never pairs the measured flag with a correction from before it.
	useAnimatedReaction(() => ({ value: deficit.value - growth.value, measured: measured.value }), (next, previous) => {
		if (next.value !== previous?.value || next.measured !== previous?.measured) scheduleOnRN(takeCorrection, next.value, next.measured);
	}, [deficit, growth, measured, takeCorrection]);
	return useCallback((event: LayoutChangeEvent) => {
		laidOut.current = event.nativeEvent.layout.height;
		settle();
	}, [settle]);
}
