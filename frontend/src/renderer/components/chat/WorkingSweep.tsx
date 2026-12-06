import { useLayoutEffect, useRef } from "react";

/**
 * The bright band of `.chat-working-shimmer`, run on the compositor. Render it as
 * the next sibling of the shimmering label, inside a `.chat-working-sweep-host`
 * that truncates.
 *
 * The painted shimmer (a gradient clipped to the text, moved by
 * background-position) repainted the label on the main thread every frame. This
 * draws a copy of the words (CSS `::before` from `data-text`, so it is not in the
 * DOM text, the accessibility tree or chat find) under a gradient mask, and moves
 * the mask with transforms while the copy's own counter-transform holds the words
 * still. The band's size and travel follow the label's own width, as the
 * background did, and the copy truncates at the host's width, as the label does.
 */
export function WorkingSweep({ text }: { text: string }) {
	const ref = useRef<HTMLSpanElement>(null);
	useLayoutEffect(() => {
		const sweep = ref.current;
		const label = sweep?.previousElementSibling;
		const host = sweep?.parentElement;
		if (!sweep || !label || !host) return;
		const measure = () => {
			sweep.style.setProperty("--sweep-label-w", `${label.getBoundingClientRect().width}px`);
			// Fractional, as layout has it: clientWidth rounds down, and a copy a hair
			// narrower than the label would truncate where the label does not.
			sweep.style.setProperty("--sweep-host-w", `${host.getBoundingClientRect().width}px`);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(label);
		observer.observe(host);
		return () => observer.disconnect();
	}, [text]);
	return (
		<span ref={ref} aria-hidden="true" className="chat-working-sweep">
			<span>
				<span data-text={text} />
			</span>
		</span>
	);
}
