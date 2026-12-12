// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ConversationActivity, ConversationMessage } from "../types/conversation";
import { botChatItems, isBotChatItemVisible } from "./bot-chat";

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
});
