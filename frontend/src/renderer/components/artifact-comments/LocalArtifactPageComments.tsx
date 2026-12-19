import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { FileAnnotationComposer, fileAnnotationKey, isPickedTarget, type FileAnnotationModel } from "../WorkspaceDiffView";
import { ShownLocalCommentCard, useDismissShown } from "./LocalArtifactComments";
import { describeElementBy } from "../ArtifactSelectionAsk";
import { commentBridgeTheme } from "./useCommentBridge";
import { ARTIFACT_COMMENT_POPOVER_CLASS } from "./artifact-comment-popover";

type FrameBox = { x: number; y: number; w: number; h: number };

const GAP = 6;

function isBox(value: unknown): value is FrameBox {
	if (!value || typeof value !== "object") return false;
	const box = value as Record<string, unknown>;
	return ["x", "y", "w", "h"].every((key) => typeof box[key] === "number" && Number.isFinite(box[key]));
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
function useFrameIn(wrapperRef: RefObject<HTMLElement | null>): HTMLIFrameElement | null {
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

/** Places `popover` beside a box in the frame: under it, or above it without room. */
function usePlaceBeside(popoverRef: RefObject<HTMLElement | null>, frame: HTMLIFrameElement | null, box: FrameBox | null) {
	useLayoutEffect(() => {
		const popover = popoverRef.current;
		if (!popover || !frame || !box) return;
		const place = () => {
			const at = frame.getBoundingClientRect();
			// The box is in the frame's own CSS px; a Cloud or host page's frame zooms with a scale transform.
			const scale = frameScale(frame, at);
			const top = at.top + box.y * scale;
			const bottom = at.top + (box.y + box.h) * scale;
			const below = bottom + GAP;
			popover.style.top = `${below + popover.offsetHeight <= window.innerHeight - GAP ? below : Math.max(GAP, top - GAP - popover.offsetHeight)}px`;
			popover.style.left = `${Math.min(Math.max(GAP, at.left + box.x * scale), window.innerWidth - popover.offsetWidth - GAP)}px`;
		};
		place();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
		observer?.observe(popover);
		window.addEventListener("resize", place);
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", place);
		};
	}, [box, frame, popoverRef]);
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
	const { comments, key } = queue;
	const picking = useArtifactCommentsStore((state) => state.pickingFor === key);
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === key ? state.shown.id : null));
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	const setPicking = useArtifactCommentsStore((state) => state.setPicking);
	const [theme] = useState(() => commentBridgeTheme());
	// Where each picked element is in the frame, by its comment box's key: every open box keeps its place.
	const [pickedBoxes, setPickedBoxes] = useState<Record<string, FrameBox>>({});
	// The box last picked: shown over the other open boxes until it closes, and the one that follows the page as it scrolls.
	const [activeKey, setActiveKey] = useState<string | null>(null);
	const [shownBox, setShownBox] = useState<FrameBox | null>(null);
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
		() => comments.flatMap((comment, index) => (comment.place.kind === "selection" ? [{ id: comment.id, n: index + 1, quote: comment.place.quote }] : [])),
		[comments],
	);
	const shownIndex = shownId ? comments.findIndex((comment) => comment.id === shownId) : -1;
	const reveal = shownIndex >= 0 ? shownId : null;
	const pending = target?.quote ?? null;
	const context = useMemo(() => ({ on: true, picking, pending, accent: theme.accent, tint: theme.tint, marks, reveal }), [marks, pending, picking, reveal, theme]);
	const contextRef = useRef(context);
	contextRef.current = context;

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
		if (!reveal) setShownBox(null);
	}, [reveal]);

	const annotationRef = useRef(annotation);
	annotationRef.current = annotation;
	// The page follows the box it last picked, or the text of the box shown: another box shown can't take its place.
	const followedKey = target && (targetKey === activeKey || target.quote) ? targetKey : null;
	const stateRef = useRef({ shownId, targetKey, followedKey });
	stateRef.current = { shownId, targetKey, followedKey };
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
				if (!isBox(params.rect) || useArtifactCommentsStore.getState().pickingFor !== key) return;
				// An element with no text (an image, a chart) is told by what it is, not found again by its text.
				const element = text ? undefined : describeElementBy(typeof params.tag === "string" ? params.tag : "", typeof params.name === "string" ? params.name : "");
				const next = text
					? { path, side: "file" as const, surface: "focused" as const, quote: text }
					: { path, side: "file" as const, surface: "focused" as const, element };
				const nextKey = fileAnnotationKey(next);
				// A new pick replaces another box left empty.
				for (const open of model.targets) if (isPickedTarget(open) && open.path === path && fileAnnotationKey(open) !== nextKey && !model.draftFor(open).trim()) model.cancel(open);
				setActiveKey(nextKey);
				const box = params.rect;
				setPickedBoxes((boxes) => ({ ...boxes, [nextKey]: box }));
				setShown(null);
				// Picking the same element again brings its open box back, with what it holds (begin would close it).
				if (!model.targets.some((open) => fileAnnotationKey(open) === nextKey)) model.begin(next);
			} else if (method === "ao/commentPickRect") {
				const pickKey = stateRef.current.followedKey;
				if (pickKey && isBox(params.rect)) {
					const box = params.rect;
					setPickedBoxes((boxes) => (pickKey in boxes ? { ...boxes, [pickKey]: box } : boxes));
				}
			} else if (method === "ao/commentMark") {
				if (typeof params.id === "string") setShown({ key, id: params.id });
			} else if (method === "ao/commentRect") {
				if (params.id === stateRef.current.shownId) setShownBox(isBox(params.rect) ? params.rect : null);
			} else if (method === "ao/commentEscape") {
				const open = model.targets.find((item) => isPickedTarget(item) && fileAnnotationKey(item) === stateRef.current.targetKey);
				if (open) model.cancel(open);
				else if (stateRef.current.shownId) setShown(null);
				else setPicking(null);
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [frame, key, path, setPicking, setShown]);

	const composerRef = useRef<HTMLDivElement>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	usePlaceBeside(composerRef, frame, target ? pickedBox : null);
	usePlaceBeside(cardRef, frame, shownBox);
	const shown = shownIndex >= 0 ? comments[shownIndex]! : null;
	useDismissShown(cardRef, Boolean(shown && shownBox));

	return (
		<>
			{target && pickedBox
				? createPortal(
					<div
						className="z-overlay w-96 max-w-[calc(100vw-1rem)] [&_form]:shadow-lg"
						data-artifact-comment-ui=""
						ref={composerRef}
						style={{ left: 0, position: "fixed", top: 0, zIndex: "calc(var(--z-overlay) + 1)" }}
					>
						<FileAnnotationComposer annotation={annotation} autoFocus key={targetKey} target={target} />
					</div>,
					document.body,
				)
				: null}
			{shown && shownBox
				? createPortal(
					<div
						className={`fixed flex max-h-[calc(100vh-12px)] w-80 max-w-[calc(100vw-1rem)] flex-col overflow-hidden ${ARTIFACT_COMMENT_POPOVER_CLASS}`}
						data-artifact-comment-ui=""
						ref={cardRef}
						style={{ left: 0, top: 0, zIndex: "calc(var(--z-overlay) + 1)" }}
					>
						<ShownLocalCommentCard comment={shown} number={shownIndex + 1} queue={queue} />
					</div>,
					document.body,
				)
				: null}
		</>
	);
}
