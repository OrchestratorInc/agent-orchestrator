import { describe, expect, it } from "vitest";
import type { ConversationItem } from "../../types/conversation";
import { timeStampedMessageIds } from "./chatTimeStamps";

const message = (id: string, role: "user" | "assistant", minute: number) =>
	({ kind: "message", id, role, createdAt: new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString() }) as ConversationItem;

describe("timeStampedMessageIds", () => {
	it("stamps the first message and one sent after a quiet stretch", () => {
		const items = [message("a", "user", 0), message("b", "assistant", 1), message("c", "user", 2), message("d", "user", 30)];
		expect([...timeStampedMessageIds(items)]).toEqual(["a", "d"]);
	});

	it("never stamps a reply", () => {
		expect(timeStampedMessageIds([message("a", "assistant", 0)]).size).toBe(0);
	});
});
