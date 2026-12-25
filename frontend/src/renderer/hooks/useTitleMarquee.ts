import { useCallback, useMemo, useRef } from "react";

// How fast an overflowing title slides while hovered, and the share of each
// pass spent moving (the rest holds at either end so both can be read).
const SPEED_PX_PER_S = 40;
const TRAVEL_SHARE = 0.76;
const MIN_PASS_S = 2;
// The keyframes hold this share of each pass at either end (12% in styles.css).
const HOLD_SHARE = 0.12;
// Hover to first movement, the same for every title: the animation's delay
// absorbs (or, negative, skips into) the start hold, whose length grows with
// the pass. The motion reads about 0.2s after it starts.
const START_AFTER_S = 1.3;

const MARQUEE_RESIZE_SETTLE_MS = 150;
// The end fade's width (24px in styles.css). A slide no longer than that would hide more of the start under the left fade than it shows at the end.
const MIN_SLIDE_PX = 24;

type Watched = {
	box: HTMLElement;
	text: HTMLElement;
	boxWidth: number;
	textWidth: number;
	distance: number;
	appliedDistance: number;
	settleTimer?: ReturnType<typeof setTimeout>;
};

// One observer for every title in the sidebar. Widths come from the observer's
// own entries, so measuring never forces a layout, and a row only writes when
// its distance actually changes. The writes touch paint-only properties (an
// attribute and custom properties feeding a mask and an animation), so they
// never resize anything and can't loop the observer.
const watched = new Map<Element, Watched>();
let observer: ResizeObserver | null = null;

function inlineSize(entry: ResizeObserverEntry, box: "border" | "content"): number {
	const sizes = box === "border" ? entry.borderBoxSize : entry.contentBoxSize;
	return sizes?.[0]?.inlineSize ?? (box === "border" ? (entry.target as HTMLElement).offsetWidth : entry.contentRect.width);
}

function applyDistance(record: Watched, distance: number) {
	clearTimeout(record.settleTimer);
	record.settleTimer = undefined;
	record.appliedDistance = distance;
	const { box } = record;
	if (distance) box.dataset.overflow = "";
	else delete box.dataset.overflow;
	if (distance > MIN_SLIDE_PX) {
		box.dataset.marquee = "";
		box.style.setProperty("--marquee-distance", `${distance}px`);
		const duration = Math.max(MIN_PASS_S, distance / SPEED_PX_PER_S / TRAVEL_SHARE);
		box.style.setProperty("--marquee-duration", `${duration.toFixed(2)}s`);
		box.style.setProperty("--marquee-delay", `${(START_AFTER_S - duration * HOLD_SHARE).toFixed(2)}s`);
	} else {
		delete box.dataset.marquee;
		box.style.removeProperty("--marquee-distance");
		box.style.removeProperty("--marquee-duration");
		box.style.removeProperty("--marquee-delay");
	}
}

function onResize(entries: ResizeObserverEntry[]) {
	const changed = new Set<Watched>();
	for (const entry of entries) {
		const record = watched.get(entry.target);
		if (!record) continue;
		if (entry.target === record.box) record.boxWidth = inlineSize(entry, "content");
		else record.textWidth = inlineSize(entry, "border");
		changed.add(record);
	}
	for (const record of changed) {
		const overflow = Math.ceil(record.textWidth - record.boxWidth);
		const distance = overflow > 1 ? overflow : 0;
		if (distance === record.distance) continue;
		record.distance = distance;
		if (distance === 0 || record.appliedDistance === 0) {
			applyDistance(record, distance);
			continue;
		}
		clearTimeout(record.settleTimer);
		if (distance === record.appliedDistance) {
			record.settleTimer = undefined;
			continue;
		}
		record.settleTimer = setTimeout(() => applyDistance(record, record.distance), MARQUEE_RESIZE_SETTLE_MS);
	}
}

function watch(box: HTMLElement, text: HTMLElement): Watched {
	observer ??= new ResizeObserver(onResize);
	const record: Watched = { box, text, boxWidth: 0, textWidth: 0, distance: 0, appliedDistance: 0 };
	watched.set(box, record);
	watched.set(text, record);
	observer.observe(box);
	observer.observe(text);
	return record;
}

function unwatch(record: Watched) {
	clearTimeout(record.settleTimer);
	record.settleTimer = undefined;
	observer?.unobserve(record.box);
	observer?.unobserve(record.text);
	watched.delete(record.box);
	watched.delete(record.text);
}

/**
 * Marks a one-line title that doesn't fit so CSS can fade its cut edge instead
 * of an ellipsis, and scroll it on hover when it is more than `MIN_SLIDE_PX` too
 * long. Sets `data-overflow` on the box, plus `data-marquee` and
 * `--marquee-distance` (how far the text must move to show its end),
 * `--marquee-duration` (one pass) and `--marquee-delay`, straight on the
 * element so a resize never re-renders the row.
 *
 * Returns callback refs for the box and the inline-block holding the text.
 * They follow the elements themselves, so a title that unmounts and comes
 * back (inline rename swaps it for an input) is observed again.
 */
export function useTitleMarquee() {
	const nodes = useRef<{ box: HTMLElement | null; text: HTMLElement | null; record: Watched | null }>({ box: null, text: null, record: null });
	const sync = useCallback(() => {
		const current = nodes.current;
		if (current.record && (current.record.box !== current.box || current.record.text !== current.text)) {
			unwatch(current.record);
			current.record = null;
		}
		if (!current.record && current.box && current.text && typeof ResizeObserver !== "undefined") {
			current.record = watch(current.box, current.text);
		}
	}, []);
	const boxRef = useCallback((element: HTMLElement | null) => {
		nodes.current.box = element;
		sync();
	}, [sync]);
	const textRef = useCallback((element: HTMLElement | null) => {
		nodes.current.text = element;
		sync();
	}, [sync]);
	return useMemo(() => ({ boxRef, textRef }), [boxRef, textRef]);
}
