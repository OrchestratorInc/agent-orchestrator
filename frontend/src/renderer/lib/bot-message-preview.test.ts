// @vitest-environment node
import { describe, expect, it } from "vitest";
import { latestBotMessagePreview, type PreviewableMessage } from "./bot-message-preview";

function message(overrides: Partial<PreviewableMessage> & Pick<PreviewableMessage, "sequence">): PreviewableMessage {
	return { role: "assistant", origin: "provider", text: "reply", createdAt: `2026-12-01T10:00:0${overrides.sequence}Z`, ...overrides };
}

describe("latestBotMessagePreview", () => {
	it("is the newest user message or bot reply", () => {
		expect(latestBotMessagePreview([
			message({ sequence: 1, role: "user", origin: "human", text: "Fix the login bug" }),
			message({ sequence: 3, text: "On it: started a worker." }),
			message({ sequence: 2, role: "user", origin: "human", text: "older" }),
		])).toEqual({ text: "On it: started a worker.", at: "2026-12-01T10:00:03Z", fromUser: false });
	});

	it("marks the user's own message", () => {
		expect(latestBotMessagePreview([message({ sequence: 1, role: "user", origin: "human", text: "hi" })])?.fromUser).toBe(true);
	});

	it("skips messages the bot chat hides", () => {
		expect(latestBotMessagePreview([
			message({ sequence: 1, text: "Shown" }),
			message({ sequence: 2, role: "user", origin: "daemon", text: "Reports since your previous turn" }),
			message({ sequence: 3, role: "user", origin: "automation", text: "automation" }),
		])?.text).toBe("Shown");
	});

	it("keeps automation the user authored, like the bot chat", () => {
		expect(latestBotMessagePreview([
			message({ sequence: 1, text: "Earlier" }),
			message({ sequence: 2, role: "user", origin: "automation", authoredByUser: true, text: "Scheduled ask" }),
		])?.text).toBe("Scheduled ask");
	});

	it("flattens the text to one line and skips blank messages", () => {
		expect(latestBotMessagePreview([
			message({ sequence: 1, text: "First line\n\n  second   line " }),
			message({ sequence: 2, text: " \n " }),
		])?.text).toBe("First line second line");
	});

	it("is undefined for an empty chat", () => {
		expect(latestBotMessagePreview([])).toBeUndefined();
	});
});
