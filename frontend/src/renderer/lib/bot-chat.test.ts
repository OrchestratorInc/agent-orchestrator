// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ConversationActivity, ConversationMessage } from "../types/conversation";
import { isBotChatItemVisible } from "./bot-chat";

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
});
