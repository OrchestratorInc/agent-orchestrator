import type { ReviewComment } from "./reviewStore";

/** What the list shows of a comment: Files' review and the preview's both fit. */
export type QueuedComment = Pick<ReviewComment, "id" | "label" | "feedback">;

export type QueuedCommentsProps = {
	comments: readonly QueuedComment[];
	onRemove: (id: string) => void;
	/** Holds the list still while the review is going out. */
	disabled?: boolean;
};

/** What a screen reader hears for one queued comment. */
export function queuedCommentLabel(comment: Pick<ReviewComment, "label" | "feedback">): string {
	return `Comment on ${comment.label}: ${comment.feedback}`;
}
