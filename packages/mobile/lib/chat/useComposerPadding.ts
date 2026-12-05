import { useCallback, useEffect, useRef } from "react";
import type { LayoutChangeEvent } from "react-native";
import { useAnimatedReaction, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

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
 * Returns the composer's `onLayout`; `onSettle` gets the padding and the
 * height as drawn.
 */
export function useComposerPadding(
	deficit: SharedValue<number>,
	growth: SharedValue<number>,
	settleMs: number,
	onSettle: (padding: number, drawn: number) => void,
): (event: LayoutChangeEvent) => void {
	const settled = useRef(onSettle);
	settled.current = onSettle;
	const laidOut = useRef(0);
	const correction = useRef(0);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const settle = useCallback(() => {
		clearTimeout(timer.current);
		timer.current = setTimeout(() => settled.current(Math.round(laidOut.current + correction.current), Math.round(laidOut.current)), settleMs);
	}, [settleMs]);
	const takeCorrection = useCallback((next: number) => {
		correction.current = next;
		if (laidOut.current) settle();
	}, [settle]);
	useAnimatedReaction(() => deficit.value - growth.value, (next, previous) => {
		if (next !== previous) scheduleOnRN(takeCorrection, next);
	}, [deficit, growth, takeCorrection]);
	return useCallback((event: LayoutChangeEvent) => {
		laidOut.current = event.nativeEvent.layout.height;
		settle();
	}, [settle]);
}
