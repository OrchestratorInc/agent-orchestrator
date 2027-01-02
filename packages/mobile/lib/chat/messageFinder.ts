import type { ViewInstance } from "react-native";
import type { ChatExcerpt, ConversationContentSummary } from "./types";

/** The bubble a reply answers. */
export type MessageSource = { messageId: string; revision: number; start?: number };

type Bubble = { source: MessageSource; view(): ViewInstance | null; flash(): void };

/** The bubbles a chat has on screen, so a reply can lead back to the one it answers. */
export function createMessageFinder() {
	const bubbles = new Set<Bubble>();
	return {
		add(bubble: Bubble) {
			bubbles.add(bubble);
			return () => { bubbles.delete(bubble); };
		},
		/** The very bubble, or another of the same message when that has changed since. */
		find({ messageId, revision, start }: MessageSource): Bubble | undefined {
			const same = [...bubbles].filter(({ source }) => source.messageId === messageId);
			return same.find(({ source }) => source.revision === revision && source.start === start) ?? same[0];
		},
		/** Set by the timeline, which owns the scrolling. */
		show: undefined as ((source: MessageSource) => void) | undefined,
	};
}

export type MessageFinder = ReturnType<typeof createMessageFinder>;

export function sourceOfReply(reply: ConversationContentSummary): MessageSource | undefined {
	const { sourceMessageId: messageId, sourceRevision: revision = 0, snapshot } = reply;
	return messageId ? { messageId, revision, start: snapshot?.sourceRange?.start } : undefined;
}

export function sourceOfExcerpt(excerpt: Omit<ChatExcerpt, "text"> | undefined): MessageSource | undefined {
	return excerpt && { messageId: excerpt.messageId, revision: excerpt.revision, start: excerpt.snapshot?.sourceRange?.start };
}
