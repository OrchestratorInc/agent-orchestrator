import { useEffect, useState } from "react";

const OPENING_CHARS = 10_000;

/** The start of a long text, up to a line end. */
function openingText(text: string): string {
	if (text.length <= OPENING_CHARS * 2) return text;
	const cut = text.lastIndexOf("\n", OPENING_CHARS);
	return text.slice(0, cut > 0 ? cut + 1 : OPENING_CHARS);
}

/** The start of a long text, and the whole of it once that start is `drawn` and on screen. All of it at once when not `enabled`. */
export function useOpeningFirst(text: string, enabled: boolean, drawn = true): string {
	const [whole, setWhole] = useState(!enabled);
	useEffect(() => {
		if (whole || !drawn) return;
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => setWhole(true));
		});
		return () => cancelAnimationFrame(frame);
	}, [drawn, whole]);
	return whole ? text : openingText(text);
}
