import { useLayoutEffect, useState, type RefObject } from "react";

/** Whether a line-clamped element hides some of its text. While `open` it keeps what it last measured. */
export function useClipped(ref: RefObject<HTMLElement | null>, open: boolean, watch: unknown): boolean {
	const [clipped, setClipped] = useState(false);
	useLayoutEffect(() => {
		const element = ref.current;
		if (!element || open) return;
		const measure = () => setClipped(element.scrollHeight > element.clientHeight + 1);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [ref, open, watch]);
	return clipped;
}
