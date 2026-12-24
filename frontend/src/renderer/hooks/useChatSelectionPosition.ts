import { readRenderSelection, type RenderRect } from "../lib/render-frame";
import { selectionToolbarPosition } from "../lib/selection-toolbar";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";

export interface ChatSelectionFrame {
	element: HTMLIFrameElement;
	first: RenderRect;
	extent: RenderRect;
}

/** Follow the selection's first line without changing the reader's scroll. */
export function useChatSelectionPosition(
	range: Range | undefined,
	viewportRef: RefObject<HTMLDivElement | null>,
	buttonRef: RefObject<HTMLDivElement | null>,
	onInvalid: () => void,
	pinned = false,
	frame?: ChatSelectionFrame,
) {
	const [position, setPosition] = useState<{ left: number; top: number; visible: boolean }>();
	const moved = useRef<{ frame: ChatSelectionFrame; first: RenderRect; extent: RenderRect }>(undefined);
	useLayoutEffect(() => {
		const viewport = viewportRef.current;
		const button = buttonRef.current;
		if (!range || !viewport || !button) return;
		const anchor = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
		const source = frame?.element ?? anchor?.closest("[data-chat-message-id]");
		if (!source) {
			onInvalid();
			return;
		}
		let animation: number | undefined;
		const update = () => {
			animation = undefined;
			const selection = window.getSelection();
			const current = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
			// A source that left the DOM is gone, pinned or not. Keeping the source of
			// a held note mounted is the virtualized list's job (ChatWorkspace), not ours.
			if (!source?.isConnected || !viewport.contains(source) || (!frame && (!range.startContainer.isConnected || !range.endContainer.isConnected ||
				(!pinned && (!current || selection?.isCollapsed ||
				current.startContainer !== range.startContainer || current.startOffset !== range.startOffset ||
				current.endContainer !== range.endContainer || current.endOffset !== range.endOffset))))) {
				onInvalid();
				return;
			}
			let rect: DOMRect;
			let extent: DOMRect;
			const frameBox = frame && source.getBoundingClientRect();
			if (frame && frameBox) {
				const place = (each: RenderRect) => new DOMRect(frameBox.left + each.left, frameBox.top + each.top, each.width, each.height);
				const latest = moved.current?.frame === frame ? moved.current : frame;
				rect = place(latest.first);
				extent = place(latest.extent);
			} else {
				const lines = range.getClientRects();
				rect = range.getBoundingClientRect();
				extent = rect;
				for (let i = 0; i < lines.length; i++) {
					if (lines[i].width > 0 && lines[i].height > 0) { rect = lines[i]; break; }
				}
			}
			const visual = window.visualViewport;
			const bounds = { left: visual?.offsetLeft ?? 0, top: visual?.offsetTop ?? 0,
				right: (visual?.offsetLeft ?? 0) + (visual?.width ?? innerWidth),
				bottom: (visual?.offsetTop ?? 0) + (visual?.height ?? innerHeight) };
			for (let node: HTMLElement | null = viewport; node; node = node.parentElement) {
				const style = getComputedStyle(node);
				const box = node.getBoundingClientRect();
				if (node === viewport || /(auto|scroll|hidden|clip)/.test(style.overflowX)) {
					bounds.left = Math.max(bounds.left, box.left); bounds.right = Math.min(bounds.right, box.right);
				}
				if (node === viewport || /(auto|scroll|hidden|clip)/.test(style.overflowY)) {
					bounds.top = Math.max(bounds.top, box.top); bounds.bottom = Math.min(bounds.bottom, box.bottom);
				}
			}
			const parent = button.offsetParent?.getBoundingClientRect() ?? bounds;
			const size = button.getBoundingClientRect();
			const placed = selectionToolbarPosition(rect, bounds, size, extent);
			const left = placed.left - parent.left;
			const top = placed.top - parent.top;
			const visible = placed.visible && (!frameBox || (extent.bottom > frameBox.top && extent.top < frameBox.bottom &&
				extent.right > frameBox.left && extent.left < frameBox.right));
			setPosition((previous) => previous?.left === left && previous.top === top && previous.visible === visible
				? previous : { left, top, visible });
		};
		const schedule = () => { animation ??= window.requestAnimationFrame(update); };
		const onMessage = (event: MessageEvent) => {
			const report = event.source === frame?.element.contentWindow ? readRenderSelection(event.data) : undefined;
			if (frame && report && "first" in report) {
				moved.current = { frame, first: report.first, extent: report.extent };
				schedule();
			}
		};
		const onScroll = (event: Event) => {
			if (event.target instanceof Node && event.target.contains(viewport)) schedule();
		};
		const resize = new ResizeObserver(schedule);
		resize.observe(viewport);
		resize.observe(source);
		resize.observe(button);
		const mutation = new MutationObserver(schedule);
		mutation.observe(viewport, { subtree: true, childList: true, characterData: true, attributes: true });
		document.addEventListener("scroll", onScroll, true);
		window.visualViewport?.addEventListener("resize", schedule);
		window.visualViewport?.addEventListener("scroll", schedule);
		window.addEventListener("resize", schedule);
		document.addEventListener("selectionchange", schedule);
		if (frame) window.addEventListener("message", onMessage);
		update();
		return () => {
			if (animation !== undefined) window.cancelAnimationFrame(animation);
			window.removeEventListener("message", onMessage);
			resize.disconnect();
			mutation.disconnect();
			document.removeEventListener("scroll", onScroll, true);
			window.visualViewport?.removeEventListener("resize", schedule);
			window.visualViewport?.removeEventListener("scroll", schedule);
			window.removeEventListener("resize", schedule);
			document.removeEventListener("selectionchange", schedule);
		};
	}, [range, viewportRef, buttonRef, onInvalid, pinned, frame]);
	return position;
}
