import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ARTIFACT_COMMENT_MAX_PATH_LENGTH, ARTIFACT_COMMENT_PATH_PATTERN } from "../../../shared/artifact-comments";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { heldByEscapeSurface, SAME_ESCAPE_MS } from "../../lib/artifact-escape";
import { useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { FileAnnotationComposer, fileAnnotationKey, isPickedTarget, type FileAnnotationModel } from "../WorkspaceDiffView";
import { ShownLocalNote, UnplacedNoteBox, useDismissShown } from "./LocalArtifactComments";
import { describeElementBy } from "../ArtifactSelectionAsk";
import { noteBridgeTheme, notePinColors } from "./useCommentBridge";
import { placeBeside, useArtifactOverlay } from "./artifact-overlay";

type FrameBox = { x: number; y: number; w: number; h: number; scrolledAway?: boolean };

/** What the page pins: text it holds, or an element with none, found again by its signature, or by its path (with `where`) on the page it was picked on. */
type PageMark = { id: string; n: number } & ({ quote: string } | { path: string; signature?: string; where?: string });

const GAP = 6;
/** How long the page has to find an opened comment, a loader showing, before its box opens at the bottom. */
const PLACE_REPLY_MS = 2000;
const MAX_SIGNATURE_LENGTH = 2048;
/** 201 characters, each maybe two units: what an anchor's text hash is taken from, and one past it. */
const MAX_LINK_TEXT_LENGTH = 402;

function isBox(value: unknown): value is FrameBox {
	if (!value || typeof value !== "object") return false;
	const box = value as Record<string, unknown>;
	return ["x", "y", "w", "h"].every((key) => typeof box[key] === "number" && Number.isFinite(box[key]));
}

function isElementPath(value: unknown): value is string {
	return typeof value === "string" && value.length <= ARTIFACT_COMMENT_MAX_PATH_LENGTH && ARTIFACT_COMMENT_PATH_PATTERN.test(value);
}

function isElementSignature(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= MAX_SIGNATURE_LENGTH;
}

/** A message from the page's comment mode (backend/pkg/pagecomments: in the render bootstrap, or served into a Cloud page) about comments, or null. The page may forge any of them. */
function readCommentMessage(data: unknown): { method: string; params: Record<string, unknown> } | null {
	if (!data || typeof data !== "object") return null;
	const message = data as Record<string, unknown>;
	if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || !message.method.startsWith("ao/comment")) return null;
	const params = message.params && typeof message.params === "object" ? (message.params as Record<string, unknown>) : {};
	return { method: message.method, params };
}

/** The page's iframe under `wrapper`, kept as the page is replaced. */
export function useFrameIn(wrapperRef: RefObject<HTMLElement | null>): HTMLIFrameElement | null {
	const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
	useEffect(() => {
		const wrapper = wrapperRef.current;
		if (!wrapper) return;
		const find = () => setFrame(wrapper.querySelector("iframe"));
		find();
		const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver(find);
		observer?.observe(wrapper, { childList: true, subtree: true });
		return () => observer?.disconnect();
	}, [wrapperRef]);
	return frame;
}

/** How much a transform scales the frame on screen: its drawn width over its layout width, 1 when unknown. */
export function frameScale(frame: HTMLIFrameElement, at: DOMRect): number {
	const scale = frame.offsetWidth > 0 ? at.width / frame.offsetWidth : 1;
	return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

/** Places `popover` beside a box in the frame: under it, or above it without room. `hideOutside` hides it, draft kept, while the box is scrolled out of the frame, or of a scroller in it. */
function usePlaceBeside(popoverRef: RefObject<HTMLElement | null>, frame: HTMLIFrameElement | null, box: FrameBox | null, hideOutside = false) {
	const overlay = useArtifactOverlay();
	useLayoutEffect(() => {
		const popover = popoverRef.current;
		if (!popover || !frame || !box) return;
		const place = () => {
			const at = frame.getBoundingClientRect();
			// The box is in the frame's own CSS px; a Cloud or host page's frame zooms with a scale transform.
			const scale = frameScale(frame, at);
			const anchor = { top: at.top + box.y * scale, bottom: at.top + (box.y + box.h) * scale, left: at.left + box.x * scale };
			const placed = placeBeside(overlay, anchor, popover.offsetWidth, popover.offsetHeight, GAP);
			popover.style.top = `${placed.top}px`;
			popover.style.left = `${placed.left}px`;
			popover.style.maxHeight = `${placed.maxHeight}px`;
			const laidOut = at.width > 0 && at.height > 0;
			const outside = box.scrolledAway || anchor.bottom <= at.top || anchor.top >= at.bottom || anchor.left >= at.right || anchor.left + box.w * scale <= at.left;
			popover.style.visibility = hideOutside && laidOut && outside ? "hidden" : "";
		};
		place();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
		observer?.observe(popover);
		window.addEventListener("resize", place);
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", place);
		};
	}, [box, frame, hideOutside, overlay, popoverRef]);
}

