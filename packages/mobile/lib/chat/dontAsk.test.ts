import { describe, expect, it } from "vitest";
import { isDontAskChoice } from "../../../shared/chat/config-options";

describe("Don't Ask", () => {
	it("is recognised by Claude's value or name, and nothing else", () => {
		expect(isDontAskChoice({ value: "dontAsk", name: "Don't Ask" })).toBe(true);
		expect(isDontAskChoice({ value: "x", name: "Don’t ask" })).toBe(true);
		expect(isDontAskChoice({ value: "dont_ask", name: "" })).toBe(true);
		expect(isDontAskChoice({ value: "default", name: "Manual" })).toBe(false);
		expect(isDontAskChoice({ value: "ask", name: "Ask" })).toBe(false);
		expect(isDontAskChoice({ value: "yolo", name: "YOLO" })).toBe(false);
	});
});
