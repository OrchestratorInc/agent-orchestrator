import { describe, expect, it } from "vitest";
import { cloudConversationSnapshot } from "../cloud/conversation";
import type { CloudClientEvent, CloudSession } from "../cloud/types";
import { orchestratorV2Items } from "./orchestratorChat";
import { offeredReplies, sentSince } from "./quickReplies";
import { readableConversationItems } from "./timelineModel";
import type { ConversationActivity, ConversationItem, ConversationMessage, ConversationSnapshot, ConversationTurn } from "./types";

const replies = [{ label: "Merge it", text: "Yes, merge the links fix.", recommended: true }, { label: "Not yet", text: "Not yet" }];
const asked = "The links fix is ready. Merge it?";

function message(id: string, sequence: number, role: "user" | "assistant", text: string, turnId: string, extra: Partial<ConversationMessage> = {}): ConversationMessage {
	return { kind: "message", id, turnId, sequence, revision: 0, role, origin: role === "user" ? "human" : "provider", text, streaming: false, createdAt: "", ...extra };
}
function activity(sequence: number, turnId: string, activityKind: ConversationActivity["activityKind"], summary: string, extra: Partial<ConversationActivity> = {}): ConversationActivity {
	return { kind: "activity", id: `a${sequence}`, turnId, sequence, revision: 0, activityKind, status: "completed", summary, createdAt: "", ...extra };
}
const tell = (sequence: number, turnId: string, text: string) =>
	activity(sequence, turnId, "system", text, { detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text } } });
const turn = (id: string, extra: Partial<ConversationTurn> = {}): ConversationTurn => ({ id, state: "completed", requestedAt: "", ...extra });
const wakePrompt = (sequence: number, turnId: string) => message(`w${sequence}`, sequence, "user", "Why you woke: the audit finished.", turnId, { origin: "automation" });

/** The user's turn, the offer at sequence 11, and the question at 12. */
const base: ConversationItem[] = [message("ask", 10, "user", "How is it going?", "you"), message("reply", 12, "assistant", asked, "you")];
const chat = (more: ConversationItem[] = [], turns: ConversationTurn[] = [], first: Partial<ConversationTurn> = {}) => ({
	items: [...base, ...more], turns: [turn("you", { quickReplies: { replies, sequence: 11 }, ...first }), ...turns],
}) as ConversationSnapshot;
/** As the timeline reads it: the rules see what the chat shows. */
const offered = (snapshot: ConversationSnapshot) => offeredReplies(snapshot, orchestratorV2Items(readableConversationItems(snapshot, undefined, true), snapshot.turns, true, snapshot.items));

describe("offeredReplies", () => {
	it("offers them under the message that asks, in the order sent", () => {
		expect(offered(chat())).toEqual({ turnId: "you", messageId: "reply", sequence: 12, replies });
	});

	it("offers nothing from an older machine, or while the turn still runs or is only saved", () => {
		expect(offered(chat([], [], { quickReplies: undefined }))).toBeUndefined();
		for (const first of [{ state: "running" as const }, { state: "failed" as const }, { rolledBack: true }, { state: "recovered" as const, savedOpen: true }]) expect(offered(chat([], [], first))).toBeUndefined();
	});

	it("goes with anything the user writes, queued or steered in", () => {
		expect(offered(chat([message("next", 20, "user", "Hold on", "next")], [turn("next", { state: "queued" })]))).toBeUndefined();
		const wake = [wakePrompt(20, "wake"), activity(21, "wake", "system", "Hold on", { detail: { event: "steer", text: "Hold on", origin: "human" } })];
		expect(offered(chat(wake, [turn("wake", { state: "running" })]))).toBeUndefined();
	});

	it("goes with a newer message, and stays through a wake that says nothing", () => {
		const wake = wakePrompt(20, "wake");
		expect(offered(chat([wake], [turn("wake")]))?.messageId).toBe("reply");
		expect(offered(chat([wake, message("quiet", 21, "assistant", "[silent] Nothing new.", "wake")], [turn("wake", { quickReplies: { replies, sequence: 20 } })]))?.messageId).toBe("reply");
		expect(offered(chat([wake, tell(22, "wake", "Audit is clean.")], [turn("wake")]))).toBeUndefined();
	});

	it("sits under a wake's message once it is told, never under one the user cannot see", () => {
		const wake = [wakePrompt(20, "wake"), message("hidden", 22, "assistant", "[ask] Audit is clean. Merge it?", "wake")];
		const turns = [turn("wake", { quickReplies: { replies, sequence: 21 } })];
		expect(offered(chat(wake, turns, { quickReplies: undefined }))).toBeUndefined();
		expect(offered(chat([...wake, tell(23, "wake", "Audit is clean. Merge it?")], turns))?.messageId).toBe("a23");
	});

	it("goes once its turn works on, takes a message in, or asks something else", () => {
		const last = message("last", 14, "assistant", "The audit failed. Delete the old branch?", "you");
		expect(offered(chat([activity(13, "you", "command", "git branch"), last]))).toBeUndefined();
		expect(offered(chat([activity(13, "you", "system", "Audit failed", { detail: { event: "steer", senderSessionId: "w1", text: "Audit failed" } }), last]))).toBeUndefined();
		expect(offered(chat([last]))).toBeUndefined();
		for (const summary of ["mcp__ao__suggest_replies", "ao: suggest_replies"]) expect(offered(chat([activity(13, "you", "mcp_tool", summary)]))).toBeDefined();
		expect(offered(chat([activity(13, "you", "mcp_tool", "Inspect suggest_replies validation")]))).toBeUndefined();
		expect(offered(chat([activity(13, "you", "reasoning", "Thinking")]))).toBeDefined();
	});

	it("waits behind a question that is open", () => {
		expect(offered(chat([wakePrompt(20, "wake"), activity(21, "wake", "user_input", "Which one?", { status: "pending" })], [turn("wake", { state: "running" })]))).toBeUndefined();
	});

	it("reads the same offer from Orchestrator Cloud", () => {
		const session = { id: "s1", orgId: "o1", harness: "claude-code", kind: "orchestrator" } as unknown as CloudSession;
		const event = (sequence: number, type: string, payload: Record<string, unknown>) => ({ sessionId: "s1", sequence, type, payload, createdAt: "2027-01-01T00:00:00Z" }) as unknown as CloudClientEvent;
		const events = (detail: unknown) => [
			event(1, "chat.user_message", { turnId: "you", text: "How is it going?" }),
			event(2, "chat.turn_started", { turnId: "you" }),
			event(3, "chat.activity", { turnId: "you", activity: { id: "quick-replies", kind: "quick_replies", status: "completed", summary: "", detail } }),
			event(4, "chat.assistant_delta", { turnId: "you", itemId: "a", text: asked, attempt: 1 }),
			event(5, "chat.turn_completed", { turnId: "you" }),
		];
		const snapshot = cloudConversationSnapshot(session, events({ replies }));
		expect(snapshot.items.every((item) => item.kind === "message")).toBe(true);
		expect(offered(snapshot)?.replies).toEqual(replies);
		expect(offered(cloudConversationSnapshot(session, events("later format")))).toBeUndefined();
	});
});

describe("sentSince", () => {
	const anchor = { conversationId: "c", at: 1 };
	it("is a send made after the message, and not one from before it", () => {
		expect(sentSince({ ...anchor, after: 12 }, 12)).toBe(true);
		expect(sentSince({ ...anchor, after: 10 }, 12)).toBe(false);
		expect(sentSince(undefined, 12)).toBe(false);
	});
});
