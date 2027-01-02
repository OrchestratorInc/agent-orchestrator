import { afterEach, describe, expect, it, vi } from "vitest";
import { MOBILE_EVENTS } from "./events";
import { messageSent, setMessageSentSink, trackMessageSent } from "./messagesSent";
import { sanitizeMobileProperties } from "./sanitize";

afterEach(() => setMessageSentSink(null));

describe("messages sent telemetry", () => {
	it("reports which composer and whether it went through, all of it allowlisted", () => {
		const sink = vi.fn();
		setMessageSentSink(sink);
		messageSent("tui", "failed");
		expect(sink).toHaveBeenCalledWith(MOBILE_EVENTS.messageSent, { mode: "tui", outcome: "failed" });
		expect(sanitizeMobileProperties(MOBILE_EVENTS.messageSent, sink.mock.calls[0][1])).toEqual(sink.mock.calls[0][1]);
	});

	it("keeps a send's result and its error, and counts each once", async () => {
		const sink = vi.fn();
		setMessageSentSink(sink);
		await expect(trackMessageSent("chat", async () => "turn-1")).resolves.toBe("turn-1");
		const refused = new Error("refused");
		await expect(trackMessageSent("chat", async () => { throw refused; })).rejects.toBe(refused);
		expect(sink.mock.calls).toEqual([
			[MOBILE_EVENTS.messageSent, { mode: "chat", outcome: "succeeded" }],
			[MOBILE_EVENTS.messageSent, { mode: "chat", outcome: "failed" }],
		]);
	});

	it("sends nothing before the runtime registers its sink", async () => {
		await expect(trackMessageSent("chat", async () => 1)).resolves.toBe(1);
		expect(() => messageSent("chat", "succeeded")).not.toThrow();
	});

	it("drops anything outside the allowlist, such as the message text", () => {
		expect(sanitizeMobileProperties(MOBILE_EVENTS.messageSent, { mode: "chat", outcome: "succeeded", text: "secret plan" }))
			.toEqual({ mode: "chat", outcome: "succeeded" });
	});
});
