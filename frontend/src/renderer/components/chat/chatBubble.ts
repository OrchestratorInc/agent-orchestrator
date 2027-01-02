import { createContext } from "react";

/**
 * The user's message bubble shape (the chat's own radius, --radius-chat-bubble, and leading tokens).
 * A tagged message's dashed box and a mention's focused steer draw with it
 * too, so they read as the same shape as an ordinary message. `chat-bubble`
 * gives them the bubble's text size, line height and (Interface v2) padding in
 * the timeline, which styles.css sets for the bubble (`.cursor-chat-human-message`).
 */
export const CHAT_BUBBLE_SHAPE = "chat-bubble rounded-(--radius-chat-bubble) px-3 py-2.5 text-sm leading-body-md";

/**
 * A chat whose messages always go straight to the agent (a bot's): one sent while
 * it works steers the turn under way, and the composer offers no queue. A draft
 * that cannot steer still queues, since it has no other way in.
 */
export const SendsDirectly = createContext(false);

/** The agent's reply in a chat drawn as bubbles: the user's bubble shape, on the left, in a quieter fill (styles.css). */
export const REPLY_BUBBLE_CLASS = `chat-reply-bubble w-fit max-w-[min(78%,560px)] break-words text-foreground ${CHAT_BUBBLE_SHAPE}`;

/** What a bubble keeps at full width: blocks that fill their box on purpose. */
const FULL_WIDTH_CONTENT = "pre, table, img, video, canvas, iframe, [data-bubble-part='table']";

/**
 * Shrinks a bubble to its longest line. A box that is as wide as it can be
 * keeps that width once its text wraps, so the longest line ends well short of
 * the right edge and the bubble carries an empty strip. The width is measured
 * from where the text really ends (every line the text nodes lay out), plus the
 * bubble's own padding and border.
 */
function shrinkToText(el: HTMLElement) {
	el.style.width = "";
	if (el.querySelector(FULL_WIDTH_CONTENT)) return;
	const box = el.getBoundingClientRect();
	const style = getComputedStyle(el);
	const edge = (Number.parseFloat(style.paddingRight) || 0) + (Number.parseFloat(style.borderRightWidth) || 0);
	const range = document.createRange();
	const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	let right = 0;
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (!node.nodeValue?.trim()) continue;
		range.selectNodeContents(node);
		for (const line of range.getClientRects()) {
			if (line.width > 0) right = Math.max(right, line.right);
		}
	}
	if (right === 0) return;
	// Client rects include transforms: a new reply bubble mounts scaled to 0.96 by its entrance.
	const layoutWidth = el.offsetWidth;
	const scale = layoutWidth > 0 && Math.abs(box.width - layoutWidth) >= 1 ? box.width / layoutWidth : 1;
	// A pixel to spare so the text never re-wraps at the width it was measured at.
	const width = Math.ceil((right - box.left) / scale + edge) + 1;
	if (width >= box.width / scale - 1) return;
	el.style.width = `${width}px`;
	// Balanced wrapping can break the text differently at the narrower width. A line
	// more would change the bubble's height, and the resize that follows would undo
	// this and redo it, so the bubble (and the chat under it) jumps a line up and
	// down while text arrives. Then it keeps the width its text took on its own.
	if (el.getBoundingClientRect().height > box.height + 0.5) el.style.width = "";
}

/**
 * Ref for a bubble in a chat drawn as bubbles: keeps it as wide as its longest
 * line (see shrinkToText), and again whenever the bubble or the column it sits
 * in changes size (text arriving, the window resizing).
 */
export function tightBubbleRef(el: HTMLElement | null) {
	if (!el) return;
	let frame = 0;
	const fit = () => {
		frame = 0;
		shrinkToText(el);
	};
	fit();
	const observer = new ResizeObserver(() => {
		if (!frame) frame = requestAnimationFrame(fit);
	});
	observer.observe(el);
	if (el.parentElement) observer.observe(el.parentElement);
	return () => {
		observer.disconnect();
		cancelAnimationFrame(frame);
		el.style.width = "";
	};
}

/** Two message bubbles this close read as one group; a rounding pixel at each edge still counts. */
const JOINED_GAP = 4 + 2;

export type PlacedBubble = { side: string | undefined; top: number; bottom: number };

/** The one corner rule of every chat: a bubble's corner is tight only where one from the same side sits right against it. */
export function joinedCorners(bubbles: readonly PlacedBubble[]): { above: boolean; below: boolean }[] {
	const meets = (upper: PlacedBubble | undefined, lower: PlacedBubble | undefined) =>
		Boolean(upper && lower && upper.side === lower.side && Math.abs(lower.top - upper.bottom) <= JOINED_GAP);
	return bubbles.map((bubble, index) => ({ above: meets(bubbles[index - 1], bubble), below: meets(bubble, bubbles[index + 1]) }));
}

/** Where an element sits in the layout, without the transforms of an entrance or a windowed row. */
function layoutTop(el: HTMLElement): number {
	let top = 0;
	for (let at: Element | null = el; at instanceof HTMLElement; at = at.offsetParent) top += at.offsetTop;
	return top;
}

function placeCorners(column: HTMLElement) {
	const elements: HTMLElement[] = [];
	const bubbles: PlacedBubble[] = [];
	let stacked = 0;
	for (const row of column.children) {
		if (!(row instanceof HTMLElement)) continue;
		// Windowed rows are absolute and stacked with no space between them.
		const shift = row.style.position === "absolute" ? stacked - layoutTop(row) : 0;
		stacked += row.offsetHeight;
		for (const el of row.matches("[data-bubble-side]") ? [row] : row.querySelectorAll<HTMLElement>("[data-bubble-side]")) {
			if (el.offsetHeight === 0) continue;
			const top = layoutTop(el) + shift;
			elements.push(el);
			bubbles.push({ side: el.dataset.bubbleSide, top, bottom: top + el.offsetHeight });
		}
	}
	joinedCorners(bubbles).forEach(({ above, below }, index) => {
		elements[index]!.toggleAttribute("data-joined-above", above);
		elements[index]!.toggleAttribute("data-joined-below", below);
	});
}

function holdsBubble(node: Node): boolean {
	return node instanceof Element && (node.matches("[data-bubble-side]") || node.querySelector("[data-bubble-side]") !== null);
}

/**
 * Ref for a column of messages: tightens its bubbles' corners from the space really
 * left between them, before the frame paints, whenever a row or bubble comes, goes or changes size.
 */
export function bubbleColumnRef(column: HTMLElement | null) {
	if (!column) return;
	const sizes = new ResizeObserver(() => placeCorners(column));
	const watchRows = () => {
		sizes.disconnect();
		for (const row of column.children) sizes.observe(row, { box: "border-box" });
	};
	watchRows();
	const rows = new MutationObserver((records) => {
		if (records.some((record) => record.target === column)) watchRows();
		// A reply can take the working row's place at the same height, which resizes nothing.
		else if (records.some((record) => [...record.addedNodes, ...record.removedNodes].some(holdsBubble))) placeCorners(column);
	});
	rows.observe(column, { childList: true, subtree: true });
	return () => {
		sizes.disconnect();
		rows.disconnect();
	};
}
