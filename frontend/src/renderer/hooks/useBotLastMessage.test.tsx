import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { countUnreadAssistantMessages } from "../lib/bot-message-preview";
import { useBotLastMessage } from "./useBotLastMessage";

const { list } = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: { listChatEvents: list } }) }));

const event = (sequence: number, type: string, payload: Record<string, unknown>) => ({ sessionId: "s", sequence, type, payload, createdAt: `2026-12-20T10:00:0${sequence}Z` });

async function read() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = renderHook(() => useBotLastMessage("s", undefined, "org", true), {
		wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(result.current.isSuccess).toBe(true));
	return result.current.data;
}

describe("a Cloud V2 orchestrator's last message", () => {
	beforeEach(() => list.mockReset());

	const wake = [event(1, "chat.user_message", { turnId: "w", origin: "automation", text: "wake" }), event(2, "chat.assistant_delta", { turnId: "w", itemId: "i", text: "internal notes" })];

	it("counts nothing unread when the tail holds only hidden wakes", async () => {
		list.mockResolvedValueOnce({ events: wake, hasOlder: false }).mockResolvedValueOnce({ events: wake });
		const preview = await read();
		expect(preview?.text).toBe("");
		expect(countUnreadAssistantMessages(preview, 0, true).count).toBe(0);
	});

	it("keeps the session's own unread mark on a control plane that cannot read back", async () => {
		list.mockResolvedValue({ events: wake });
		expect(countUnreadAssistantMessages(await read(), 0, true).count).toBe(1);
	});

	it("looks further back for the prompt a long reply pushed out of the tail", async () => {
		list.mockResolvedValueOnce({ events: [event(5, "chat.assistant_delta", { turnId: "a", itemId: "i", text: "A long answer." })], hasOlder: true })
			.mockResolvedValueOnce({ events: [event(1, "chat.user_message", { turnId: "a", text: "Explain" })], hasOlder: false });
		expect((await read())?.text).toBe("A long answer.");
		expect(list.mock.calls[1]![2]).toMatchObject({ before: 5, types: ["chat.user_message", "chat.turn_interrupted"] });
	});
});
