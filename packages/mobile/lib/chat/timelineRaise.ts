import { useMemo } from "react";
import { runOnUI, useDerivedValue, useSharedValue, withTiming, type SharedValue } from "react-native-reanimated";
import { duration } from "../tokens";
import type { CardGlide } from "./cardGlide";
import type { Raise } from "./cardPicker";

const RAISE_MS = { duration: duration.slow };
/** Android can lay the room out only after the last step of a rise, which it then held at the old end. */
const ROOM_LANDS_FRAMES = 12;

/** The raise is scroll room under the conversation, glided into as a request card's is: moving the list itself left iOS's header fade as tall as the move. */
export function useTimelineRaise(composerGrowth: SharedValue<number>, glide: CardGlide, headerBottom: number): { growth: SharedValue<number>; raising: Raise } {
	const room = useSharedValue(0);
	const raised = useSharedValue(0);
	const growth = useDerivedValue(() => composerGrowth.value + room.value);
	const raising = useMemo(() => ({
		headerBottom,
		raise: (to: number) => runOnUI(() => {
			"worklet";
			if (raised.value === to) return;
			const rest = glide.height.value - raised.value;
			raised.value = to;
			glide.moving.value = true;
			room.value = Math.max(room.value, to);
			glide.height.value = withTiming(rest + to, RAISE_MS, (finished) => {
				if (!finished) return;
				room.value = to;
				let frames = to ? ROOM_LANDS_FRAMES : 0;
				// The room goes while the list still ignores it; freed in the same frame, the list would move for it again.
				const holdEnd = () => {
					if (raised.value !== to) return;
					if (frames-- <= 0) {
						glide.moving.value = false;
						return;
					}
					glide.again.value += 1;
					requestAnimationFrame(holdEnd);
				};
				requestAnimationFrame(holdEnd);
			});
		})(),
	}), [glide, headerBottom, raised, room]);
	return { growth, raising };
}
