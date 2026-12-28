import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reads, chatRead } = vi.hoisted(() => ({ reads: { chat: true, listed: true }, chatRead: vi.fn() }));

vi.mock("../hooks/useSwitchHistoryRead", () => ({
	readsChatHistory: () => reads.chat && reads.listed,
	readsSessionChatHistory: (session?: { mode?: string; cloud?: boolean; needsResume?: boolean }) => reads.chat && session?.mode === "chat" && !session.cloud && !session.needsResume,
}));
vi.mock("../hooks/useConversation", () => ({
	conversationQueryKey: (id: string) => ["conversation", id],
	conversationQueryOptions: (id: string) => ({ queryKey: ["conversation", id], queryFn: () => chatRead(id), initialPageParam: undefined }),
}));
vi.mock("./session-view-chunk", () => ({ loadSessionView: () => Promise.resolve({}) }));

import { readBotSessionAhead, withinSwitchLimit } from "./bot-navigation";

const never = () => new Promise(() => {});

describe("bot navigation reads", () => {
	let queryClient: QueryClient;
	beforeEach(() => {
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		reads.chat = true;
		reads.listed = true;
		chatRead.mockReset().mockResolvedValue({ messages: [] });
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("waits no longer than a session switch's hold, and never fails the switch", async () => {
		vi.useFakeTimers();
		let done = false;
		void withinSwitchLimit(never()).then(() => (done = true));
		await vi.advanceTimersByTimeAsync(499);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toBe(true);
		await expect(withinSwitchLimit(Promise.reject(new Error("offline")))).resolves.toBeUndefined();
	});

	it("reads a session's chat before it opens from the bot", async () => {
		await readBotSessionAhead(queryClient, "w1");
		expect(chatRead).toHaveBeenCalledWith("w1");
		expect(queryClient.getQueryData(["conversation", "w1"])).toBeDefined();
	});

	it("reads a new worker's chat from the bot list's row before the workspace list holds it", async () => {
		// The workspace list has not caught up with the new worker yet.
		reads.listed = false;
		await readBotSessionAhead(queryClient, "w3", { id: "w3", mode: "chat" } as never);
		expect(chatRead).toHaveBeenCalledWith("w3");
		chatRead.mockClear();
		await readBotSessionAhead(queryClient, "w4", { id: "w4", mode: "tui" } as never);
		expect(chatRead).not.toHaveBeenCalled();
	});

	it("reads nothing for a session with no chat to read, or one already read", async () => {
		reads.chat = false;
		await readBotSessionAhead(queryClient, "w1");
		reads.chat = true;
		queryClient.setQueryData(["conversation", "w2"], { pages: [] });
		await readBotSessionAhead(queryClient, "w2");
		expect(chatRead).not.toHaveBeenCalled();
	});
});
