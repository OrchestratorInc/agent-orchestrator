import { expect, it, vi } from "vitest";
import type { CloudCpClientEvent, CloudCpSession } from "./cloud-cp";
import { cloudConversationSnapshot } from "../../../../packages/shared/cloud/conversation";
import { cloudMentionOutcome, cloudMentionText } from "./cloud-bot-mentions";

const mention = { sessionId: "local", clientMessageId: "m1", projectId: "p", cloudOrgId: "org", cloudSessionId: "s", sequence: 10, createdAt: "2026-12-30T00:00:00Z" };

type Entry = [sequence: number, type: string, payload: Record<string, unknown>];

function outcome(entries: Entry[], pageSize = 500) {
	const events = entries.map(([sequence, type, payload]) => ({ sequence, type, payload, createdAt: mention.createdAt }) as unknown as CloudCpClientEvent);
	const listChatEvents = vi.fn(async (_org: string, _session: string, query: { after?: number; before?: number; types?: readonly string[] }) => {
		const inRange = events.filter((event) => event.sequence > (query.after ?? 0) && event.sequence < (query.before ?? Infinity) && query.types!.includes(event.type));
		if (query.before !== undefined) {
			const page = inRange.slice(-pageSize);
			return { events: page, hasMore: false, nextAfter: 0, hasOlder: page.length < inRange.length, nextBefore: page[0]?.sequence ?? query.before };
		}
		const page = inRange.slice(0, pageSize);
		return { events: page, hasMore: page.length < inRange.length, nextAfter: page.at(-1)?.sequence ?? query.after ?? 0 };
	});
	return cloudMentionOutcome({ listChatEvents }, mention);
}

const asked: Entry = [10, "chat.user_message", { turnId: "t1" }];
const said = (sequence: number, text: string, itemId = "i1", turnId = "t1"): Entry => [sequence, "chat.assistant_delta", { turnId, itemId, text, attempt: 1 }];
const tool = (sequence: number, turnId = "t1"): Entry => [sequence, "chat.activity", { turnId, activity: { kind: "command" } }];
const done = (sequence: number, turnId = "t1"): Entry => [sequence, "chat.turn_completed", { turnId, attempt: 1 }];

it("answers with what the turn said after its last tool", async () => {
	const turn: Entry[] = [asked, said(11, "Looking."), tool(12), said(13, "The "), said(14, "migration."), said(15, "Fixed.", "i2"), done(16), said(17, "Later", "i3", "t2")];
	await expect(outcome(turn)).resolves.toEqual({ status: "answered", text: "The migration.\n\nFixed." });
	await expect(outcome(turn, 1)).resolves.toEqual({ status: "answered", text: "The migration.\n\nFixed." });
});

it("follows a message steered into the turn already running", async () => {
	const steered: Entry[] = [
		asked, said(11, "Before it.", "i1", "busy"),
		[12, "chat.turn_steered", { turnId: "busy", queuedTurnId: "t1" }], [13, "chat.turn_interrupted", { turnId: "t1", reason: "steered" }],
	];
	await expect(outcome(steered)).resolves.toEqual({ status: "working" });
	await expect(outcome([...steered, said(14, "Answer.", "i2", "busy"), done(15, "busy")])).resolves.toEqual({ status: "answered", text: "Answer." });
});

it("reports an open question, a stopped turn, and work that goes on", async () => {
	const question: Entry = [11, "chat.input_requested", { turnId: "t1", requestId: "q" }];
	await expect(outcome([asked, question])).resolves.toEqual({ status: "needs_input" });
	await expect(outcome([asked, question, [12, "chat.input_resolved", { requestId: "q", action: "accept" }]])).resolves.toEqual({ status: "working" });
	await expect(outcome([asked, [11, "chat.turn_interrupted", { turnId: "t1" }]])).resolves.toEqual({ status: "failed" });
});

it("does not take another turn's open question for its own", async () => {
	const question: Entry = [11, "chat.input_requested", { turnId: "busy", requestId: "q" }];
	const steered: Entry = [12, "chat.turn_steered", { turnId: "busy", queuedTurnId: "t1" }];
	await expect(outcome([asked, question])).resolves.toEqual({ status: "working" });
	await expect(outcome([asked, question, said(12, "Answer."), done(13)])).resolves.toEqual({ status: "answered", text: "Answer." });
	await expect(outcome([asked, question, steered])).resolves.toEqual({ status: "working" });
	await expect(outcome([asked, question, steered, [13, "chat.input_requested", { turnId: "busy", requestId: "q2" }]])).resolves.toEqual({ status: "needs_input" });
});

it("shows the Cloud chat only the user's own words, and leaves every other message as it was", () => {
	const shown = (payload: Record<string, unknown>, steered: Record<string, unknown> = {}) => {
		const event = (sequence: number, type: string, body: Record<string, unknown>) => ({ sequence, type, payload: body, createdAt: mention.createdAt }) as unknown as CloudCpClientEvent;
		const { items } = cloudConversationSnapshot({ id: "s", projectId: "p", orgId: "org" } as unknown as CloudCpSession, [
			event(10, "chat.user_message", { turnId: "t1", ...payload }),
			event(11, "chat.turn_steered", { turnId: "busy", queuedTurnId: "t1", text: payload.text, attachments: payload.attachments, ...steered }),
		]);
		return items.map((item) => (item.kind === "message" ? item.text : item.kind === "activity" ? item.detail?.text : undefined));
	};
	const attachments = [{ id: "a", fileName: "shot.png", contentType: "image/png", size: 3 }];
	const excerpt = { type: "excerpt", text: "QUOTE" };
	expect(shown({ text: cloudMentionText("@Nova ship it"), displayText: "@Nova ship it" })).toEqual(["@Nova ship it", "@Nova ship it"]);
	expect(shown({ text: "> QUOTE\n\nwhy?", displayText: "why?", content: [excerpt] })).toEqual(["why?", "why?"]);
	expect(shown({ text: "look\n\nCAPTURE", displayText: "look", content: [{ type: "new_kind", text: "CAPTURE" }] })).toEqual(["look\n\nCAPTURE", "look\n\nCAPTURE"]);
	expect(shown({ text: "see this", attachments })).toEqual(["see this", "see this"]);
	expect(shown({ text: "", attachments }, { text: "shot.png", displayText: "" })).toEqual(["", ""]);
	expect(shown({ text: "[wake] CI failed\nDETAILS", displayText: "CI failed", origin: "automation" }, { origin: "automation" })).toEqual(["CI failed", "[wake] CI failed\nDETAILS"]);
});
