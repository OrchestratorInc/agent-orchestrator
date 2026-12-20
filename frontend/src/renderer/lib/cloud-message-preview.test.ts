// @vitest-environment node
import { describe, expect, it } from "vitest";
import { assistantMessageTimes, latestBotMessagePreview } from "./bot-message-preview";
import type { CloudCpClientEvent } from "./cloud-cp";
import { cloudPreviewMessages } from "./cloud-message-preview";

const event = (sequence: number, type: string, payload: Record<string, unknown>): CloudCpClientEvent =>
	({ sessionId: "s", sequence, type, payload, createdAt: `2026-12-20T10:00:0${sequence}Z` });
const prompt = (sequence: number, turnId: string, extra: Record<string, unknown> = {}) => event(sequence, "chat.user_message", { turnId, text: "prompt", ...extra });
const reply = (sequence: number, turnId: string, text: string) => event(sequence, "chat.assistant_delta", { turnId, text, itemId: "i" });

describe("cloudPreviewMessages", () => {
	it("joins a reply's parts and keeps the time it started", () => {
		const messages = cloudPreviewMessages([prompt(1, "a"), reply(2, "a", "Fixed "), reply(3, "a", "it.")], true);
		expect(latestBotMessagePreview(messages)).toEqual({ text: "Fixed it.", at: "2026-12-20T10:00:02Z", fromUser: false });
		expect(assistantMessageTimes(messages)).toHaveLength(1);
	});

	it("in V2 shows what a wake told the user, never its other replies", () => {
		const wake = [
			prompt(1, "a"), reply(2, "a", "Started a worker."),
			prompt(3, "w", { origin: "automation" }), reply(4, "w", "internal notes"),
		];
		const told = event(5, "chat.activity", { turnId: "w", activity: { detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "Preview is ready." } } } });
		expect(latestBotMessagePreview(cloudPreviewMessages(wake, true))?.text).toBe("Started a worker.");
		expect(latestBotMessagePreview(cloudPreviewMessages([...wake, told], true))?.text).toBe("Preview is ready.");
		expect(latestBotMessagePreview(cloudPreviewMessages(wake, false))?.text).toBe("internal notes");
	});

	it("shows a new orchestrator's hello, not the note that asked for it", () => {
		const note = prompt(1, "g", { origin: "automation", clientMessageId: "orchestrator-greeting:1" });
		expect(latestBotMessagePreview(cloudPreviewMessages([note], true))).toBeUndefined();
		expect(latestBotMessagePreview(cloudPreviewMessages([note, reply(2, "g", "Hi, I'm Nova.")], true))?.text).toBe("Hi, I'm Nova.");
	});
});
