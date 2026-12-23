import { useCallback, useEffect, useRef, useState } from "react";
import { Platform } from "react-native";

/** How long a floor stays: past the list's own corrections after a row shrinks, which take a frame or two. */
export const CONTENT_FLOOR_MS = 600;

/**
 * Keeps the conversation's content from getting shorter for a moment after a
 * row in it shrinks (a tool call closing), on iOS while the reader is not at
 * the newest message. Returns the `minHeight` to give the content, if any, and
 * what to tell each content height.
 *
 * The list stands undrawn rows in with a spacer of their average height, so a
 * tall row closing also shortens the spacer above the screen. React Native's
 * iOS list answers that with the scroll position moved up by as much, to hold
 * the rows on screen in place. But UIKit has by then pulled a position past the
 * shorter content's end back to it, and moved again from there the chat landed
 * further up, in another part of the conversation. With the content held at its
 * height there is no end to be pulled back to, and the move is exact.
 *
 * It ends by itself: letting go shortens the content at most once more, and a
 * floor at the content's own height changes nothing.
 */
export function useContentFloor(following: boolean): { floor: number | undefined; onContentHeight(height: number): void } {
	const [floor, setFloor] = useState<number | undefined>(undefined);
	const last = useRef(0);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const holds = useRef(false);
	holds.current = Platform.OS === "ios" && !following;
	useEffect(() => () => clearTimeout(timer.current), []);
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
