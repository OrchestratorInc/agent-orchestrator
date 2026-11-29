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
import { LocalCommentCard, useDismissShown } from "./LocalArtifactComments";

/**
 * The artifact view's comment list, for its image or video: present, the
 * file's media takes comments on a point, a box or a moment of it.
 */
export const LocalMediaCommentsContext = createContext<ArtifactCommentQueue | null>(null);

// A bounded column: in a short stage the header stays and the form scrolls, so its buttons stay reachable.
const CARD_CLASS = "absolute right-2 z-overlay flex w-[min(22rem,calc(100%-1rem))] flex-col overflow-hidden rounded-lg border border-(--color-border-overlay) bg-overlay text-popover-foreground shadow-(--shadow-popover) animate-popover-in";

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
 * published one does: a click is a point, a drag a box (on a video, at its
 * current moment). The comment box opens beside it with Add comment and Send
 * now; added comments show as numbered pins (on a video, badges on its seek
 * bar), and their pin opens the file's list.
 */
export function LocalArtifactMediaComments({ active, crossOrigin, kind, onError, positionKey, queue, src, title }: {
	active?: boolean;
	crossOrigin?: "anonymous" | "use-credentials";
	kind: "image" | "video";
	onError?: () => void;
	positionKey?: string;
	queue: ArtifactCommentQueue;
	src: string;
	title: string;
}) {
	const { t } = useTranslation();
	const { addAt, comments, key } = queue;
	const threads = useMemo(() => comments.flatMap((comment) => asThread(comment) ?? []), [comments]);
	const [picked, setPicked] = useState<ArtifactCommentAnchor | null>(null);
	const [selection, setSelection] = useState<CommentsSelectionRect | null>(null);
	const setShown = useArtifactCommentsStore((state) => state.setShown);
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
	const add = () => {
		if (!picked || !text.trim()) return;
		addAt({ kind: "media", anchor: picked }, text);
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
				onPick={(anchor) => {
					setPicked(anchor);
					setText("");
				}}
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
							<X aria-hidden="true" className="size-3.5" />
						</Button>
					</div>
					{/* As a published artifact's new comment: one bordered field and Comment; Enter keeps it, Esc drops it. */}
					<div className="board-scrollbar min-h-0 flex-1 overflow-y-auto p-2">
						<div className="flex flex-col gap-1.5 rounded-md border border-logo-accent bg-background p-2">
							<textarea
								aria-label={t("artifactComments.newPlaceholder")}
								className="board-scrollbar max-h-40 min-h-10 w-full resize-none border-0 bg-transparent text-sm leading-5 text-foreground outline-none placeholder:text-muted-foreground"
								onChange={(event) => setText(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Escape") {
										event.preventDefault();
										close();
									} else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
										event.preventDefault();
										add();
									}
								}}
								placeholder={t("artifactComments.newPlaceholder")}
								ref={textareaRef}
								rows={2}
								value={text}
							/>
							<div className="flex justify-end gap-1">
								<Button disabled={!text.trim()} onClick={add} size="xs" type="button" variant="primary">{t("artifactComments.comment")}</Button>
							</div>
						</div>
					</div>
				</div>
			) : shown ? (
				<div
					className={CARD_CLASS}
					data-artifact-comment-ui=""
					ref={cardRef}
					style={placement ? { top: placement.top, maxHeight: placement.maxHeight } : { top: 8 }}
				>
					<LocalCommentCard
						comment={shown}
						number={shownIndex + 1}
						onClose={() => setShown(null)}
						name={title}
						onRemove={() => {
							queue.remove(shown.id);
							setShown(null);
						}}
						onSend={(note) => queue.sendOne(shown.id, note)}
					/>
				</div>
			) : null}
		</div>
	);
}
