import { useEffect, useLayoutEffect, useReducer, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { FileAnnotationComposer, fileAnnotationKey, isPickedTarget, type FileAnnotationModel } from "./WorkspaceDiffView";
import { PICKED_ELEMENT_PREFIX } from "../../shared/artifact-comments";
import { findQuoteRange } from "./artifact-comments/LocalArtifactComments";
import { placeBeside, useArtifactOverlay, windowArtifactOverlay } from "./artifact-comments/artifact-overlay";

const HIGHLIGHT_NAME = "artifact-selection";
const GAP = 4;

type HighlightRegistry = { delete: (name: string) => void; set: (name: string, highlight: unknown) => void };

function highlightRegistry(): { Highlight?: new (...ranges: Range[]) => unknown; registry?: HighlightRegistry } {
	const api = globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown; CSS?: { highlights?: HighlightRegistry } };
	return { Highlight: api.Highlight, registry: api.CSS?.highlights };
}

/** The selected range and its text when it lies in a rendered markdown body, table, or PDF page inside container. */
function renderedSelection(container: HTMLElement): { quote: string; range: Range } | null {
	const selection = window.getSelection();
	if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
	const range = selection.getRangeAt(0);
	const node = range.commonAncestorContainer;
	const element = node instanceof Element ? node : node.parentElement;
	const body = element?.closest(".markdown-body, [data-selection-feedback]");
	if (!body || !container.contains(body)) return null;
	const quote = selection.toString().trim();
	return quote ? { quote, range: range.cloneRange() } : null;
}

/** The parts of a rendered page a click picks in comment mode: whole blocks, and table rows. */
const PICKABLE = "h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, figure, img, tr, .mermaid, svg";

const ELEMENT_KINDS: Record<string, string> = { img: "image", svg: "graphic", canvas: "canvas", video: "video", picture: "image", figure: "figure" };

/** A picked element with no text, in words: what it is and its name (`the picked image "Revenue chart"`). */
export function describeElement(element: Element): string {
	return describeElementBy(element.localName, element.getAttribute("alt") || element.getAttribute("aria-label") || element.getAttribute("title") || "");
}

/** The same words from an element's tag and name, as a framed page reports them. */
export function describeElementBy(tag: string, rawName: string): string {
	const kind = ELEMENT_KINDS[tag] ?? `<${tag.replace(/[^a-z0-9-]/gi, "").slice(0, 40)}> element`;
	const name = rawName.replace(/\s+/g, " ").trim().slice(0, 200).replaceAll("\"", "'");
	return `${PICKED_ELEMENT_PREFIX}${name ? `${kind} "${name}"` : kind}`;
}

/** The pickable part of the rendered page under `target`, if any. */
export function pickableBlock(container: HTMLElement, target: EventTarget | null): HTMLElement | null {
	if (!(target instanceof Element)) return null;
	if (target.closest("[data-artifact-comment-ui]")) return null;
	const body = target.closest(".markdown-body, [data-selection-feedback]");
	if (!body || !container.contains(body)) return null;
	const block = target.closest<HTMLElement>(PICKABLE);
	return block && body.contains(block) ? block : null;
}

/**
 * Feedback on text selected in a rendered artifact: selecting text opens the
 * same feedback composer as the rest of the app, under the selection, and the
 * comment goes to the worker with the selected text. The selection stays
 * highlighted while the composer is open.
 */
