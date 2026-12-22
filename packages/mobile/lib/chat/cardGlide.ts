import { useMemo } from "react";
import { useSharedValue, type SharedValue } from "react-native-reanimated";

/** A request card's height, and whether it is changing over several frames. */
export type CardGlide = { height: SharedValue<number>; moving: SharedValue<boolean> };

export function useCardGlide(): CardGlide {
	const height = useSharedValue(0);
	const moving = useSharedValue(false);
	return useMemo(() => ({ height, moving }), [height, moving]);
}
