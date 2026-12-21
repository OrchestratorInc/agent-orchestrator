import { createContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "@/components/app-icons";
import {
	artifactCommentAnchorKey,
	placeCommentsPopover,
	type ArtifactCommentAnchor,
	type ArtifactCommentThread,
	type CommentsSelectionRect,
} from "../../../shared/artifact-comments";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { useArtifactCommentsStore, type PendingArtifactComment } from "../../stores/artifact-comments-store";
import { Button } from "../ui/button";
import { ArtifactCommentsMedia } from "./ArtifactCommentsMedia";
import { ShownLocalCommentCard, useDismissShown } from "./LocalArtifactComments";
import { primaryModifierPrefix } from "../../lib/platform";
import { ARTIFACT_COMMENT_POPOVER_CLASS } from "./artifact-comment-popover";

/**
 * The artifact view's comment list, for its image or video: present, the
 * file's media takes comments on a point, a box or a moment of it.
 */
export const LocalMediaCommentsContext = createContext<ArtifactCommentQueue | null>(null);

// A bounded column: in a short stage the header stays and the form scrolls, so its buttons stay reachable.
const CARD_CLASS = `absolute right-2 z-overlay flex w-[min(22rem,calc(100%-1rem))] flex-col overflow-hidden ${ARTIFACT_COMMENT_POPOVER_CLASS}`;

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

/**
 * An image or video artifact that is not published, taking comments the way a
 * published one does, in comment mode (the header's Comments button): a
 * click is a point, a drag a box (on a video, at its current moment). The
 * comment box opens beside it with Add comment and Send to agent; added
 * comments show as numbered pins (on a video, badges on its seek bar), and a
 * pin opens its comment, in or out of comment mode. Esc leaves comment mode.
 */
export function LocalArtifactMediaComments({ active, crossOrigin, kind, onDraftOpenChange, onError, onStale, positionKey, queue, src, title }: {
	active?: boolean;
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
	const { addAt, comments, key, sendAt, status } = queue;
	const threads = useMemo(() => comments.flatMap((comment) => asThread(comment) ?? []), [comments]);
	const [picked, setPicked] = useState<ArtifactCommentAnchor | null>(null);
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
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	const picking = useArtifactCommentsStore((state) => state.pickingFor === key);
	// Esc leaves comment mode once no new comment's box is open (its box closes on Esc first).
	useEffect(() => {
		if (!picking || picked) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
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
	const [text, setText] = useState("");
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const stageRef = useRef<HTMLDivElement>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	const [placement, setPlacement] = useState<{ top: number; maxHeight: number } | null>(null);
	useEffect(() => {
		if (!picked) return;
		const frame = window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
		return () => window.cancelAnimationFrame(frame);
	}, [picked]);
	useLayoutEffect(() => {
		const stage = stageRef.current;
		const card = cardRef.current;
		if ((!picked && !shown) || !stage || !card) return setPlacement(null);
		setPlacement(placeCommentsPopover(selection, stage.clientHeight, card.offsetHeight));
	}, [picked, selection, shown, text]);
	useDismissShown(cardRef, Boolean(shown));
	const close = () => {
		setPicked(null);
		setText("");
	};
	const sending = status === "sending";
	const add = () => {
		if (!picked || !text.trim()) return;
		addAt({ kind: "media", anchor: picked }, text);
		close();
	};
	const sendNow = () => {
		if (!picked || !text.trim() || sending) return;
		void sendAt({ kind: "media", anchor: picked }, text);
		close();
	};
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
				onPick={picking ? (anchor) => {
					setPicked(anchor);
					setText("");
				} : undefined}
				// A comment's own pin or badge opens its popover.
				onSelect={(anchorKey) => {
					const comment = comments.find((item) => item.place.kind === "media" && artifactCommentAnchorKey(item.place.anchor) === anchorKey);
					if (comment) setShown({ key, id: comment.id });
				}}
				onSelection={setSelection}
				picked={picked}
				positionKey={positionKey}
				selected={picked ? artifactCommentAnchorKey(picked) : shownAnchor ? artifactCommentAnchorKey(shownAnchor) : null}
				src={src}
				threads={threads}
				title={title}
			/>
			{picked ? (
				<div
					className={CARD_CLASS}
					data-artifact-comment-ui=""
					data-testid="local-media-comment-card"
					ref={cardRef}
					style={placement ? { top: placement.top, maxHeight: placement.maxHeight } : { top: 8 }}
				>
					<div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pl-3 pr-1.5">
						<span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{t("artifactComments.local.cardTitle")}</span>
						<Button aria-label={t("common.close")} onClick={close} size="icon-xs" type="button" variant="quiet">
							<X aria-hidden="true" className="size-icon-sm" />
						</Button>
					</div>
					<form
						className="flex flex-col gap-2 p-2.5"
						onSubmit={(event) => {
							event.preventDefault();
							sendNow();
						}}
					>
						<div className="rounded-lg border border-ring bg-background px-2.5 py-2">
							<textarea
								aria-label={t("artifactComments.local.cardTitle")}
								className="block min-h-10 w-full resize-none border-0 bg-transparent text-control leading-5 text-foreground outline-none placeholder:text-muted-foreground"
								onChange={(event) => setText(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Escape") {
										event.preventDefault();
										close();
									} else if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.nativeEvent.isComposing) {
										// Enter adds the comment to the file's others; Cmd/Ctrl+Enter sends it to the agent now.
										event.preventDefault();
										if (event.metaKey || event.ctrlKey) sendNow();
										else add();
									}
								}}
								placeholder={t("files.feedbackPlaceholder")}
								ref={textareaRef}
								rows={2}
								value={text}
							/>
							<div className="mt-1 flex items-center justify-end gap-1">
								<span className="mr-auto min-w-0 truncate text-caption text-passive">{t("artifactComments.local.shortcut", { mod: primaryModifierPrefix() })}</span>
								<Button className="px-2" disabled={!text.trim() || sending} size="sm" type="submit" variant="quiet">{t("artifactComments.local.send")}</Button>
								<Button className="px-2" disabled={!text.trim()} onClick={add} size="sm" type="button" variant="primary">{t("artifactComments.local.add")}</Button>
							</div>
						</div>
					</form>
				</div>
			) : shown ? (
				<div
					className={CARD_CLASS}
					data-artifact-comment-ui=""
					ref={cardRef}
					style={placement ? { top: placement.top, maxHeight: placement.maxHeight } : { top: 8 }}
				>
					<ShownLocalCommentCard comment={shown} number={shownIndex + 1} queue={queue} />
				</div>
			) : null}
		</div>
	);
}
