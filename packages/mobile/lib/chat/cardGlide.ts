import { useMemo } from "react";
import { useSharedValue, type SharedValue } from "react-native-reanimated";

export type CardGlide = {
	/** The request card's height as drawn. */
	height: SharedValue<number>;
	/** True while that height changes over several frames. */
	moving: SharedValue<boolean>;
	/** When the conversation's padding has caught up with the card; its end is stale until then. */
	restsAt: SharedValue<number>;
};

export function useCardGlide(): CardGlide {
	const height = useSharedValue(0);
	const moving = useSharedValue(false);
	const restsAt = useSharedValue(0);
	return useMemo(() => ({ height, moving, restsAt }), [height, moving, restsAt]);
}
