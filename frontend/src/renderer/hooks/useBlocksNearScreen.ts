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

type SelectedBlocks = {
	first: number;
	last: number;
	range: Range;
	/** The selected text of a block the selection starts or ends within; undefined for one it takes whole. */
	partOf: (block: number) => string | undefined;
};

const copiedRoots = new Map<RefObject<HTMLElement | null>, (selected: SelectedBlocks) => string>();

function selectedText(selection: Selection, range: Range): string {
	if (range.collapsed) return "";
	selection.setBaseAndExtent(range.startContainer, range.startOffset, range.endContainer, range.endOffset);
	return selection.toString();
}

function selectedPart(selection: Selection, range: Range, block: HTMLElement | undefined): string | undefined {
	if (!block) return undefined;
	const part = document.createRange();
	part.selectNodeContents(block);
	const before = part.cloneRange();
	const after = part.cloneRange();
	if (block.contains(range.startContainer)) {
		before.setEnd(range.startContainer, range.startOffset);
		part.setStart(range.startContainer, range.startOffset);
	} else before.collapse(true);
	if (block.contains(range.endContainer)) {
		after.setStart(range.endContainer, range.endOffset);
		part.setEnd(range.endContainer, range.endOffset);
	} else after.collapse(false);
	return before.toString().trim() || after.toString().trim() ? selectedText(selection, part) : undefined;
}

// The page's own text around the files is read by selecting it, as a plain copy would.
function copyWithUndrawn(event: ClipboardEvent): void {
	if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable='true']")) return;
	const selection = window.getSelection();
	if (event.defaultPrevented || !selection || selection.isCollapsed || selection.rangeCount === 0) return;
	const range = selection.getRangeAt(0).cloneRange();
	const files = Array.from(copiedRoots).flatMap(([{ current: root }, textOf]) => root ? [{ root, textOf, blocks: Array.from(root.querySelectorAll<HTMLElement>("[data-block]")).filter((block) => range.intersectsNode(block)) }] : [])
		.filter(({ blocks }) => blocks.some((block) => !block.hasAttribute("data-drawn")))
		.sort((a, b) => a.root.compareDocumentPosition(b.root) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
	if (files.length === 0) return;
	const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
	const rest = range.cloneRange();
	const texts: string[] = [];
	for (const { root, textOf, blocks } of files) {
		const before = rest.cloneRange();
		before.setEndBefore(root);
		const partOf = (block: number) => selectedPart(selection, range, blocks.find(({ dataset }) => Number(dataset.block) === block));
		texts.push(selectedText(selection, before), textOf({ first: Number(blocks[0]!.dataset.block), last: Number(blocks.at(-1)!.dataset.block), range, partOf }));
		rest.setStartAfter(root);
	}
	if (range.comparePoint(rest.startContainer, rest.startOffset) === 0) texts.push(selectedText(selection, rest));
	if (anchorNode && focusNode) selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
	event.preventDefault();
	event.clipboardData?.setData("text/plain", texts.filter(Boolean).join("\n"));
}

/** Copies `textOf` the selected blocks when some are not drawn, as after Select All, and so would copy without their text. */
export function useCopyUndrawn(root: RefObject<HTMLElement | null>, textOf: (selected: SelectedBlocks) => string): void {
	const copyText = useLatestCallback(textOf);
	useEffect(() => {
		// Select All can start outside the file, where its own element hears no copy. Capturing puts this before the formula copy, which sees only drawn text.
		if (copiedRoots.size === 0) document.addEventListener("copy", copyWithUndrawn, true);
		copiedRoots.set(root, copyText);
		return () => {
			copiedRoots.delete(root);
			if (copiedRoots.size === 0) document.removeEventListener("copy", copyWithUndrawn, true);
		};
	}, [copyText, root]);
}
