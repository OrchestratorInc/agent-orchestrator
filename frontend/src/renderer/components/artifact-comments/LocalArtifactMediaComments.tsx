import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
	artifactCommentAnchorKey,
	placeCommentsPopover,
	type ArtifactCommentAnchor,
	type ArtifactCommentThread,
	type CommentsSelectionRect,
} from "../../../shared/artifact-comments";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { useArtifactZoomController } from "../../lib/artifact-zoom";
import { useArtifactCommentsStore, type PendingArtifactComment } from "../../stores/artifact-comments-store";
import { ArtifactCommentsMedia } from "./ArtifactCommentsMedia";
import { ArtifactNoteBox } from "./ArtifactNoteBox";
import { ShownLocalNote, useDismissShown } from "./LocalArtifactComments";

/**
 * The artifact view's comment list, for its image or video: present, the
 * file's media takes comments on a point, a box or a moment of it.
 */
export const LocalMediaCommentsContext = createContext<ArtifactCommentQueue | null>(null);

/** Told while the media view is drawn: without it (SVG source, a failed load) its threads open at the bottom of the view. */
export const LocalMediaDrawnContext = createContext<((drawn: boolean) => void) | null>(null);

/** The artifact view around its zoomed content, where a zoomed drawing puts its comment box: full size and in view. */
export const LocalMediaBoxLayerContext = createContext<HTMLElement | null>(null);

// The box itself takes the stage's width less its margins, at most its own: never wider than a narrow pane.
const BOX_CLASS = "absolute right-2 z-overlay flex select-text w-80 max-w-[calc(100%-1rem)] flex-col";

/** An unsent comment drawn as an open thread of one, so the media draws its pin, box or seek-bar badge. */
function asThread(comment: PendingArtifactComment): ArtifactCommentThread | null {
	if (comment.place.kind !== "media") return null;
	return {
		id: comment.id,
		version: 0,
		status: "open",
		anchor: comment.place.anchor,
		createdAt: comment.createdAt,
		updatedAt: comment.createdAt,
		resolvedBy: null,
		resolvedAt: null,
		sentToAgentAt: null,
		sentToAgentCount: 0,
		comments: [{ id: comment.id, threadId: comment.id, author: { id: null, name: "" }, clientId: "", body: comment.feedback, createdAt: comment.createdAt, editedAt: null, deleted: false }],
	};
}

