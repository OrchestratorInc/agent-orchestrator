import { describe, expect, it } from "vitest";
import { assistantMessageTimes, latestBotMessagePreview } from "./bot-message-preview";
import type { CloudCpClientEvent } from "./cloud-cp";
import { cloudPreviewMessages, missesPrompts } from "./cloud-message-preview";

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
		const told = event(5, "chat.activity", { turnId: "w", activity: { id: "t", kind: "system", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "Preview is ready." } } } });
		expect(latestBotMessagePreview(cloudPreviewMessages(wake, true))?.text).toBe("Started a worker.");
		expect(latestBotMessagePreview(cloudPreviewMessages([...wake, told], true))?.text).toBe("Preview is ready.");
		expect(latestBotMessagePreview(cloudPreviewMessages(wake, false))?.text).toBe("internal notes");
	});

	it("shows a new orchestrator's hello, not the note that asked for it", () => {
		const note = prompt(1, "g", { origin: "automation", clientMessageId: "orchestrator-greeting:1" });
		expect(latestBotMessagePreview(cloudPreviewMessages([note], true))).toBeUndefined();
		expect(latestBotMessagePreview(cloudPreviewMessages([note, reply(2, "g", "Hi, I'm Nova.")], true))?.text).toBe("Hi, I'm Nova.");
	});

	it("shows the reply to a pull request event, as the chat does", () => {
		const conflict = prompt(1, "p", { origin: "automation", automation: { kind: "merge_conflict", pullRequest: { number: 7, url: "https://github.com/o/r/pull/7" } } });
		expect(latestBotMessagePreview(cloudPreviewMessages([conflict, reply(2, "p", "Resolved the conflict.")], true))?.text).toBe("Resolved the conflict.");
	});

	it("in V2 leaves out a reply whose prompt it has not seen", () => {
		const tail = [reply(3, "w", "internal notes")];
		expect(missesPrompts(tail)).toBe(true);
		expect(cloudPreviewMessages(tail, true)).toEqual([]);
		expect(missesPrompts([prompt(1, "w"), ...tail])).toBe(false);
		expect(latestBotMessagePreview(cloudPreviewMessages([prompt(1, "w"), ...tail], true))?.text).toBe("internal notes");
	});

	it("drops a queued message its sender deleted, and keeps one steered into the running turn", () => {
		const ended = (reason: string) => [prompt(1, "a"), reply(2, "a", "On it."), prompt(3, "q", { text: "also this" }), event(4, "chat.turn_interrupted", { turnId: "q", reason })];
		const steered = event(5, "chat.turn_steered", { turnId: "a", queuedTurnId: "q", text: "also this" });
		expect(latestBotMessagePreview(cloudPreviewMessages(ended("deleted"), true))?.text).toBe("On it.");
		expect(latestBotMessagePreview(cloudPreviewMessages([...ended("steered"), steered], true))?.text).toBe("also this");
	});

	it("shows the reply to pull request feedback AO Cloud sends without its event", () => {
		const passed = prompt(1, "p", { origin: "automation", senderLabel: "GitHub", displayText: "CI passed on o/r#7" });
		expect(latestBotMessagePreview(cloudPreviewMessages([passed, reply(2, "p", "Merging it.")], true))?.text).toBe("Merging it.");
	});

	it("in V2 leaves out a reply or tell of only an ellipsis, except where the user wrote the turn", () => {
		const said = (events: CloudCpClientEvent[]) => cloudPreviewMessages(events, true).filter((message) => message.role === "assistant").map((message) => message.text);
		const tell = (text: string, detail?: string) => event(4, "chat.activity", { turnId: "w", activity: { id: "t", kind: "system", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text, detail } } } });
		const told = tell("…");
		expect(said([prompt(1, "p", { origin: "automation", senderLabel: "GitHub" }), reply(2, "p", ".."), reply(3, "p", "."), told])).toEqual([]);
		expect(said([prompt(1, "a"), reply(2, "a", "…"), event(3, "chat.turn_completed", { turnId: "a" })])).toEqual(["…"]);
		expect(said([prompt(1, "a"), event(2, "chat.assistant_delta", { turnId: "a", itemId: "1", text: "…" }), event(3, "chat.assistant_delta", { turnId: "a", itemId: "2", text: "Use Postgres." })])).toEqual(["Use Postgres."]);
		expect(said([tell("…", "Nightly is green.")])).toEqual(["Nightly is green."]);
		expect(said([tell("…", "[silent] Nothing new.")])).toEqual([]);
	});
});
