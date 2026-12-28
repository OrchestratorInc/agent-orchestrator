import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { ConversationItem } from "../../types/conversation";
import { useFirstNewMessageId } from "./chatReadThrough";

const EARLIER = new Date(Date.now() - 60_000).toISOString();
const message = (id: string, sequence: number, role: "user" | "assistant" = "assistant", createdAt = EARLIER) =>
	({ kind: "message", id, sequence, role, text: id, createdAt }) as unknown as ConversationItem;

describe("useFirstNewMessageId", () => {
	beforeEach(() => window.localStorage.clear());

	it("marks nothing on a first visit, and remembers how far the reader read", () => {
		const { result } = renderHook(() => useFirstNewMessageId(true, "s1", 2, [message("a", 1), message("b", 2)]));
		expect(result.current).toBeUndefined();
		expect(window.localStorage.getItem("ao.chat.readThrough.s1")).toBe("2");
	});

	it("marks the first reply that arrived while the reader was away, not their own message", () => {
		window.localStorage.setItem("ao.chat.readThrough.s1", "2");
		const items = [message("a", 1), message("b", 2), message("mine", 3, "user"), message("c", 4), message("d", 5)];
		const { result } = renderHook(() => useFirstNewMessageId(true, "s1", 5, items));
		expect(result.current).toBe("c");
	});

	it("does not mark a reply that lands while the reader watches", () => {
		window.localStorage.setItem("ao.chat.readThrough.s1", "2");
		const { result, rerender } = renderHook(({ latest, items }) => useFirstNewMessageId(true, "s1", latest, items), {
			initialProps: { latest: 2, items: [message("a", 1), message("b", 2)] },
		});
		rerender({ latest: 3, items: [message("a", 1), message("b", 2), message("c", 3, "assistant", new Date(Date.now() + 5_000).toISOString())] });
		expect(result.current).toBeUndefined();
	});

	it("marks a reply written while away even when the chat opens on an older copy", () => {
		window.localStorage.setItem("ao.chat.readThrough.s1", "2");
		const { result, rerender } = renderHook(({ latest, items }) => useFirstNewMessageId(true, "s1", latest, items), {
			initialProps: { latest: 2, items: [message("a", 1), message("b", 2)] },
		});
		rerender({ latest: 3, items: [message("a", 1), message("b", 2), message("c", 3)] });
		expect(result.current).toBe("c");
	});

	it("stays off outside a bubbles chat", () => {
		window.localStorage.setItem("ao.chat.readThrough.s1", "1");
		const { result } = renderHook(() => useFirstNewMessageId(false, "s1", 2, [message("a", 1), message("b", 2)]));
		expect(result.current).toBeUndefined();
		expect(window.localStorage.getItem("ao.chat.readThrough.s1")).toBe("1");
	});
});
