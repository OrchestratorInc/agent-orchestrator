import { describe, expect, it } from "vitest";
import { withoutRemoteControlNotices } from "./remote-control-notice";

const notice =
	"> **Remote Control connected:** Continue this session from claude.ai/code or the Claude mobile app: https://claude.ai/code/session_01\n> Run /remote-control off to disconnect.";

describe("withoutRemoteControlNotices", () => {
	it("empties a message that is only notices", () => {
		expect(withoutRemoteControlNotices(`\n\n${notice}\n\n`)).toBe("");
		expect(withoutRemoteControlNotices(`${notice}\n\n${notice}\n\n${notice}`)).toBe("");
		expect(withoutRemoteControlNotices("> **Could not start Remote Control:** disabled by policy")).toBe("");
	});

	it("keeps the reply around a notice", () => {
		expect(withoutRemoteControlNotices(`All done.\n\n${notice}\n\nNext I'll push.`)).toBe("All done.\n\nNext I'll push.");
	});

	it("leaves other text alone", () => {
		for (const text of [
			"Remote Control connected: is that on?",
			"> **Note:** Remote Control connected",
			"Run `/remote-control off` to disconnect it.",
			"  indented code\n",
		]) {
			expect(withoutRemoteControlNotices(text)).toBe(text);
		}
	});
});
