import { useEffect, useMemo, useRef } from "react";

/** Shorter than a hover card's open delay, so what the card shows is read before it opens; long enough that crossing a link reads nothing. */
export const POINTER_REST_MS = 100;

/** Runs a callback once the pointer has rested on an element. One timer, so one hook serves a list of rows. */
export function usePointerRest() {
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	return useMemo(() => ({
		start(onRest: () => void) {
			clearTimeout(timer.current);
			timer.current = setTimeout(onRest, POINTER_REST_MS);
		},
		stop() {
			clearTimeout(timer.current);
		},
	}), []);
}
