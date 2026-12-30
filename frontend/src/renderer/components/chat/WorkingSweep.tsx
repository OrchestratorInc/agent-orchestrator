import { useLayoutEffect, useRef } from "react";

let offscreenObserver: IntersectionObserver | undefined;

function observeOffscreen(host: Element): () => void {
	if (typeof IntersectionObserver === "undefined") return () => undefined;
	offscreenObserver ??= new IntersectionObserver((entries) => {
		for (const { target, isIntersecting } of entries) target.toggleAttribute("data-working-offscreen", !isIntersecting);
	}, { rootMargin: "180px 0px", scrollMargin: "180px 0px" });
	offscreenObserver.observe(host);
	return () => {
		offscreenObserver?.unobserve(host);
		host.removeAttribute("data-working-offscreen");
	};
}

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
		const stopOffscreen = observeOffscreen(host);
		if (typeof ResizeObserver === "undefined") return stopOffscreen;
		const observer = new ResizeObserver(measure);
		observer.observe(label);
		observer.observe(host);
		return () => {
			observer.disconnect();
			stopOffscreen();
		};
	}, [text]);
	return (
		<span ref={ref} aria-hidden="true" className="chat-working-sweep">
			<span>
				<span data-text={text} />
			</span>
		</span>
	);
}
