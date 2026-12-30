import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { scrollParent } from "../lib/scroll-parent";
import { useLatestCallback } from "./useStable";

/** Longer text is drawn only near the screen; drawing all of it would freeze the window. */
export const DRAW_WHOLE_CHARS = 256 * 1024;
const MARGIN_PX = 1_200;
const FIRST_BLOCK: ReadonlySet<number> = new Set([0]);

function isSelected(block: Element): boolean {
	const selection = window.getSelection();
	return Boolean(selection && !selection.isCollapsed && selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(block));
}

/**
 * Which of `root`'s `[data-block]` elements to draw: those near the screen, and
 * drawn ones in the selection. A drawn block carries `data-drawn`; any other
 * stands in at `height`, its last drawn height once it had one.
 */
export function useBlocksNearScreen(root: RefObject<HTMLElement | null>, count: number, content: unknown) {
	const [drawn, setDrawn] = useState(FIRST_BLOCK);
	const heights = useRef({ content, of: new Map<number, number>() });
	if (heights.current.content !== content) heights.current = { content, of: new Map() };
	useLayoutEffect(() => {
		const element = root.current;
		if (!element || count === 0) return;
		const observer = new IntersectionObserver((entries) => {
			for (const { isIntersecting, target } of entries) {
				if (!isIntersecting && target instanceof HTMLElement && target.hasAttribute("data-drawn")) heights.current.of.set(Number(target.dataset.block), target.offsetHeight);
			}
			setDrawn((current) => {
				const next = new Set(current);
				for (const { isIntersecting, target } of entries) {
					const block = Number((target as HTMLElement).dataset.block);
					if (isIntersecting) next.add(block);
					else if (!isSelected(target)) next.delete(block);
				}
				return next;
			});
		}, { root: scrollParent(element), rootMargin: `${MARGIN_PX}px 0px` });
		for (const block of element.querySelectorAll("[data-block]")) observer.observe(block);
		return () => observer.disconnect();
	}, [root, count]);
	const height = useCallback((block: number, estimate: number) => heights.current.of.get(block) ?? estimate, []);
	const show = useCallback((block: number) => {
		flushSync(() => setDrawn((current) => new Set(current).add(block)));
		root.current?.querySelector(`[data-block="${block}"]`)?.scrollIntoView({ block: "start" });
	}, [root]);
	return { drawn, height, show };
}

type SelectedBlocks = { first: number; last: number; range: Range };

function selectionOverUndrawn(root: HTMLElement): SelectedBlocks | null {
	const selection = window.getSelection();
	if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
	const range = selection.getRangeAt(0);
	const touched = Array.from(root.querySelectorAll<HTMLElement>("[data-block]")).filter((block) => range.intersectsNode(block));
	if (touched.every((block) => block.hasAttribute("data-drawn"))) return null;
	return { first: Number(touched[0]!.dataset.block), last: Number(touched.at(-1)!.dataset.block), range };
}

/** Copies `textOf` the selected blocks when some are not drawn, as after Select All, and so would copy without their text. */
export function useCopyUndrawn(root: RefObject<HTMLElement | null>, textOf: (selected: SelectedBlocks) => string): void {
	const copyText = useLatestCallback(textOf);
	useEffect(() => {
		// Select All can start outside the file, where its own element hears no copy.
		const onCopy = (event: ClipboardEvent) => {
			const selected = root.current && !event.defaultPrevented ? selectionOverUndrawn(root.current) : null;
			if (!selected) return;
			event.preventDefault();
			event.clipboardData?.setData("text/plain", copyText(selected));
		};
		document.addEventListener("copy", onCopy);
		return () => document.removeEventListener("copy", onCopy);
	}, [copyText, root]);
}
