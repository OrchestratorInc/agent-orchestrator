import { useCallback, useEffect, useRef, useState } from "react";

/** Outlasts the list's own corrections, which take a frame or two. */
export const CONTENT_FLOOR_MS = 600;

/** Holds the content's height after a row closes: the spacer above shrinks next, and a scroll clamped to the shorter end first loses the reader's place. */
export function useContentFloor(following: boolean): { floor: number | undefined; onContentHeight(height: number): void } {
	const [floor, setFloor] = useState<number | undefined>(undefined);
	const last = useRef(0);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const holds = useRef(false);
	holds.current = !following;
	useEffect(() => () => clearTimeout(timer.current), []);
	useEffect(() => {
		if (!following) return;
		clearTimeout(timer.current);
		setFloor(undefined);
	}, [following]);
	const onContentHeight = useCallback((height: number) => {
		const shrank = height < last.current - 0.5;
		last.current = height;
		if (!shrank || !holds.current) return;
		setFloor(height);
		clearTimeout(timer.current);
		timer.current = setTimeout(() => setFloor(undefined), CONTENT_FLOOR_MS);
	}, []);
	// Following scrolls to the content's end, which the floor would put too low.
	return { floor: following ? undefined : floor, onContentHeight };
}