/**
 * Comments on a local HTML artifact's page, through the page's bootstrap: in
 * comment mode (the header's Comments button) the page outlines the element
 * under the pointer and a click opens a comment on it, beside it (released
 * selected text opens one on that text); unsent
 * comments show tinted with numbered pins, and a pin, or the comment in the
 * file's list, opens its popover beside its text. Esc closes the open comment,
 * then leaves comment mode.
 */
export function LocalArtifactPageComments({ annotation, path, queue, wrapperRef }: {
	annotation: FileAnnotationModel;
	path: string;
	queue: ArtifactCommentQueue;
	wrapperRef: RefObject<HTMLElement | null>;
}) {
	const frame = useFrameIn(wrapperRef);
	const { comments, key, noFeedback } = queue;
	const canComment = !noFeedback;
	const linkThread = queue.published?.thread;
	const picking = useArtifactCommentsStore((state) => state.pickingFor === key);
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === key ? state.shown.id : null));
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	const setPicking = useArtifactCommentsStore((state) => state.setPicking);
	const [theme] = useState(() => ({ ...noteBridgeTheme(), pins: notePinColors() }));
	// Where each picked element is in the frame, by its comment box's key: every open box keeps its place.
	const [pickedBoxes, setPickedBoxes] = useState<Record<string, FrameBox>>({});
	// The box last picked, shown over the other open boxes.
	const [activeKey, setActiveKey] = useState<string | null>(null);
	const [shownBox, setShownBox] = useState<FrameBox | null>(null);
	// The page has had its time to find the shown thread's place: without one, its box opens at the bottom.
	const [placeSettled, setPlaceSettled] = useState(false);
	const target = annotation.targets.find((open) => isPickedTarget(open) && open.path === path && fileAnnotationKey(open) === activeKey)
		?? annotation.targets.findLast((open) => isPickedTarget(open) && open.path === path);
	const targetKey = target ? fileAnnotationKey(target) : null;
	const pickedBox = targetKey ? pickedBoxes[targetKey] ?? null : null;
	// A box that closed lets its place go.
	const openKeys = annotation.targets.filter((open) => isPickedTarget(open) && open.path === path).map(fileAnnotationKey).join("\n");
	useEffect(() => {
		const open = new Set(openKeys ? openKeys.split("\n") : []);
		setPickedBoxes((boxes) => (Object.keys(boxes).every((boxKey) => open.has(boxKey)) ? boxes : Object.fromEntries(Object.entries(boxes).filter(([boxKey]) => open.has(boxKey)))));
	}, [openKeys]);

	const marks = useMemo(
		() => comments.flatMap((comment, index): PageMark[] => {
			const { id, place } = comment;
			if (place.kind === "selection") return [{ id, n: index + 1, quote: place.quote }];
			if (place.kind !== "described" || !place.path) return [];
			// The queue gives a link thread a path alone only while the page shown is the one it was written on.
			return [{ id, n: index + 1, path: place.path, ...(place.signature ? { signature: place.signature } : linkThread?.(id) ? { where: place.where } : {}) }];
		}),
		[comments, linkThread],
	);
	const shownIndex = shownId ? comments.findIndex((comment) => comment.id === shownId) : -1;
	const reveal = shownIndex >= 0 ? shownId : null;
	const pending = target?.quote ?? null;
	const context = useMemo(() => ({ on: true, picking, select: canComment, pending, ...theme, marks, reveal }), [canComment, marks, pending, picking, reveal, theme]);
	const contextRef = useRef(context);
	contextRef.current = context;
	const canCommentRef = useRef(canComment);
	canCommentRef.current = canComment;

	// The page hears the comments' state now, on every load, and that they are off when this goes.
	useEffect(() => {
		if (!frame) return;
		const post = (comments: object) => frame.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { comments } }, "*");
		post(context);
		const onLoad = () => post(contextRef.current);
		frame.addEventListener("load", onLoad);
		return () => frame.removeEventListener("load", onLoad);
	}, [context, frame]);
	useEffect(() => {
		if (!frame) return;
		return () => frame.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { comments: { on: false } } }, "*");
	}, [frame]);
	useEffect(() => {
		setShownBox(null);
		setPlaceSettled(false);
		if (!reveal) return;
		const timer = setTimeout(() => setPlaceSettled(true), PLACE_REPLY_MS);
		return () => clearTimeout(timer);
	}, [reveal]);

	const annotationRef = useRef(annotation);
	annotationRef.current = annotation;
	// The page reports the rect of its last pick, or of the pending quote's text.
	const followedKey = target && (targetKey === activeKey || target.quote) ? targetKey : null;
	// A box that came back with the page shows once the page reports where its text is.
	const unplaced = Boolean(target?.restored && !pickedBox);
	const state = { shownId, targetKey: unplaced ? null : targetKey, followedKey, unplaced };
	const stateRef = useRef(state);
	stateRef.current = state;
	// Closes one layer (box, shown note, comment mode); false lets the Escape go on (closing the preview, say).
	const escapeOneLayer = useCallback((): boolean => {
		const model = annotationRef.current;
		const open = model.targets.find((item) => isPickedTarget(item) && fileAnnotationKey(item) === stateRef.current.targetKey);
		if (open) model.cancel(open);
		else if (stateRef.current.shownId) setShown(null);
		else if (useArtifactCommentsStore.getState().pickingFor === key) setPicking(null);
		else return false;
		return true;
	}, [key, setPicking, setShown]);
	const dismissEmptyComposer = useCallback(() => {
		const model = annotationRef.current;
		const open = model.targets.find((item) => isPickedTarget(item) && item.path === path && fileAnnotationKey(item) === stateRef.current.targetKey);
		if (open && !model.draftFor(open).trim()) model.cancel(open);
	}, [path]);
	// When the page's report of a press closed a layer, so main's report of it, coming second, does nothing.
	const pageEscapeAtRef = useRef(Number.NEGATIVE_INFINITY);
	// In a preview or full screen main dispatches the page's Escape on the frame: it is handled here first.
	useEffect(() => {
		if (!frame) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.target !== frame || event.defaultPrevented) return;
			if (performance.now() - pageEscapeAtRef.current < SAME_ESCAPE_MS) {
				pageEscapeAtRef.current = Number.NEGATIVE_INFINITY;
				event.preventDefault();
				event.stopImmediatePropagation();
				return;
			}
			// An open menu over the page takes it (one closing still matches [role='menu']).
			if (Array.from(document.querySelectorAll("[role='menu'][data-state='open']")).some((menu) => menu.getClientRects().length > 0)) return;
			if (!escapeOneLayer()) return;
			event.preventDefault();
			event.stopImmediatePropagation();
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [escapeOneLayer, frame]);
	useEffect(() => {
		if (!frame) return;
		const onMessage = (event: MessageEvent) => {
			if (event.source !== frame.contentWindow) return;
			const message = readCommentMessage(event.data);
			if (!message) return;
			const { method, params } = message;
			const model = annotationRef.current;
			if (method === "ao/commentPick") {
				const text = typeof params.text === "string" ? params.text.trim() : "";
				const inPicking = useArtifactCommentsStore.getState().pickingFor === key;
				if (!isBox(params.rect) || !canCommentRef.current || (!inPicking && !text)) return;
				// An element with no text (an image, a chart) is told by what it is, and found again by its signature.
				const element = text ? undefined : describeElementBy(typeof params.tag === "string" ? params.tag : "", typeof params.name === "string" ? params.name : "");
				const next = text
					? { path, side: "file" as const, surface: "focused" as const, quote: text }
					: { path, side: "file" as const, surface: "focused" as const, element, ...(isElementPath(params.path) ? { elementPath: params.path, ...(isElementSignature(params.signature) ? { elementSignature: params.signature } : {}), ...(typeof params.linkText === "string" ? { elementLinkText: params.linkText.slice(0, MAX_LINK_TEXT_LENGTH) } : {}) } : {}) };
				const nextKey = fileAnnotationKey(next);
				// A new pick replaces another box left empty.
				for (const open of model.targets) if (isPickedTarget(open) && open.path === path && fileAnnotationKey(open) !== nextKey && !model.draftFor(open).trim()) model.cancel(open);
				setActiveKey(nextKey);
				const box = params.rect;
				setPickedBoxes((boxes) => ({ ...boxes, [nextKey]: box }));
				setShown(null);
				// begin would close an open box.
				const open = model.targets.find((target) => fileAnnotationKey(target) === nextKey);
				if (!open || open.restored) model.begin(next);
				else if ((open.elementSignature ?? "") !== ("elementSignature" in next ? next.elementSignature ?? "" : "")) {
					// Another element now at the same place: the open box is about it, with what was typed.
					const draft = model.draftFor(open);
					model.cancel(open);
					model.begin(next);
					if (draft) model.setDraft(next, draft);
				}
			} else if (method === "ao/commentPickRect") {
				const pickKey = stateRef.current.followedKey;
				if (pickKey && isBox(params.rect)) {
					const box = params.rect;
					setPickedBoxes((boxes) => (pickKey in boxes || stateRef.current.unplaced ? { ...boxes, [pickKey]: box } : boxes));
				}
			} else if (method === "ao/commentMark") {
				if (typeof params.id === "string") useArtifactCommentsStore.getState().toggleShown(key, params.id);
			} else if (method === "ao/commentRect") {
				if (params.id === stateRef.current.shownId) {
					// No place yet may be a page still drawing: the timer decides when it has none.
					setShownBox(isBox(params.rect) ? { ...params.rect, scrolledAway: params.scrolledAway === true } : null);
				}
			} else if (method === "ao/commentDismiss") {
				dismissEmptyComposer();
			} else if (method === "ao/commentEscape") {
				// Main reports the same press inside a preview, full screen or Find (above).
				if (!heldByEscapeSurface(frame) && escapeOneLayer()) pageEscapeAtRef.current = performance.now();
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [dismissEmptyComposer, escapeOneLayer, frame, key, path, setPicking, setShown]);

	const composerRef = useRef<HTMLDivElement>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	const overlay = useArtifactOverlay();
	usePlaceBeside(composerRef, frame, target ? pickedBox : null);
	usePlaceBeside(cardRef, frame, shownBox, true);
	const shown = shownIndex >= 0 ? comments[shownIndex]! : null;
	useDismissShown(cardRef, Boolean(shown && shownBox));
	const composerOpen = Boolean(target && pickedBox);
	useEffect(() => {
		if (!composerOpen) return;
		const onPointerDown = (event: PointerEvent) => {
			const el = event.target as Element | null;
			if (el?.closest?.("[data-artifact-comment-ui], [role='menu']")) return;
			const dialog = el?.closest?.("[role='dialog'], [role='alertdialog']");
			if (dialog && !(composerRef.current && dialog.contains(composerRef.current))) return;
			dismissEmptyComposer();
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		return () => document.removeEventListener("pointerdown", onPointerDown, true);
	}, [composerOpen, dismissEmptyComposer]);

	return (
		<>
			{target && pickedBox
				? createPortal(
					<div
						className="z-overlay"
						data-artifact-comment-ui=""
						ref={composerRef}
						style={{ left: 0, position: "fixed", top: 0, zIndex: "calc(var(--z-overlay) + 1)" }}
					>
						<FileAnnotationComposer annotation={annotation} autoFocus key={targetKey} target={target} />
					</div>,
					overlay.container,
				)
				: null}
			{shown && shownBox
				? createPortal(
					<div
						className="fixed flex flex-col"
						data-artifact-comment-ui=""
						ref={cardRef}
						// No higher: its "Delete this thread?" dialog opens over it.
						style={{ left: 0, top: 0, zIndex: "var(--z-overlay)" }}
					>
						<ShownLocalNote comment={shown} key={shown.id} queue={queue} />
					</div>,
					overlay.container,
				)
				: null}
			{shown && !shownBox && marks.some((mark) => mark.id === shown.id) ? <UnplacedNoteBox comment={shown} key={shown.id} queue={queue} waiting={!placeSettled} /> : null}
		</>
	);
}
