import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reads, chatRead, botRead, lastRead, sessionRead } = vi.hoisted(() => ({ reads: { chat: true, listed: true }, chatRead: vi.fn(), botRead: vi.fn(), lastRead: vi.fn(), sessionRead: vi.fn() }));

vi.mock("../hooks/useSwitchHistoryRead", () => ({
	readsChatHistory: () => reads.chat && reads.listed,
	readsSessionChatHistory: (session?: { mode?: string; cloud?: boolean; needsResume?: boolean }) => reads.chat && session?.mode === "chat" && !session.cloud && !session.needsResume,
}));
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
vi.mock("../hooks/useWorkspaceQuery", () => ({
	workspaceQueryKey: ["workspaces"],
	directSessionQueryOptions: (_queryClient: unknown, id: string) => ({ queryKey: ["session", id], queryFn: () => sessionRead(id) }),
}));
vi.mock("./session-view-chunk", () => ({ loadSessionView: () => Promise.resolve({}) }));

import { readBotPageAhead, readBotSessionAhead, withinSwitchLimit } from "./bot-navigation";

const never = () => new Promise(() => {});

describe("bot navigation reads", () => {
	let queryClient: QueryClient;
	beforeEach(() => {
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		reads.chat = true;
		reads.listed = true;
		chatRead.mockReset().mockResolvedValue({ messages: [] });
		botRead.mockReset().mockResolvedValue({ id: "b1", homeSessionId: "home-1" });
		lastRead.mockReset().mockResolvedValue(null);
		sessionRead.mockReset().mockResolvedValue({ id: "home-1", mode: "chat" });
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

	it("reads the bot, its home session, its last message and its chat before the bot's page opens", async () => {
		await readBotPageAhead(queryClient, "b1");
		expect(botRead).toHaveBeenCalledWith("b1");
		expect(sessionRead).toHaveBeenCalledWith("home-1");
		expect(lastRead).toHaveBeenCalledWith("home-1");
		expect(chatRead).toHaveBeenCalledWith("home-1");
	});

	it("reads the home chat only after its session, read by id, says it is a local chat", async () => {
		let landSession: (session: unknown) => void = () => {};
		sessionRead.mockReturnValue(new Promise((resolve) => (landSession = resolve)));
		const page = readBotPageAhead(queryClient, "b1");
		await vi.waitFor(() => expect(sessionRead).toHaveBeenCalledWith("home-1"));
		expect(chatRead).not.toHaveBeenCalled();
		landSession({ id: "home-1", mode: "chat" });
		await page;
		expect(chatRead).toHaveBeenCalledWith("home-1");
		expect(queryClient.getQueryData(["conversation", "home-1"])).toBeDefined();
	});

	it("does not read the home chat of a cloud session or one that must resume first", async () => {
		sessionRead.mockResolvedValueOnce({ id: "home-1", mode: "chat", cloud: true });
		await readBotPageAhead(queryClient, "b1");
		queryClient.clear();
		sessionRead.mockResolvedValueOnce({ id: "home-1", mode: "chat", needsResume: true });
		await readBotPageAhead(queryClient, "b1");
		expect(chatRead).not.toHaveBeenCalled();
	});

	it("waits for the home chat within the same limit as the rest of the bot's page", async () => {
		vi.useFakeTimers();
		chatRead.mockReturnValue(never());
		let done = false;
		void readBotPageAhead(queryClient, "b1").then(() => (done = true));
		await vi.advanceTimersByTimeAsync(499);
		expect(chatRead).toHaveBeenCalledWith("home-1");
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toBe(true);
	});

	it("coming back to a bot already read waits for nothing", async () => {
		queryClient.setQueryData(["bots"], [{ id: "b1", homeSessionId: "home-1" }]);
		queryClient.setQueryData(["workspaces"], [{ id: "p1", sessions: [{ id: "home-1" }] }]);
		queryClient.setQueryData(["bots", "last-message", "home-1"], null);
		queryClient.setQueryData(["conversation", "home-1"], { pages: [] });
		await readBotPageAhead(queryClient, "b1");
		expect(botRead).not.toHaveBeenCalled();
		expect(sessionRead).not.toHaveBeenCalled();
		expect(lastRead).not.toHaveBeenCalled();
		expect(chatRead).not.toHaveBeenCalled();
	});

	it("does not read a home session again that an earlier read by id holds", async () => {
		queryClient.setQueryData(["session", "home-1"], { id: "home-1" });
		await readBotPageAhead(queryClient, "b1");
		expect(sessionRead).not.toHaveBeenCalled();
	});

	it("opens the bot's page at the limit when the home session's read is slow", async () => {
		vi.useFakeTimers();
		sessionRead.mockReturnValue(never());
		let done = false;
		void readBotPageAhead(queryClient, "b1").then(() => (done = true));
		await vi.advanceTimersByTimeAsync(499);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toBe(true);
	});
});