export function ArtifactSelectionAsk({
	annotation,
	containerRef,
	onStopPicking,
	path,
	picking = false,
	writing = false,
}: {
	annotation: FileAnnotationModel;
	containerRef: RefObject<HTMLElement | null>;
	/** Leaves comment mode (Esc with no comment open). */
	onStopPicking?: () => void;
	path: string;
	/** Comment mode: hovering outlines a block of the page, and a click on it opens a comment on it. */
	picking?: boolean;
	/** The text is written in here, so selecting it opens a comment only in comment mode, or when that starts. */
	writing?: boolean;
}) {
	const [ranges] = useState(() => new Map<string, Range>());
	const popoverRef = useRef<HTMLDivElement>(null);
	const annotationRef = useRef(annotation);
	annotationRef.current = annotation;
	const target = annotation.targets.findLast((open) => isPickedTarget(open) && open.path === path);
	const kept = target ? ranges.get(fileAnnotationKey(target)) : undefined;
	// The page a returned box was on is drawn anew, which leaves its old range empty.
	const range = target?.restored && kept && (kept.collapsed || !kept.startContainer.isConnected) ? undefined : kept;
	const targetRef = useRef(target);
	targetRef.current = range ? target : undefined;
	// A box that came back with the file opens at its text once the page has drawn it.
	const [, placed] = useReducer((count: number) => count + 1, 0);
	const lostKey = target?.restored && target.quote && !range ? fileAnnotationKey(target) : null;
	const lostQuote = lostKey === null ? undefined : target?.quote;
	useEffect(() => {
		const container = containerRef.current;
		if (!container || lostKey === null || !lostQuote) return;
		let frame = 0;
		const find = () => {
			frame = 0;
			for (const body of container.querySelectorAll<HTMLElement>(".markdown-body, [data-selection-feedback]")) {
				const found = findQuoteRange(body, lostQuote);
				if (!found) continue;
				ranges.set(lostKey, found);
				placed();
				return;
			}
		};
		find();
		const observer = new MutationObserver(() => {
			if (frame === 0) frame = window.requestAnimationFrame(find);
		});
		observer.observe(container, { childList: true, subtree: true });
		return () => {
			observer.disconnect();
			window.cancelAnimationFrame(frame);
		};
	}, [containerRef, lostKey, lostQuote, ranges]);

	const selects = !writing || picking;
	useEffect(() => {
		const container = containerRef.current;
		if (!container || !selects) return;
		let timer: number | null = null;
		// The selection is final once the pointer or the Shift+arrow key is
		// released; a drag can end outside the artifact.
		const capture = (event?: Event) => {
			if (event && popoverRef.current?.contains(event.target as Node)) return;
			if (timer !== null) window.clearTimeout(timer);
			timer = window.setTimeout(() => {
				timer = null;
				const next = renderedSelection(container);
				if (!next) return;
				const nextTarget = { path, side: "file" as const, surface: "focused" as const, quote: next.quote };
				const key = fileAnnotationKey(nextTarget);
				ranges.set(key, next.range);
				// Selecting the same text again keeps its open composer.
				if (!annotationRef.current.targets.some((open) => fileAnnotationKey(open) === key && !open.restored)) annotationRef.current.begin(nextTarget);
			}, 0);
		};
		// Clicking away closes an empty composer; a written comment stays.
		const onPointerDown = (event: PointerEvent) => {
			const open = targetRef.current;
			if (!open || popoverRef.current?.contains(event.target as Node)) return;
			if (!annotationRef.current.draftFor(open).trim() && annotationRef.current.statusFor(open) === "idle") annotationRef.current.cancel(open);
		};
		if (writing) capture();
		document.addEventListener("pointerup", capture);
		container.addEventListener("keyup", capture);
		document.addEventListener("pointerdown", onPointerDown, true);
		return () => {
			if (timer !== null) window.clearTimeout(timer);
			document.removeEventListener("pointerup", capture);
			container.removeEventListener("keyup", capture);
			document.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, [containerRef, path, ranges, selects, writing]);

	// Comment mode: the block under the pointer is outlined, and a click opens a comment on all of it.
	const [hovered, setHovered] = useState<HTMLElement | null>(null);
	const stopPickingRef = useRef(onStopPicking);
	stopPickingRef.current = onStopPicking;
	useEffect(() => {
		const container = containerRef.current;
		if (!picking || !container) {
			setHovered(null);
			return;
		}
		const onMove = (event: PointerEvent) => setHovered(pickableBlock(container, event.target));
		const onLeave = () => setHovered(null);
		const onClick = (event: MouseEvent) => {
			const block = pickableBlock(container, event.target);
			if (!block) return;
			// The page's own links and controls don't act in comment mode.
			event.preventDefault();
			event.stopPropagation();
			// The click that ends a drag-select inside a block: the comment is on the selected
			// text (the selection's own handler opens it), not on the whole block.
			const selection = window.getSelection();
			if (selection && !selection.isCollapsed && selection.rangeCount > 0 && container.contains(selection.getRangeAt(0).commonAncestorContainer)) return;
			// Its text, as the page has it, so the comment's pin finds it again; a block with
			// no text (an image) is told by what it is instead.
			const parts = block instanceof HTMLTableRowElement ? [...block.cells] : [block];
			const quote = parts.map((part) => (part.textContent ?? "").replace(/\s+/g, " ").trim()).join("\t").trim();
			const element = quote ? undefined : describeElement(block);
			const blockRange = document.createRange();
			if (quote) blockRange.selectNodeContents(block);
			else blockRange.selectNode(block);
			const nextTarget = quote
				? { path, side: "file" as const, surface: "focused" as const, quote }
				: { path, side: "file" as const, surface: "focused" as const, element };
			const key = fileAnnotationKey(nextTarget);
			ranges.set(key, blockRange);
			window.getSelection()?.removeAllRanges();
			if (!annotationRef.current.targets.some((open) => fileAnnotationKey(open) === key && !open.restored)) annotationRef.current.begin(nextTarget);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			// Esc closes an open comment first (its box handles that), then leaves comment mode.
			if (event.key !== "Escape" || event.defaultPrevented || targetRef.current) return;
			event.preventDefault();
			stopPickingRef.current?.();
		};
		container.addEventListener("pointermove", onMove);
		container.addEventListener("pointerleave", onLeave);
		container.addEventListener("click", onClick, true);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			container.removeEventListener("pointermove", onMove);
			container.removeEventListener("pointerleave", onLeave);
			container.removeEventListener("click", onClick, true);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [containerRef, path, picking, ranges]);
	const outline = useBlockOutline(picking ? hovered : null);

	useEffect(() => {
		if (!range) return;
		const { Highlight, registry } = highlightRegistry();
		if (!Highlight || !registry) return;
		registry.set(HIGHLIGHT_NAME, new Highlight(range));
		return () => registry.delete(HIGHLIGHT_NAME);
	}, [range]);

	// Under the selection; without room there, above it. It follows the
	// selection as the artifact scrolls and the comment grows. A published file's box goes on the page, as before.
	const viewOverlay = useArtifactOverlay();
	const overlay = annotation.add ? viewOverlay : windowArtifactOverlay();
	useLayoutEffect(() => {
		const popover = popoverRef.current;
		if (!popover || !range) return;
		const place = () => {
			const rect = range.getBoundingClientRect();
			const width = popover.offsetWidth;
			const at = placeBeside(overlay, rect, width, popover.offsetHeight, GAP);
			popover.style.top = `${at.top}px`;
			popover.style.left = `${at.left}px`;
		};
		place();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
		observer?.observe(popover);
		document.addEventListener("scroll", place, true);
		window.addEventListener("resize", place);
		return () => {
			observer?.disconnect();
			document.removeEventListener("scroll", place, true);
			window.removeEventListener("resize", place);
		};
	}, [overlay, range]);

	if (!target || !range) return outline;
	return createPortal(
		<div
			// The Add to chat box of an unpublished file has its own width and look.
			className={annotation.add ? "z-overlay" : "z-overlay w-96 max-w-[calc(100vw-1rem)] [&_form]:shadow-lg"}
			data-artifact-comment-ui=""
			ref={popoverRef}
			// Above the full-screen artifact, which shares the overlay layer.
			style={{ left: 0, position: "fixed", top: 0, zIndex: "calc(var(--z-overlay) + 1)" }}
		>
			<FileAnnotationComposer annotation={annotation} key={fileAnnotationKey(target)} target={target} />
		</div>,
		overlay.container,
	);
}

/** A ring around `element` while it is set, following it as the page scrolls or resizes. */
function useBlockOutline(element: HTMLElement | null) {
	const overlay = useArtifactOverlay();
	const [rect, setRect] = useState<DOMRect | null>(null);
	useLayoutEffect(() => {
		if (!element) {
			setRect(null);
			return;
		}
		const place = () => setRect(element.getBoundingClientRect());
		place();
		document.addEventListener("scroll", place, true);
		window.addEventListener("resize", place);
		return () => {
			document.removeEventListener("scroll", place, true);
			window.removeEventListener("resize", place);
		};
	}, [element]);
	if (!rect) return null;
	const origin = overlay.origin();
	return createPortal(
		<div
			aria-hidden="true"
			className="pointer-events-none fixed z-overlay rounded-sm bg-logo-accent/10 outline-2 outline-offset-2 outline-logo-accent"
			data-testid="artifact-pick-outline"
			style={{ height: rect.height, left: rect.left - origin.x, top: rect.top - origin.y, width: rect.width }}
		/>,
		overlay.container,
	);
}
