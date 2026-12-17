import { describe, expect, it } from "vitest";
import { isRemoteControlNoticeOnly } from "./remote-control-notice";

const notice =
	"> **Remote Control connected:** Continue this session from claude.ai/code or the Claude mobile app: https://claude.ai/code/session_01\n> Run /remote-control off to disconnect.";

describe("isRemoteControlNoticeOnly", () => {
	it("recognizes a reply that is only adapter notices", () => {
		expect(isRemoteControlNoticeOnly(`\n\n${notice}\n\n`)).toBe(true);
		expect(isRemoteControlNoticeOnly(`${notice}\n\n${notice}\n\n${notice}`)).toBe(true);
		expect(isRemoteControlNoticeOnly("> **Could not start Remote Control:** disabled by policy")).toBe(true);
	});

	it("keeps any reply with other content", () => {
		for (const text of [
			`All done.\n\n${notice}`,
			`${notice}\n\n    const x = 1;`,
			"Example:\n\n```text\n> **Remote Control connected:** sample\n```",
			"Remote Control connected: is that on?",
			"> **Note:** Remote Control connected",
			"",
		]) {
			expect(isRemoteControlNoticeOnly(text)).toBe(false);
		}
	});
});
