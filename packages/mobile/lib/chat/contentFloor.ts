import { useCallback, useEffect, useRef, useState } from "react";
import { Platform } from "react-native";

/** Outlasts the list's own corrections, which take a frame or two. */
export const CONTENT_FLOOR_MS = 600;

/** Growth that moves the list's guess at rows not drawn yet: a tall row opening, or an older page landing. */
export const TALL_GROWTH = 500;

/** Holds the content's height after a row closes or a lot is added: the spacer above shrinks next, and a scroll clamped to the shorter end first loses the reader's place. */
export function useContentFloor(following: boolean): { floor: number | undefined; holding: boolean; settling(): boolean; onContentHeight(height: number): void } {
	const [floor, setFloor] = useState<number | undefined>(undefined);
	const last = useRef(0);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const holds = useRef(false);
	holds.current = !following;
	useEffect(() => () => clearTimeout(timer.current), []);
	useEffect(() => {
		if (!following) return;
		clearTimeout(timer.current);
		timer.current = undefined;
		setFloor(undefined);
	}, [following]);
	const onContentHeight = useCallback((height: number) => {
		const change = height - last.current;
		last.current = height;
		if (!holds.current || (change > -0.5 && change < TALL_GROWTH)) return;
		// A new height each time renders the whole chat, over and over in a fling.
		setFloor(Platform.OS === "android" ? 0 : height);
		clearTimeout(timer.current);
		timer.current = setTimeout(() => {
			timer.current = undefined;
			setFloor(undefined);
		}, CONTENT_FLOOR_MS);
	}, []);
	const settling = useCallback(() => timer.current !== undefined, []);
	// Following scrolls to the content's end, which the floor would put too low.
	const holding = !following && floor !== undefined;
	// Android's list patch keeps the place, and a held height hides from it how much room is left.
	return { floor: holding && floor > 0 ? floor : undefined, holding, settling, onContentHeight };
}
