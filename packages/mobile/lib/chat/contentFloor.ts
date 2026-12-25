import { useCallback, useEffect, useRef, useState } from "react";

/** Outlasts the list's own corrections, which take a frame or two. */
export const CONTENT_FLOOR_MS = 600;

/** Growth that moves the list's guess at rows not drawn yet: a tall row opening, or an older page landing. */
export const TALL_GROWTH = 500;

/** Holds the content's height after a row closes or a lot is added: the spacer above shrinks next, and a scroll clamped to the shorter end first loses the reader's place. */
export function useContentFloor(following: boolean): { floor: number | undefined; settling(): boolean; onContentHeight(height: number): void } {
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
		setFloor(height);
		clearTimeout(timer.current);
		timer.current = setTimeout(() => {
			timer.current = undefined;
			setFloor(undefined);
		}, CONTENT_FLOOR_MS);
	}, []);
	const settling = useCallback(() => timer.current !== undefined, []);
	// Following scrolls to the content's end, which the floor would put too low.
	return { floor: following ? undefined : floor, settling, onContentHeight };
}
