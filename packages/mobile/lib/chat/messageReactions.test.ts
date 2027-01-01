// @vitest-environment node
import { describe, expect, it } from "vitest";
import { type MessageTarget, reactionKey, reactionOf, reactionsIn, replyOf, targetExcerpt } from "./messageReactions";
import type { ChatExcerpt, ConversationActivity, ConversationContentSummary, ConversationMessage } from "./types";

const target: MessageTarget = { conversationId: "c", messageId: "m1", revision: 2, role: "assistant", turnId: "t1", text: "Second part.", start: 12 };

function recorded(excerpt: ChatExcerpt): ConversationContentSummary {
	return { type: "excerpt", text: excerpt.text, annotationId: excerpt.id, sourceMessageId: excerpt.messageId, sourceRevision: excerpt.revision, snapshot: excerpt.snapshot };
}

function sent(text: string, content: ConversationContentSummary[], id = "u1"): ConversationMessage {
	return { kind: "message", id, sequence: 3, revision: 1, role: "user", origin: "human", text, content, streaming: false, createdAt: "2026-12-25T00:00:00Z" };
}

describe("reactions and replies shared with the desktop", () => {
	it("shows a reaction on the part of the message it was sent for, the newest one winning", () => {
		const first = sent("👍", [recorded(targetExcerpt(target, "reaction", "a"))]);
		const last = sent("🔥\n\n<ao-worker-reports>\nx\n</ao-worker-reports>", [recorded(targetExcerpt(target, "reaction", "b"))], "u2");
		expect(targetExcerpt(target, "reaction", "a").snapshot?.sourceRange).toEqual({ start: 12, end: 24, offsetUnit: "utf-16" });
		expect([...reactionsIn([first, last])]).toEqual([[reactionKey(target), { id: "bot-reaction:b", emoji: "🔥" }]]);
	});

	it("reads a reaction steered into a running turn", () => {
		const excerpt = targetExcerpt(target, "reaction", "c");
		for (const block of [{ excerpt: { reference: excerpt } }, recorded(excerpt)]) {
			const activity = { kind: "activity", id: "s", sequence: 4, revision: 1, activityKind: "system", status: "completed", summary: "Steered: 🎉", detail: { event: "steer", text: "🎉", content: [block] }, createdAt: "" } as unknown as ConversationActivity;
			expect(reactionsIn([activity]).get(reactionKey(target))).toEqual({ id: "bot-reaction:c", emoji: "🎉" });
		}
	});

	it("never takes a reply or a quote for a reaction, which would hide what was typed", () => {
		const reply = sent("👍", [recorded(targetExcerpt(target, "reply", "d"))]);
		const quote = sent("Why?", [{ type: "excerpt", text: "Second", annotationId: "q1", sourceMessageId: "m1" }]);
		expect(replyOf(reply.content)?.text).toBe("Second part.");
		expect(replyOf(quote.content)).toBeUndefined();
		expect([reactionOf(reply), reactionOf(quote)]).toEqual([undefined, undefined]);
	});
});
