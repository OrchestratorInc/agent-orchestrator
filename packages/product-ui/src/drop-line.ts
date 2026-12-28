export type DropEdge = "before" | "after";
export type DropAxis = "x" | "y";
export type DropSlot = { id: string; edge: DropEdge };

const LINE_PX = 2;
const MAX_GAP_PX = 24;

type Shown = { target: Element; edge: DropEdge; axis: DropAxis; clip: Element | null; inset: number };

let line: HTMLElement | null = null;
let shown: Shown | null = null;
let frame: number | null = null;

/** Where `activeId` lands once `ids` becomes `next`, skipping items carried with it; null when nothing moves. */
export function dropSlot(ids: readonly string[], next: readonly string[] | null | undefined, activeId: string): DropSlot | null {
	if (!next) return null;
	const from = ids.indexOf(activeId);
	const to = next.indexOf(activeId);
	if (from < 0 || to < 0 || to === from) return null;
	if (to > from) return { id: next[to - 1], edge: "after" };
	let carried = 1;
	while (to + carried < next.length && next[to + carried] === ids[from + carried]) carried++;
	const id = next[to + carried];
	return id === undefined ? null : { id, edge: "before" };
}

/** One line for the whole window, on `target`'s edge: over or under a row (`y`), beside a tab (`x`). `inset` starts it that far in. */
export function showDropLine(target: Element, edge: DropEdge, axis: DropAxis = "y", inset = 0): void {
	if (shown?.target !== target || shown.axis !== axis) shown = { target, edge, axis, clip: clippingAncestor(target, axis), inset };
	else {
		shown.edge = edge;
		shown.inset = inset;
	}
	if (!line) {
		line = document.createElement("div");
		line.className = "drop-line";
		line.setAttribute("aria-hidden", "true");
		line.dataset.testid = "drop-line";
	}
	if (!line.isConnected) {
		document.body.appendChild(line);
		window.addEventListener("scroll", schedule, true);
		window.addEventListener("resize", schedule);
	}
	schedule();
}

export function hideDropLine(): void {
	shown = null;
	if (frame !== null) cancelAnimationFrame(frame);
	frame = null;
	if (!line?.isConnected) return;
	line.remove();
	window.removeEventListener("scroll", schedule, true);
	window.removeEventListener("resize", schedule);
}

/** The window's cursor while a row drags: grabbing over a drop, not-allowed elsewhere. */
export function setRowDragCursor(state: "grabbing" | "none" | null): void {
	const root = document.documentElement;
	if (state === null) delete root.dataset.rowDrag;
	else if (root.dataset.rowDrag !== state) root.dataset.rowDrag = state;
}

export function endRowDrag(): void {
	hideDropLine();
	setRowDragCursor(null);
}

function schedule(): void {
	if (frame === null) frame = requestAnimationFrame(place);
}

function place(): void {
	frame = null;
	if (!shown || !line) return;
	const { target, edge, axis, clip, inset } = shown;
	if (!target.isConnected) {
		hideDropLine();
		return;
	}
	const rect = target.getBoundingClientRect();
	const bounds = clip?.getBoundingClientRect();
	const vertical = axis === "y";
	const start = vertical ? rect.top : rect.left;
	const end = vertical ? rect.bottom : rect.right;
	const neighbour = edge === "before" ? target.previousElementSibling : target.nextElementSibling;
	const near = neighbour?.getBoundingClientRect();
	const gap = near ? (edge === "before" ? start - (vertical ? near.bottom : near.right) : (vertical ? near.top : near.left) - end) : 0;
	let at = (edge === "before" ? start : end) + (edge === "before" ? -1 : 1) * (gap > 0 && gap <= MAX_GAP_PX ? gap / 2 : 0);
	let crossStart = (vertical ? rect.left : rect.top) + inset;
	let crossEnd = vertical ? rect.right : rect.bottom;
	if (bounds) {
		const low = vertical ? bounds.top : bounds.left;
		const high = vertical ? bounds.bottom : bounds.right;
		if (end < low || start > high) {
			line.style.visibility = "hidden";
			return;
		}
		at = Math.min(high - LINE_PX / 2, Math.max(low + LINE_PX / 2, at));
		crossStart = Math.max(crossStart, vertical ? bounds.left : bounds.top);
		crossEnd = Math.min(crossEnd, vertical ? bounds.right : bounds.bottom);
	}
	const length = Math.max(0, crossEnd - crossStart);
	const x = vertical ? crossStart : at - LINE_PX / 2;
	const y = vertical ? at - LINE_PX / 2 : crossStart;
	line.style.width = `${vertical ? length : LINE_PX}px`;
	line.style.height = `${vertical ? LINE_PX : length}px`;
	line.style.transform = `translate3d(${x}px, ${y}px, 0)`;
	line.style.visibility = "visible";
}

function clippingAncestor(target: Element, axis: DropAxis): Element | null {
	for (let node = target.parentElement; node && node !== document.body; node = node.parentElement) {
		const overflow = getComputedStyle(node)[axis === "y" ? "overflowY" : "overflowX"];
		if (overflow !== "visible") return node;
	}
	return null;
}
