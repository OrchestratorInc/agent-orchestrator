import { dropSlot, endRowDrag, hideDropLine, setRowDragCursor, showDropLine } from "./drop-line";

const START_DISTANCE_PX = 4;
const EDGE_SCROLL_PX = 32;

type Strip = { onReorder: (next: string[]) => void };

let cancelActive: (() => void) | null = null;

/** Reorders a strip tab by pointer on release; returns the cancel for a tab lifted out of the strip. */
export function startTabReorder(
	event: { pointerId: number; clientX: number },
	item: HTMLElement,
	strip: { readonly current: Strip },
	onDragging: (dragging: boolean) => void,
): () => void {
	cancelActive?.();
	const tabKey = item.dataset.terminalTabKey ?? "";
	const group = item.parentElement;
	const scroller = item.closest<HTMLElement>("[data-tab-scroll-region]");
	const { pointerId } = event;
	const startX = event.clientX;
	let x = startX;
	let dragging = false;
	let scrollFrame: number | null = null;
	let done = false;

	const tabs = () => Array.from(group?.children ?? []).filter((child): child is HTMLElement => child instanceof HTMLElement && child.dataset.terminalTabKey !== undefined);
	const computeOrder = () => {
		const all = tabs();
		const ids = all.map((tab) => tab.dataset.terminalTabKey ?? "");
		const others = all.filter((tab) => tab !== item);
		const index = others.findIndex((tab) => {
			const rect = tab.getBoundingClientRect();
			return x < rect.left + rect.width / 2;
		});
		const order = others.map((tab) => tab.dataset.terminalTabKey ?? "");
		order.splice(index < 0 ? order.length : index, 0, tabKey);
		return { ids, others, next: order.some((id, i) => id !== ids[i]) ? order : null };
	};
	const resolve = () => {
		const { ids, others, next } = computeOrder();
		const slot = dropSlot(ids, next, tabKey);
		const target = slot ? others.find((tab) => tab.dataset.terminalTabKey === slot.id) : undefined;
		if (slot && target) showDropLine(target, slot.edge, "x");
		else hideDropLine();
	};
	const edgeScroll = () => {
		scrollFrame = null;
		if (!dragging || !scroller) return;
		const { left, right } = scroller.getBoundingClientRect();
		const step = x < left + EDGE_SCROLL_PX ? -Math.ceil((left + EDGE_SCROLL_PX - x) / 4) : x > right - EDGE_SCROLL_PX ? Math.ceil((x - right + EDGE_SCROLL_PX) / 4) : 0;
		if (!step) return;
		const before = scroller.scrollLeft;
		scroller.scrollLeft += step;
		if (scroller.scrollLeft === before) return;
		resolve();
		scrollFrame = requestAnimationFrame(edgeScroll);
	};
	const observer = new MutationObserver(() => {
		if (dragging) resolve();
	});
	const move = (moveEvent: PointerEvent) => {
		if (moveEvent.pointerId !== pointerId) return;
		x = moveEvent.clientX;
		if (!dragging) {
			if (Math.abs(x - startX) < START_DISTANCE_PX) return;
			dragging = true;
			onDragging(true);
			setRowDragCursor("grabbing");
		}
		resolve();
		if (scrollFrame === null) scrollFrame = requestAnimationFrame(edgeScroll);
	};
	const finish = (commit: boolean) => {
		if (done) return;
		done = true;
		if (cancelActive === cancel) cancelActive = null;
		observer.disconnect();
		window.removeEventListener("pointermove", move, true);
		window.removeEventListener("pointerup", up, true);
		window.removeEventListener("pointercancel", cancel, true);
		window.removeEventListener("keydown", onKey, true);
		window.removeEventListener("blur", cancel);
		if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
		if (!dragging) return;
		endRowDrag();
		onDragging(false);
		window.addEventListener("click", swallowClick, { capture: true, once: true });
		setTimeout(() => window.removeEventListener("click", swallowClick, true), 0);
		if (!commit || !item.isConnected) return;
		const { next } = computeOrder();
		if (next) strip.current.onReorder(next);
	};
	const up = (upEvent: PointerEvent) => {
		if (upEvent.pointerId !== pointerId) return;
		x = upEvent.clientX;
		if (dragging) resolve();
		finish(true);
	};
	const cancel = () => finish(false);
	const onKey = (keyEvent: KeyboardEvent) => {
		if (!dragging || keyEvent.key !== "Escape") return;
		keyEvent.preventDefault();
		keyEvent.stopPropagation();
		finish(false);
	};
	if (group) observer.observe(group, { childList: true });
	window.addEventListener("pointermove", move, true);
	window.addEventListener("pointerup", up, true);
	window.addEventListener("pointercancel", cancel, true);
	window.addEventListener("keydown", onKey, true);
	window.addEventListener("blur", cancel);
	cancelActive = cancel;
	return cancel;
}

function swallowClick(event: MouseEvent): void {
	event.preventDefault();
	event.stopPropagation();
}
