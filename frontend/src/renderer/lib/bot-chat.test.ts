// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ConversationActivity, ConversationMessage } from "../types/conversation";
import { botChatItems, botEras, chatSinceMove, itemsBeforeMove, isBotChatItemVisible, orchestratorChatItems } from "./bot-chat";

const message = (over: Partial<ConversationMessage>): ConversationMessage => ({
	kind: "message",
	id: "m",
	sequence: 1,
	revision: 1,
	role: "user",
	origin: "human",
	text: "",
	streaming: false,
	...over,
}) as ConversationMessage;

describe("bot chat filter", () => {
	it("shows the user's messages and the bot's replies", () => {
		expect(isBotChatItemVisible(message({ text: "plan the release" }))).toBe(true);
		expect(isBotChatItemVisible(message({ role: "assistant", origin: "provider", text: "On it." }))).toBe(true);
		// The user's own words AO relayed, such as a Browser-panel annotation.
		expect(isBotChatItemVisible(message({ origin: "automation", authoredByUser: true }))).toBe(true);
	});

	it("hides reports and other messages the user did not write, by origin rather than text", () => {
		// A worker report looks like any text: only its origin marks it.
		expect(isBotChatItemVisible(message({ origin: "automation", text: "Reports since your previous turn (from your workers, not the user):" }))).toBe(false);
		expect(isBotChatItemVisible(message({ origin: "automation", text: "plan the release" }))).toBe(false);
		expect(isBotChatItemVisible(message({ origin: "automation", senderSessionId: "w-1" }))).toBe(false);
		expect(isBotChatItemVisible(message({ origin: "daemon" }))).toBe(false);
	});

	it("keeps the bot's activity, such as an approval it waits on", () => {
		const activity = { kind: "activity", id: "a" } as unknown as ConversationActivity;
		expect(isBotChatItemVisible(activity)).toBe(true);
	});

	it("shows the chat above the line where the orchestrator became a bot as V1 showed it", () => {
		const system = (id: string, sequence: number, event: string) =>
			({ kind: "activity", id, sequence, activityKind: "system", detail: { event } }) as unknown as ConversationActivity;
		const v1Report = message({ id: "v1-report", sequence: 1, origin: "automation", text: "Reports since your previous turn:" });
		expect(botChatItems([v1Report])).toEqual([]);
		const chat = [
			v1Report,
			system("reset", 2, "context.reset"),
			system("line", 3, "orchestrator.v2"),
			message({ id: "v2-report", sequence: 4, origin: "automation", text: "Reports since your previous turn:" }),
			message({ id: "v2-ask", sequence: 5, text: "plan the release" }),
		];
		expect(botChatItems(chat).map((item) => item.id)).toEqual(["v1-report", "line", "v2-ask"]);
	});

	it("tells the bot's stretches of a chat apart from the orchestrator's by its switch lines", () => {
		const eras = (marks: ("v1" | "v2" | undefined)[], tailBot: boolean) => botEras(marks, (mark) => mark, tailBot);
		// No line: the bot's on a bot's page, the orchestrator's elsewhere.
		expect(eras([undefined, undefined], true)).toEqual([true, true]);
		expect(eras([undefined, undefined], false)).toEqual([false, false]);
		// Before the first line the chat was the other side's; each line starts its own side.
		expect(eras([undefined, "v2", undefined, "v1", undefined, "v2", undefined], false)).toEqual([false, true, true, false, false, true, true]);
		// A bot born in Orchestrator V2 has no "moved to Orchestrator V2" line: all before its first "Switched back" is the bot's.
		expect(eras([undefined, undefined, "v1", undefined], true)).toEqual([true, true, false, false]);
	});

	it("keeps the bot's stretch filtered after Orchestrator V2 is turned off, and shows what follows in full", () => {
		const system = (id: string, sequence: number, event: string) =>
			({ kind: "activity", id, sequence, activityKind: "system", detail: { event } }) as unknown as ConversationActivity;
		const report = (id: string, sequence: number) => message({ id, sequence, origin: "automation", text: "Reports since your previous turn:" });
		const chat = [report("v1-report", 1), system("to-bot", 2, "orchestrator.v2"), report("bot-report", 3), message({ id: "bot-ask", sequence: 4 }), system("back", 5, "orchestrator.v1"), report("after-report", 6)];
		expect(orchestratorChatItems(chat).map((item) => item.id)).toEqual(["v1-report", "to-bot", "bot-ask", "back", "after-report"]);
		// One still on the V2 prompt after the switch keeps tagging: only the tag goes, and a bare one leaves nothing.
		const reply = (id: string, sequence: number, text: string) => message({ id, sequence, role: "assistant", origin: "provider", text });
		const tagged = orchestratorChatItems([...chat, reply("late", 7, "[digest] Two merged."), reply("bare", 8, "[silent]")]);
		expect(tagged.at(-1)).toMatchObject({ id: "late", text: "Two merged." });
		// A plain orchestrator chat, never a bot, is untouched.
		expect(orchestratorChatItems([report("r", 1)]).map((item) => item.id)).toEqual(["r"]);
	});
});

describe("a chat moved out of its terminal", () => {
	const system = (id: string, sequence: number, event: string, createdAt: string) =>
		({ kind: "activity", id, sequence, revision: 1, activityKind: "system", status: "completed", summary: event, detail: { event }, createdAt }) as unknown as ConversationActivity;
	const items = [
		message({ id: "v1", sequence: 1, text: "in the terminal", createdAt: "2026-12-29T10:00:00Z" }),
		system("switch", 2, "orchestrator.v2", "2026-12-29T10:00:05Z"),
		message({ id: "note", sequence: 3, origin: "automation", clientMessageId: "orchestrator-greeting:continue:move-1", createdAt: "2026-12-29T10:00:06Z" }),
		message({ id: "v2", sequence: 4, role: "assistant", origin: "provider", text: "Picking it up.", createdAt: "2026-12-29T10:00:07Z" }),
	];

	it("starts at the switch, whose line stays only where a task goes on", () => {
		const moved = "2026-12-29T10:00:03Z";
		expect(chatSinceMove(items, moved)?.map((item) => item.id)).toEqual(["switch", "note", "v2"]);
		expect(chatSinceMove(items.filter((item) => item.id !== "note"), moved)?.map((item) => item.id)).toEqual(["v2"]);
		expect(itemsBeforeMove(items, moved).map((item) => item.id)).toEqual(["v1"]);
	});

	it("hides nothing until the switch is loaded", () => {
		expect(chatSinceMove(items, "2026-12-29T11:00:00Z")).toBeUndefined();
	});
});