/** Comments on an unpublished image or video: a point or a box (on a video, at its moment). */
export function LocalArtifactMediaComments({ active, boxLayer = null, crossOrigin, kind, onDraftOpenChange, onError, onStale, positionKey, queue, src, title }: {
	active?: boolean;
	/** Where the comment box goes when the view around this zooms it; its own stage otherwise. */
	boxLayer?: HTMLElement | null;
	crossOrigin?: "anonymous" | "use-credentials";
	kind: "image" | "video";
	onDraftOpenChange?: (open: boolean) => void;
	onError?: () => void;
	onStale?: () => void;
	positionKey?: string;
	queue: ArtifactCommentQueue;
	src: string;
	title: string;
}) {
	const { t } = useTranslation();
	const { addAt, canSend, comments, key, noFeedback } = queue;
	const setDrawn = useContext(LocalMediaDrawnContext);
	useLayoutEffect(() => {
		setDrawn?.(true);
		return () => setDrawn?.(false);
	}, [setDrawn]);
	const threads = useMemo(() => comments.flatMap((comment) => asThread(comment) ?? []), [comments]);
	const noteIndexByAnchor = useMemo(() => {
		const index = new Map<string, { firstIndex: number; count: number }>();
		comments.forEach((comment, firstIndex) => {
			if (comment.place.kind !== "media") return;
			const anchorKey = artifactCommentAnchorKey(comment.place.anchor);
			const entry = index.get(anchorKey);
			if (entry) entry.count += 1;
			else index.set(anchorKey, { firstIndex, count: 1 });
		});
		return index;
	}, [comments]);
	const [picked, setPicked] = useState<ArtifactCommentAnchor | null>(null);
	// A box left open on a file that no longer takes new comments closes.
	if (picked && noFeedback) setPicked(null);
	const pickedRef = useRef(picked);
	useLayoutEffect(() => {
		pickedRef.current = picked;
	}, [picked]);
	useEffect(() => {
		onDraftOpenChange?.(Boolean(picked));
	}, [onDraftOpenChange, picked]);
	useEffect(() => () => {
		onDraftOpenChange?.(false);
	}, [onDraftOpenChange]);
	const [selection, setSelection] = useState<CommentsSelectionRect | null>(null);
	const toggleShown = useArtifactCommentsStore((state) => state.toggleShown);
	const picking = useArtifactCommentsStore((state) => state.pickingFor === key);
	// Esc leaves comment mode once no new comment's box is open (its box closes on Esc first).
	useEffect(() => {
		if (!picking || picked) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			event.preventDefault();
			useArtifactCommentsStore.getState().setPicking(null);
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [picked, picking]);
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === key ? state.shown.id : null));
	// The comment whose popover is open, from its pin or the file's list; a new comment's box comes first.
	const shownIndex = !picked && shownId ? comments.findIndex((comment) => comment.id === shownId && comment.place.kind === "media") : -1;
	const shown = shownIndex >= 0 ? comments[shownIndex]! : null;
	const shownAnchor = shown?.place.kind === "media" ? shown.place.anchor : null;
	const stageRef = useRef<HTMLDivElement>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	const [placement, setPlacement] = useState<{ top: number; maxHeight: number } | null>(null);
	const zoomController = useArtifactZoomController();
	useLayoutEffect(() => {
		const stage = stageRef.current;
		const card = cardRef.current;
		if ((!picked && !shown) || !stage || !card) return setPlacement(null);
		const area = boxLayer ?? stage;
		const place = () => {
			let local = selection;
			if (boxLayer) {
				// The stage scrolls and scales under the layer.
				const top = boxLayer.getBoundingClientRect().top;
				const mark = stage.querySelector("[data-selection-target]")?.getBoundingClientRect();
				local = mark ? { top: mark.top - top, bottom: mark.bottom - top } : null;
			}
			const next = placeCommentsPopover(local, area.clientHeight, card.offsetHeight);
			setPlacement((current) => (current?.top === next.top && current.maxHeight === next.maxHeight ? current : next));
		};
		place();
		// The box grows as its comment wraps, and the area with the pane: placed again so it stays in.
		const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
		resized?.observe(card);
		resized?.observe(area);
		if (!boxLayer) return () => resized?.disconnect();
		let frame = 0;
		// After the view has applied the zoom or scroll.
		const later = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(place);
		};
		boxLayer.addEventListener("scroll", later, true);
		const unsubscribe = zoomController?.subscribe(later);
		return () => {
			cancelAnimationFrame(frame);
			resized?.disconnect();
			boxLayer.removeEventListener("scroll", later, true);
			unsubscribe?.();
		};
	}, [boxLayer, picked, selection, shown, zoomController]);
	useDismissShown(cardRef, Boolean(shown));
	const close = () => setPicked(null);
	const atAnchors = (anchorKeys: readonly string[]) => comments.filter((item) => item.place.kind === "media" && anchorKeys.includes(artifactCommentAnchorKey(item.place.anchor)));
	const box = picked || shown ? (
		<div
			className={BOX_CLASS}
			data-artifact-comment-ui=""
			data-testid={picked ? "local-media-comment-card" : undefined}
			ref={cardRef}
			style={placement ? { top: placement.top, maxHeight: placement.maxHeight } : { top: 8 }}
		>
			{picked ? (
				<ArtifactNoteBox
					className="w-full"
					key={artifactCommentAnchorKey(picked)}
					label={t("chat.annotation.commentLabel")}
					onAdd={(text) => {
						addAt({ kind: "media", anchor: picked }, text);
						close();
					}}
					onAddToChat={(text) => {
						addAt({ kind: "media", anchor: picked }, text, "chat");
						close();
					}}
					onClose={close}
					onSendInChat={(text) => {
						addAt({ kind: "media", anchor: picked }, text, "send");
						close();
					}}
					sendDisabled={!canSend}
				/>
			) : shown ? <ShownLocalNote className="w-full" comment={shown} key={shown.id} queue={queue} /> : null}
		</div>
	) : null;
	return (
		<div className="relative size-full min-h-0 min-w-0" ref={stageRef}>
			<ArtifactCommentsMedia
				active={active}
				autoPlay={kind === "video"}
				crossOrigin={crossOrigin}
				kind={kind}
				onError={onError}
				// A fresh link remounts this view, which would drop an unsent comment: checked when the action fails.
				onStale={onStale ? () => {
					if (pickedRef.current) return false;
					onStale();
					return true;
				} : undefined}
				// Only in comment mode does a click or drag open a new comment.
				onPick={picking && !noFeedback ? setPicked : undefined}
				// A pin standing for more threads opens each in turn, then closes.
				onSelect={(anchorKey, anchorKeys = [anchorKey]) => {
					const here = atAnchors(anchorKeys);
					if (here.length === 0) return;
					const at = here.findIndex((item) => item.id === shownId);
					if (at < 0 || at + 1 >= here.length) toggleShown(key, here[at < 0 ? 0 : at]!.id);
					else toggleShown(key, here[at + 1]!.id);
				}}
				onSelection={setSelection}
				picked={picked}
				positionKey={positionKey}
				selected={picked ? artifactCommentAnchorKey(picked) : shownAnchor ? artifactCommentAnchorKey(shownAnchor) : null}
				src={src}
				pinText={(anchorKey) => {
					// The thread's number among the open threads, as the file's thread list shows it, with a + when more share the point.
					const note = noteIndexByAnchor.get(anchorKey);
					return note ? `${note.firstIndex + 1}${note.count > 1 ? "+" : ""}` : undefined;
				}}
				threads={threads}
				title={title}
				tone="note"
			/>
			{box && boxLayer ? createPortal(box, boxLayer) : box}
		</div>
	);
}
