import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { countUnreadAssistantMessages } from "../lib/bot-message-preview";
import { useBotLastMessage } from "./useBotLastMessage";

const { list, get } = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn() }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: { listChatEvents: list } }) }));
vi.mock("./useOrchestratorMode", () => ({ useOrchestratorMode: () => "v2" }));
vi.mock("../lib/host-clients", async (importOriginal) => ({ ...(await importOriginal<object>()), clientForSessionHost: () => ({ GET: get }) }));

const event = (sequence: number, type: string, payload: Record<string, unknown>) => ({ sessionId: "s", sequence, type, payload, createdAt: `2026-12-20T10:00:0${sequence}Z` });

async function read(local = false) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = renderHook(() => useBotLastMessage("s", undefined, local ? undefined : "org", !local), {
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

	it("reads the chat again when the session list says it moved, and not otherwise", async () => {
		const reply = (text: string) => ({ events: [event(1, "chat.user_message", { turnId: "a", text: "Ship it" }), event(2, "chat.assistant_delta", { turnId: "a", itemId: "i", text }), event(3, "chat.turn_completed", { turnId: "a" })], hasOlder: false });
		list.mockResolvedValueOnce(reply("On it.")).mockResolvedValue(reply("Shipped."));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result, rerender } = renderHook(({ updatedAt }) => useBotLastMessage("s", undefined, "org", true, updatedAt), {
			initialProps: { updatedAt: "2026-12-20T10:00:03Z" },
			wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		await waitFor(() => expect(result.current.data?.text).toBe("On it."));
		rerender({ updatedAt: "2026-12-20T10:00:03Z" });
		expect(list).toHaveBeenCalledTimes(1);
		rerender({ updatedAt: "2026-12-20T10:00:09Z" });
		await waitFor(() => expect(result.current.data?.text).toBe("Shipped."));
		expect(list).toHaveBeenCalledTimes(2);
	});

	it("keeps a move heard while nobody can see the app for the return", async () => {
		const reply = (text: string) => ({ events: [event(1, "chat.user_message", { turnId: "a", text: "Ship it" }), event(2, "chat.assistant_delta", { turnId: "a", itemId: "i", text }), event(3, "chat.turn_completed", { turnId: "a" })], hasOlder: false });
		list.mockResolvedValueOnce(reply("On it.")).mockResolvedValue(reply("Shipped."));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result, rerender } = renderHook(({ updatedAt }) => useBotLastMessage("s", undefined, "org", true, updatedAt), {
			initialProps: { updatedAt: "2026-12-20T10:00:03Z" },
			wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		await waitFor(() => expect(result.current.data?.text).toBe("On it."));
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
		try {
			document.dispatchEvent(new Event("visibilitychange"));
			rerender({ updatedAt: "2026-12-20T10:00:09Z" });
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(list).toHaveBeenCalledTimes(1);
		} finally {
			Reflect.deleteProperty(document, "visibilityState");
		}
		document.dispatchEvent(new Event("visibilitychange"));
		await waitFor(() => expect(result.current.data?.text).toBe("Shipped."));
		expect(list).toHaveBeenCalledTimes(2);
	});

	it.each([
		["the first read", 0],
		["a later read", 1],
	])("reads the chat once more, for both its views, when it moves while %s runs", async (_which, settled) => {
		const reply = (text: string) => ({ events: [event(1, "chat.user_message", { turnId: "a", text: "Ship it" }), event(2, "chat.assistant_delta", { turnId: "a", itemId: "i", text }), event(3, "chat.turn_completed", { turnId: "a" })], hasOlder: false });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		for (let i = 0; i < settled; i++) list.mockResolvedValueOnce(reply("Hello."));
		let answer!: (value: unknown) => void;
		list.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; })).mockResolvedValue(reply("Shipped."));
		const { result, rerender } = renderHook(({ updatedAt }) => [useBotLastMessage("s", undefined, "org", true, updatedAt), useBotLastMessage("s", undefined, "org", true, updatedAt)] as const, {
			initialProps: { updatedAt: "2026-12-20T10:00:03Z" },
			wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		if (settled) {
			await waitFor(() => expect(result.current[0].data?.text).toBe("Hello."));
			void result.current[0].refetch();
		}
		await waitFor(() => expect(list).toHaveBeenCalledTimes(settled + 1));
		// The read under way was answered before the chat moved.
		rerender({ updatedAt: "2026-12-20T10:00:09Z" });
		answer(reply("On it."));
		await waitFor(() => expect(result.current[1].data?.text).toBe("Shipped."));
		expect(list).toHaveBeenCalledTimes(settled + 2);
	});
});

describe("a local V2 orchestrator's last message", () => {
	beforeEach(() => get.mockReset());

	const at = (sequence: number) => `2026-12-20T10:${String(sequence).padStart(2, "0")}:00Z`;
	const msg = (sequence: number, turnId: string, role: string, origin: string, text: string) => ({ id: `m${sequence}`, turnId, sequence, revision: 1, role, origin, text, streaming: false, createdAt: at(sequence) });
	const page = (messages: ReturnType<typeof msg>[], oldestSequence: number, hasMoreBefore: boolean) => ({
		data: {
			conversationId: "c", sessionId: "s", harness: "claude-code", mode: "chat", controller: "idle", latestSequence: 31, oldestSequence, hasMoreBefore, messages, activities: [],
			turns: [...new Set(messages.map((message) => message.turnId))].map((id) => ({ id, state: "completed", requestedAt: at(oldestSequence) })),
		},
	});

	it("looks past a tail of hidden wakes for the reply the chat shows, and keeps it unread", async () => {
		get.mockResolvedValueOnce(page([
			msg(30, "wake", "user", "automation", "Reports since your previous turn:\n\n[checkpoint] [site](ao://sessions/p/p-2)\nDone."),
			msg(31, "wake", "assistant", "provider", "Nothing new in these reports."),
		], 30, true)).mockResolvedValueOnce(page([
			msg(1, "you", "user", "human", "Ship it"),
			msg(2, "you", "assistant", "provider", "Shipped."),
		], 1, false));
		const preview = await read(true);
		expect(preview?.text).toBe("Shipped.");
		expect(countUnreadAssistantMessages(preview, Date.parse(at(1)), false).count).toBe(1);
		expect(get.mock.calls[1]![1].params.query).toMatchObject({ beforeSequence: 30, limit: 100 });
	});
});
