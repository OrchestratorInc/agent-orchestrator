import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reads, chatRead, botRead, lastRead } = vi.hoisted(() => ({ reads: { chat: true }, chatRead: vi.fn(), botRead: vi.fn(), lastRead: vi.fn() }));

vi.mock("../hooks/useSwitchHistoryRead", () => ({ readsChatHistory: () => reads.chat }));
vi.mock("../hooks/useConversation", () => ({
	conversationQueryKey: (id: string) => ["conversation", id],
	conversationQueryOptions: (id: string) => ({ queryKey: ["conversation", id], queryFn: () => chatRead(id), initialPageParam: undefined }),
}));
vi.mock("../hooks/useBots", () => ({
	botsQueryKey: ["bots"],
	botQueryOptions: (id: string) => ({ queryKey: ["bots", id], queryFn: () => botRead(id) }),
	botLastMessageQueryKey: (id: string) => ["bots", "last-message", id],
	botLastMessageQueryOptions: (id: string) => ({ queryKey: ["bots", "last-message", id], queryFn: () => lastRead(id) }),
}));
vi.mock("./session-view-chunk", () => ({ loadSessionView: () => Promise.resolve({}) }));

import { readBotPageAhead, readBotSessionAhead, withinSwitchLimit } from "./bot-navigation";

const never = () => new Promise(() => {});

describe("bot navigation reads", () => {
	let queryClient: QueryClient;
	beforeEach(() => {
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		reads.chat = true;
		chatRead.mockReset().mockResolvedValue({ messages: [] });
		botRead.mockReset().mockResolvedValue({ id: "b1", homeSessionId: "home-1" });
		lastRead.mockReset().mockResolvedValue(null);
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

	it("reads nothing for a session with no chat to read, or one already read", async () => {
		reads.chat = false;
		await readBotSessionAhead(queryClient, "w1");
		reads.chat = true;
		queryClient.setQueryData(["conversation", "w2"], { pages: [] });
		await readBotSessionAhead(queryClient, "w2");
		expect(chatRead).not.toHaveBeenCalled();
	});

	it("reads the bot, its last message and its chat before the bot's page opens", async () => {
		await readBotPageAhead(queryClient, "b1");
		expect(botRead).toHaveBeenCalledWith("b1");
		expect(lastRead).toHaveBeenCalledWith("home-1");
		expect(chatRead).toHaveBeenCalledWith("home-1");
	});

	it("coming back to a bot already read waits for nothing", async () => {
		queryClient.setQueryData(["bots"], [{ id: "b1", homeSessionId: "home-1" }]);
		queryClient.setQueryData(["bots", "last-message", "home-1"], null);
		queryClient.setQueryData(["conversation", "home-1"], { pages: [] });
		await readBotPageAhead(queryClient, "b1");
		expect(botRead).not.toHaveBeenCalled();
		expect(lastRead).not.toHaveBeenCalled();
		expect(chatRead).not.toHaveBeenCalled();
	});
});
