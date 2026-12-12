import { annotationCard } from "../annotations/AnnotationStyles";
import { useTranslation } from "react-i18next";
import { X } from "@/components/app-icons";
import { formatArtifactCommentsWithMessage } from "../../../shared/artifact-comment-batch";
import { CLOUD_CHAT_MESSAGE_BYTES } from "../../../shared/chat-excerpt";
import { ArtifactCommentIcon } from "../artifact-comments/ArtifactCommentIcon";
import {
	artifactCommentsSessionKey,
	useArtifactCommentsStore,
	usePendingArtifactComments,
	type FocusedArtifact,
	unsentArtifactComments,
} from "../../stores/artifact-comments-store";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";

/** The artifact open in this session's viewer, when it has unsent comments. */
export function useFocusedArtifactComments(sessionId: string): { artifact: FocusedArtifact; count: number } | null {
	const artifact = useArtifactCommentsStore((state) => state.focused[artifactCommentsSessionKey(sessionId)]);
	const count = usePendingArtifactComments(artifact?.key ?? null).length;
	return artifact && count > 0 ? { artifact, count } : null;
}

/** The open artifact's comments travelling inside one chat message, and that message's text. */
export type CarriedArtifactComments = { key: string; ids: readonly string[]; text: string };

/**
 * The open artifact's unsent comments that fit with `typed` as one message,
 * comments first, marked as on their way (out of view, still saved): the agent
 * reads them with what was typed, in the same turn. Comments that do not fit
 * wait for the next message. Null when there are none, or `typed` is a command.
 */
export function takeFocusedArtifactComments(sessionId: string, typed: string, maxBytes = CLOUD_CHAT_MESSAGE_BYTES): CarriedArtifactComments | null {
	// A slash command must stay first in its message.
	if (typed.trimStart().startsWith("/")) return null;
	const state = useArtifactCommentsStore.getState();
	const artifact = state.focused[artifactCommentsSessionKey(sessionId)];
	if (!artifact) return null;
	const comments = unsentArtifactComments(state, artifact.key);
	if (comments.length === 0) return null;
	const formatted = formatArtifactCommentsWithMessage({ path: artifact.path, name: artifact.name, comments: comments.map(({ place, feedback }) => ({ place, feedback })) }, typed, maxBytes);
	if (!formatted) return null;
	const ids = comments.slice(0, formatted.count).map((comment) => comment.id);
	state.markSending(artifact.key, ids);
	return { key: artifact.key, ids, text: formatted.message };
}

/** The message carrying them was accepted: they are gone for good. */
export function settleCarriedArtifactComments(carried: CarriedArtifactComments): void {
	useArtifactCommentsStore.getState().settle(carried.key, carried.ids);
}

/** The message carrying them did not go: they are back on the list. */
export function releaseCarriedArtifactComments(carried: CarriedArtifactComments): void {
	useArtifactCommentsStore.getState().unmarkSending(carried.key, carried.ids);
}

/** A retry of the message that carried them: on their way again, if still saved. */
export function remarkCarriedArtifactComments(carried: CarriedArtifactComments): void {
	const state = useArtifactCommentsStore.getState();
	const saved = new Set((state.pending[carried.key]?.comments ?? []).map((comment) => comment.id));
	state.markSending(carried.key, carried.ids.filter((id) => saved.has(id)));
}

/**
 * In the chat box, first in its attachment row: the open artifact's unsent
 * comments, which go along with the next message. Pressing it opens their
 * list in the artifact view; the cross drops them.
 */
export function ArtifactCommentsChip({ artifact, count }: { artifact: FocusedArtifact; count: number }) {
	const { t } = useTranslation();
	const setReviewOpen = useArtifactCommentsStore((state) => state.setReviewOpen);
	const clear = useArtifactCommentsStore((state) => state.clear);
	const label = t("artifactComments.local.count", { count });
	return (
		<div className={`${annotationCard} has-[>button:first-child:hover]:bg-interactive-active`} data-testid="artifact-comments-chip">
			<Pressable
				aria-label={t("artifactComments.local.chipLabel", { comments: label, name: artifact.name })}
				className="flex h-full w-full min-w-0 select-none items-center gap-2 rounded-[inherit] pr-7 pl-3 text-left leading-tight focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
				onClick={() => setReviewOpen(artifact.key)}
				title={t("artifactComments.local.withMessage")}
			>
				<ArtifactCommentIcon />
				<span className="flex min-w-0 flex-col gap-1">
					<span className="truncate text-control text-foreground">{artifact.name}</span>
					<span className="truncate text-label text-muted-foreground">{label}</span>
				</span>
			</Pressable>
			<Button
				aria-label={t("artifactComments.local.discardAll")}
				className="absolute top-1/2 right-1 -translate-y-1/2 before:hidden transition-none focus-visible:ring-1 focus-visible:ring-ring"
				onClick={() => clear(artifact.key)}
				size="icon-xs"
				title={t("artifactComments.local.discardAll")}
				type="button"
				variant="quiet"
			>
				<X aria-hidden="true" className="size-icon-xs" />
			</Button>
		</div>
	);
}
