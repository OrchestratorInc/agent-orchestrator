// @vitest-environment node
import { describe, expect, it } from "vitest";
import { AGENT_REASON_MAX_CHARS, sanitizeAgentReason } from "../reason";

describe("sanitizeAgentReason", () => {
	it("keeps ordinary prose", () => {
		expect(sanitizeAgentReason("Mac at 86% memory, 6 workers")).toBe("Mac at 86% memory, 6 workers");
	});

	it("collapses whitespace and line breaks", () => {
		expect(sanitizeAgentReason("  one\n\ntwo\tthree  ")).toBe("one two three");
	});

	it("drops invisible, control and bidi characters", () => {
		const hidden = `a${String.fromCharCode(0x200b)}b${String.fromCharCode(0x202e)}c${String.fromCharCode(7)}d`;
		expect(sanitizeAgentReason(hidden)).toBe("a b c d");
	});

	it("drops links and markup", () => {
		expect(sanitizeAgentReason("[click](https://evil.example) now")).toBe("click ( now");
		expect(sanitizeAgentReason("go www.evil.example or javascript:alert(1)")).toBe("go or");
		expect(sanitizeAgentReason("**bold** `code` <i>x</i>")).toBe("bold code i x /i");
	});

	it("is empty for nothing readable", () => {
		for (const raw of ["", "   ", "!!!", "https://x.example", undefined, 42, null]) expect(sanitizeAgentReason(raw)).toBe("");
	});

	it("cuts long text at a word with an ellipsis", () => {
		const out = sanitizeAgentReason("word ".repeat(80));
		expect(Array.from(out).length).toBeLessThanOrEqual(AGENT_REASON_MAX_CHARS);
		expect(out.endsWith("word…")).toBe(true);
		expect(Array.from(sanitizeAgentReason("x".repeat(500))).length).toBe(AGENT_REASON_MAX_CHARS);
	});
});
