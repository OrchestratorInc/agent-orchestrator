// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ConversationItem } from "../types/conversation";
import { isRemoteControlNoticeOnly, withoutRemoteControlNotices } from "./remote-control-notice";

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

describe("withoutRemoteControlNotices", () => {
	const message = (id: string, role: "user" | "assistant", text: string) =>
		({ kind: "message", id, sequence: Number(id), revision: 1, role, origin: "provider", text, streaming: false, createdAt: "2026-12-17T00:00:00Z" }) as ConversationItem;

	it("drops notice-only replies and keeps everything else", () => {
		const items = [message("1", "user", notice), message("2", "assistant", "done"), message("3", "assistant", notice)];
		expect(withoutRemoteControlNotices(items).map((item) => item.id)).toEqual(["1", "2"]);
	});

	it("returns the same array when nothing is hidden", () => {
		const items = [message("1", "assistant", "done")];
		expect(withoutRemoteControlNotices(items)).toBe(items);
	});
});
