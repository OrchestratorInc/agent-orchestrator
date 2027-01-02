import { QueryClient, InfiniteQueryObserver, type InfiniteData } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationItem, ConversationSnapshot, ConversationTurn } from "../types/conversation";

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock("../lib/host-clients", () => ({ baseUrlForHost: () => undefined, clientForSessionHost: () => ({ GET: getMock }) }));

import {
	applyLiveChatDelta,
	clearLiveChatDeltas,
	conversationQueryKey,
	conversationQueryOptions,
	fetchActivityOutput,
	isLocalConversationRefreshing,
	isSeededConversationSnapshot,
	refreshLocalConversationOnce,
	refreshLocalConversationTail,
	seedDelegatedConversation,
	subscribeLocalConversationRefresh,
} from "./useConversation";

const turn = (id: string, state: ConversationTurn["state"]): ConversationTurn =>
	({ id, state, requestedAt: `2026-11-03T00:00:0${id.slice(-1)}Z` }) as ConversationTurn;
const message = (id: string, turnId: string, sequence: number, text = id): ConversationItem =>
	({ kind: "message", id, turnId, sequence, revision: 1, role: "user", origin: "human", text, content: [], createdAt: "" }) as unknown as ConversationItem;
const tool = (id: string, turnId: string, sequence: number, status = "completed"): ConversationItem =>
	({ kind: "activity", id, turnId, sequence, revision: 1, activityKind: "command", status, summary: id, createdAt: "" }) as unknown as ConversationItem;
const page = (turns: ConversationTurn[], items: ConversationItem[], extra: Partial<ConversationSnapshot> = {}): ConversationSnapshot =>
	({
		conversationId: "c1", sessionId: "s1", harness: "codex", mode: "chat", controller: { state: "busy" },
		turns, items, latestSequence: Math.max(0, ...items.map((item) => item.sequence)),
		oldestSequence: items[0]?.sequence ?? 1, hasMoreBefore: false, settings: {}, activeBranchId: "b1", nativeForkAvailableAfterSequence: 0, ...extra,
	}) as ConversationSnapshot;

const wire = (snapshot: Partial<Record<string, unknown>>) => ({
	data: { conversationId: "c1", sessionId: "s1", mode: "chat", controller: "busy", latestSequence: 6, activeBranchId: "b1", turns: [], messages: [], activities: [], ...snapshot },
});
const wireTurn = (id: string, state: string) => ({ id, state, requestedAt: `2026-11-03T00:00:0${id.slice(-1)}Z` });
const wireMessage = (id: string, turnId: string, sequence: number, text = id) => ({ kind: "message", id, turnId, sequence, revision: 1, role: "user", origin: "human", text, createdAt: "" });

// t1 settled at 1-3 (floor 3); t2 running at 4-6 with a running tool at 5.
const live = page(
	[turn("t1", "completed"), turn("t2", "running")],
	[message("m1", "t1", 1), tool("a1", "t1", 2), message("r1", "t1", 3), message("m2", "t2", 4), tool("a2", "t2", 5, "running"), message("r2", "t2", 6, "partial")],
	{ hasMoreBefore: true, oldestSequence: 1 },
);
const older = page([turn("t0", "completed")], [message("m0", "t0", 0)]);

describe("refreshLocalConversationTail", () => {
	let client: QueryClient;
	const key = conversationQueryKey("s1");
	const cached = () => client.getQueryData<InfiniteData<ConversationSnapshot>>(key);
	beforeEach(() => {
		getMock.mockReset();
		client = new QueryClient();
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [live, older], pageParams: [undefined, 1] });
	});

	it("reads only the rows above the floor, with cut outputs, and merges them into the live page", async () => {
		getMock.mockResolvedValueOnce(wire({ afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4), wireMessage("r2", "t2", 6, "partial and more")] }));
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(true);
		expect(getMock).toHaveBeenCalledOnce();
		// A local tail cuts each output to its head and tail and asks for at most a live page.
		expect(getMock.mock.calls[0][1].params.query).toEqual({ afterSequence: 3, limit: 30, outputLimit: 512, settledThrough: 4, settledDigest: "1-2c1758eba2aef93a" });
		const data = cached()!;
		expect(data.pages).toHaveLength(2);
		expect(data.pages[1]).toBe(older);
		expect(data.pages[0].items.map((item) => item.id)).toEqual(["m1", "a1", "r1", "m2", "r2"]);
		expect(data.pages[0].items.find((item) => item.id === "r2")).toMatchObject({ text: "partial and more" });
		expect(data.pages[0]).toMatchObject({ oldestSequence: 1, hasMoreBefore: true });
	});

	it("merges a cut output, keeps the row on an unchanged reread, and reads the whole output without outputLimit", async () => {
		const cut = { command: "make test", output: "head\n…\ntail", outputBytes: 1_048_576 };
		const done = { kind: "activity", id: "a2", turnId: "t2", sequence: 5, revision: 2, activityKind: "command", status: "completed", summary: "a2", createdAt: "", detail: cut };
		const tail = () => wire({ afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4)], activities: [done] });
		getMock.mockResolvedValueOnce(tail());
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(true);
		const merged = cached()!.pages[0].items.find((item) => item.id === "a2");
		expect(merged).toMatchObject({ status: "completed", revision: 2, detail: cut });

		// The same cut row read again is the same row, so the timeline does not re-render it.
		getMock.mockResolvedValueOnce(tail());
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(true);
		expect(cached()!.pages[0].items.find((item) => item.id === "a2")).toBe(merged);

		// A daemon without the output route reads the whole output from a one-row page.
		getMock.mockResolvedValueOnce({ error: { code: "ROUTE_NOT_FOUND", error: "not_found", message: "GET has no handler" } });
		getMock.mockResolvedValueOnce(wire({ activities: [{ ...done, detail: { command: "make test", output: "the whole output" } }] }));
		await expect(fetchActivityOutput("s1", undefined, 5, "a2")).resolves.toBe("the whole output");
		expect(getMock.mock.lastCall![1].params.query).toEqual({ beforeSequence: 6, afterSequence: 4, limit: 1 });
	});

	it("merges a settled turn above the floor without falling back to a full page", async () => {
		getMock.mockResolvedValueOnce(wire({ controller: "ready", afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "completed")], messages: [wireMessage("m2", "t2", 4), wireMessage("r2", "t2", 6, "done")] }));
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(true);
		const data = cached()!;
		expect(data.pages[0].controller.state).toBe("ready");
		expect(data.pages[0].turns.map((entry) => `${entry.id}:${entry.state}`)).toEqual(["t1:completed", "t2:completed"]);
	});

	it("writes nothing when the tail cannot be merged, so the caller refetches", async () => {
		const before = cached();
		getMock.mockResolvedValueOnce(wire({ afterSequence: 3, hasMoreBefore: true, turns: [wireTurn("t2", "completed")], messages: [wireMessage("m2", "t2", 4)] }));
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(false);
		expect(cached()).toBe(before);
	});

	it("drops a tail read that another write overtook, and reads again from the newer page", async () => {
		// A send's own refresh and the event it caused both read the tail; the first
		// to land moves the live page on, and the second reads again instead of
		// re-paging the whole chat.
		const overtaken = page(
			[turn("t1", "completed"), turn("t2", "running")],
			[...live.items.slice(0, 5), message("r2", "t2", 6, "partial and more")],
			{ hasMoreBefore: true, oldestSequence: 1 },
		);
		getMock
			.mockImplementationOnce(async () => {
				client.setQueryData<InfiniteData<ConversationSnapshot>>(key, (current) => current && { ...current, pages: [overtaken, ...current.pages.slice(1)] });
				return wire({ afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4), wireMessage("r2", "t2", 6, "partial")] });
			})
			.mockResolvedValueOnce(wire({ afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4), wireMessage("r2", "t2", 6, "partial and more, then all")] }));
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(true);
		expect(getMock).toHaveBeenCalledTimes(2);
		// The stale read never landed over the newer page; the second one did.
		const items = cached()!.pages[0].items;
		expect(items.map((item) => item.id)).toEqual(["m1", "a1", "r1", "m2", "r2"]);
		expect((items.at(-1) as { text?: string }).text).toBe("partial and more, then all");
		expect(cached()!.pages[1]).toBe(older);
	});

	it("gives up after repeated races, so the caller reloads the chat", async () => {
		let n = 0;
		getMock.mockImplementation(async () => {
			n += 1;
			client.setQueryData<InfiniteData<ConversationSnapshot>>(key, (current) => current && { ...current, pages: [{ ...live, settings: { n } } as ConversationSnapshot, ...current.pages.slice(1)] });
			return wire({ afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4)] });
		});
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(false);
		expect(getMock).toHaveBeenCalledTimes(3);
		// The last write stays; no tail read lands over it.
		expect(cached()!.pages[0].settings).toEqual({ n: 3 });
	});

	it("keeps a settings pick whose write is still pending over the daemon's older settings", async () => {
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [{ ...live, settings: { model: "picked" }, settingsUnconfirmed: true } as ConversationSnapshot, older], pageParams: [undefined, 1] });
		const pick = client.getMutationCache().build(client, { mutationKey: ["conversation-settings"], mutationFn: () => new Promise<never>(() => {}) });
		void pick.execute({ targetSessionId: "s1", settings: { model: "picked" } });
		getMock.mockResolvedValueOnce(wire({ settings: { model: "saved" }, afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4), wireMessage("r2", "t2", 6, "partial and more")] }));
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(true);
		const livePage = cached()!.pages[0];
		expect(livePage.settings).toEqual({ model: "picked" });
		expect(livePage.settingsUnconfirmed).toBe(true);
		expect(livePage.items.find((item) => item.id === "r2")).toMatchObject({ text: "partial and more" });
	});

	it("reads the whole chat when a mutable turn or an unsettled row reaches an older loaded page", async () => {
		// t2 is long enough to span pages: its streaming command sits on the older page, below the live page's floor.
		const liveSplit = page([turn("t2", "running")], [message("r2", "t2", 5, "partial"), tool("a3", "t2", 6, "running")], { hasMoreBefore: true, oldestSequence: 5 });
		const olderSplit = page([turn("t1", "completed"), turn("t2", "running")], [message("m1", "t1", 1), message("r1", "t1", 2), message("m2", "t2", 3), tool("a2", "t2", 4, "running")]);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [liveSplit, olderSplit], pageParams: [undefined, 5] });
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(false);

		// Undo can still remove the newest completed turn, including its older prompt.
		const reply = page([turn("t2", "completed")], [message("r2", "t2", 5)], { hasMoreBefore: true, oldestSequence: 5 });
		const prompt = page([turn("t2", "completed")], [message("m2", "t2", 4)]);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [reply, prompt], pageParams: [undefined, 5] });
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(false);

		// An older page holding an unsettled row of a finished turn is not covered by the tail either.
		const liveDone = page([turn("t2", "running")], [message("m2", "t2", 4), message("r2", "t2", 5)], { hasMoreBefore: true, oldestSequence: 4 });
		const olderUnsettled = page([turn("t1", "completed")], [message("m1", "t1", 1), tool("a1", "t1", 2, "running"), message("r1", "t1", 3)]);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [liveDone, olderUnsettled], pageParams: [undefined, 4] });
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(false);
		expect(getMock).not.toHaveBeenCalled();
	});

	it("keeps a chat marked stale during the read stale, for its next open to catch up", async () => {
		const before = cached();
		getMock.mockImplementationOnce(async () => {
			// The chat closes and an event marks it stale while the tail is read.
			await client.invalidateQueries({ queryKey: key, refetchType: "none" });
			return wire({ afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4)] });
		});
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(false);
		expect(client.getQueryState(key)?.isInvalidated).toBe(true);
		expect(cached()).toBe(before);
	});

	it("asks nothing when no page is cached or no row is settled yet", async () => {
		client.clear();
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(false);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [page([turn("t1", "running")], [message("m1", "t1", 1)])], pageParams: [undefined] });
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(false);
		expect(getMock).not.toHaveBeenCalled();
	});

	it("answers false for a daemon that ignores afterSequence and for a failed read", async () => {
		const before = cached();
		getMock.mockResolvedValueOnce(wire({ oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4)] }));
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(false);
		getMock.mockResolvedValueOnce({ error: { code: "INTERNAL" } });
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(false);
		expect(cached()).toBe(before);
	});
});

describe("applyLiveChatDelta", () => {
	let client: QueryClient;
	const key = conversationQueryKey("s1");
	const cached = () => client.getQueryData<InfiniteData<ConversationSnapshot>>(key);

	beforeEach(() => {
		getMock.mockReset();
		client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	});

	it("creates and appends streaming assistant messages with revision dedup and detects gaps", () => {
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, {
			pages: [page([turn("t1", "running")], [message("m1", "t1", 1, "hi")], { latestSequence: 1, oldestSequence: 1 })],
			pageParams: [undefined],
		});
		const observer = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s1"), enabled: true });
		const unsub = observer.subscribe(() => {});
		try {
			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t1", messageId: "a1",
				sequence: 2, revision: 0, delta: "Hello", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].items.at(-1)).toMatchObject({
				kind: "message", id: "a1", sequence: 2, revision: 0, text: "Hello", streaming: true, role: "assistant",
			});

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t1", messageId: "a1",
				sequence: 2, revision: 0, delta: "Hello", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].items.at(-1)).toMatchObject({ id: "a1", revision: 0, text: "Hello" });

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t1", messageId: "a1",
				sequence: 2, revision: 1, delta: " world", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].items.at(-1)).toMatchObject({ id: "a1", revision: 1, text: "Hello world" });

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t1", messageId: "a1",
				sequence: 2, revision: 3, delta: "!", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(true);
			expect(cached()?.pages[0].items.at(-1)).toMatchObject({ id: "a1", revision: 1, text: "Hello world" });
		} finally {
			unsub();
			clearLiveChatDeltas(client);
		}
	});

	it("preserves live deltas that arrived while the initial conversation fetch was in flight", async () => {
		expect(applyLiveChatDelta(client, {
			sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t1", messageId: "a1",
			sequence: 2, revision: 0, delta: "First", streaming: true, createdAt: "2026-12-18T12:00:00Z",
		})).toBe(false);
		expect(applyLiveChatDelta(client, {
			sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t1", messageId: "a1",
			sequence: 2, revision: 1, delta: " word", streaming: true, createdAt: "2026-12-18T12:00:00Z",
		})).toBe(false);

		getMock.mockResolvedValueOnce(wire({
			latestSequence: 1, oldestSequence: 1,
			turns: [wireTurn("t1", "running")],
			messages: [wireMessage("m1", "t1", 1, "hi")],
		}));
		const result = await client.fetchInfiniteQuery(conversationQueryOptions("s1"));
		expect(result.pages[0].items.map((item) => item.id)).toEqual(["m1", "a1"]);
		expect(result.pages[0].items[1]).toMatchObject({ id: "a1", revision: 1, text: "First word", streaming: true });

		getMock.mockResolvedValueOnce(wire({
			latestSequence: 2, oldestSequence: 1,
			turns: [wireTurn("t1", "completed")],
			messages: [
				wireMessage("m1", "t1", 1, "hi"),
				{ kind: "message", id: "a1", turnId: "t1", sequence: 2, revision: 2, role: "assistant", origin: "provider", text: "First word done.", streaming: false, createdAt: "2026-12-18T12:00:00Z" },
			],
		}));
		const settled = await client.fetchInfiniteQuery({ ...conversationQueryOptions("s1"), staleTime: 0 });
		expect(settled.pages[0].items[1]).toMatchObject({ id: "a1", revision: 2, text: "First word done.", streaming: false });
	});

	it("ignores cross-branch live deltas and evicts Branch A overlay when switching to a shorter Branch B", async () => {
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, {
			pages: [page([turn("t1", "running")], [message("m1", "t1", 1, "hi")], { activeBranchId: "branch-b", latestSequence: 1, oldestSequence: 1 })],
			pageParams: [undefined],
		});
		const observer = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s1"), enabled: true });
		const unsub = observer.subscribe(() => {});
		try {
			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "branch-a", turnId: "t9", messageId: "a-branch-a",
				sequence: 5, revision: 0, delta: "Wrong branch", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].items.map((item) => item.id)).toEqual(["m1"]);
			expect(cached()?.pages[0].latestSequence).toBe(1);

			getMock.mockResolvedValueOnce(wire({
				activeBranchId: "branch-b",
				latestSequence: 1,
				oldestSequence: 1,
				turns: [wireTurn("t1", "completed")],
				messages: [wireMessage("m1", "t1", 1, "hi")],
			}));
			const branchB = await client.fetchInfiniteQuery({ ...conversationQueryOptions("s1"), staleTime: 0 });
			expect(branchB.pages[0].activeBranchId).toBe("branch-b");
			expect(branchB.pages[0].items.map((item) => item.id)).toEqual(["m1"]);
			expect(branchB.pages[0].latestSequence).toBe(1);
		} finally {
			unsub();
			clearLiveChatDeltas(client);
		}
	});

	it("does not treat live chat_delta updates during an in-flight tail read as a race", async () => {
		const baseLive = page(
			[turn("t1", "completed"), turn("t2", "running")],
			[
				message("m1", "t1", 1),
				tool("a1", "t1", 2),
				message("r1", "t1", 3),
				message("m2", "t2", 4),
				{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 0, role: "assistant", origin: "provider", text: "Hel", streaming: true, createdAt: "2026-12-18T12:00:00Z" },
			],
			{ hasMoreBefore: true, oldestSequence: 1, latestSequence: 5, activeBranchId: "b1" },
		);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [baseLive, older], pageParams: [undefined, 1] });
		const observer = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s1"), enabled: true });
		const unsub = observer.subscribe(() => {});
		let resolveTail!: (value: unknown) => void;
		getMock.mockReturnValueOnce(new Promise((done) => { resolveTail = done; }));
		try {
			const tailPromise = refreshLocalConversationTail(client, "s1");

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
				sequence: 5, revision: 1, delta: "lo", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
				sequence: 5, revision: 2, delta: " world", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);

			resolveTail(wire({
				afterSequence: 3,
				oldestSequence: 4,
				latestSequence: 5,
				activeBranchId: "b1",
				turns: [wireTurn("t2", "running")],
				messages: [
					wireMessage("m2", "t2", 4),
					{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 1, role: "assistant", origin: "provider", text: "Hello", streaming: true, createdAt: "2026-12-18T12:00:00Z" },
				],
			}));
			await expect(tailPromise).resolves.toBe(true);
			expect(getMock).toHaveBeenCalledTimes(1);
			expect(cached()?.pages[1]).toBe(older);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2",
				revision: 2,
				text: "Hello world",
				streaming: true,
			});
		} finally {
			unsub();
			clearLiveChatDeltas(client);
		}
	});

	it("keeps in-flight refreshLocalConversationOnce catch-up rows when live chat_delta advances latestSequence mid-read", async () => {
		const baseLive = page(
			[turn("t1", "completed"), turn("t2", "running")],
			[message("m1", "t1", 1), tool("a1", "t1", 2), message("r1", "t1", 3), message("m2", "t2", 4)],
			{ hasMoreBefore: true, oldestSequence: 1, latestSequence: 4, activeBranchId: "b1" },
		);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [baseLive, older], pageParams: [undefined, 1] });
		const observer = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s1"), enabled: true });
		const unsub = observer.subscribe(() => {});
		let resolveRefresh!: (value: unknown) => void;
		getMock.mockReturnValueOnce(new Promise((done) => { resolveRefresh = done; }));
		const waitDone = () => new Promise<void>((resolve) => {
			if (!isLocalConversationRefreshing(client, "s1")) {
				resolve();
				return;
			}
			const stop = subscribeLocalConversationRefresh(client, () => {
				if (!isLocalConversationRefreshing(client, "s1")) {
					stop();
					resolve();
				}
			});
		});
		try {
			refreshLocalConversationOnce(client, "s1");

			// Live assistant delta lands at seq 6 while durable tail catch-up (up to seq 5) is in flight.
			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
				sequence: 6, revision: 0, delta: "Hello", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].latestSequence).toBe(6);

			const done = waitDone();
			resolveRefresh(wire({
				afterSequence: 3,
				oldestSequence: 4,
				latestSequence: 5,
				activeBranchId: "b1",
				turns: [wireTurn("t2", "running")],
				messages: [wireMessage("m2", "t2", 4)],
				activities: [{ kind: "activity", id: "a2", turnId: "t2", sequence: 5, revision: 1, activityKind: "command", status: "completed", summary: "a2", createdAt: "" }],
			}));
			await done;

			expect(getMock).toHaveBeenCalledTimes(1);
			expect(cached()?.pages[1]).toBe(older);
			expect(cached()?.pages[0].items.map((item) => item.id)).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2",
				revision: 0,
				text: "Hello",
				streaming: true,
			});
		} finally {
			unsub();
			clearLiveChatDeltas(client);
		}
	});

	it("preserves durable liveDeltaOrigin through default structural sharing so a seq 5 catch-up tail merges without a full reload", async () => {
		const initialWire = wire({
			oldestSequence: 1,
			latestSequence: 4,
			hasMoreBefore: true,
			activeBranchId: "b1",
			turns: [wireTurn("t1", "completed"), wireTurn("t2", "running")],
			messages: [wireMessage("m1", "t1", 1), wireMessage("r1", "t1", 3), wireMessage("m2", "t2", 4)],
			activities: [{ kind: "activity", id: "a1", turnId: "t1", sequence: 2, revision: 1, activityKind: "command", status: "completed", summary: "a1", createdAt: "" }],
		});
		getMock.mockResolvedValueOnce(initialWire);
		await client.fetchInfiniteQuery(conversationQueryOptions("s1"));
		const firstRowBefore = cached()?.pages[0].items[0];
		expect(firstRowBefore?.id).toBe("m1");

		expect(applyLiveChatDelta(client, {
			sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
			sequence: 6, revision: 0, delta: "Hello", streaming: true, createdAt: "2026-12-18T12:00:00Z",
		})).toBe(false);

		getMock.mockResolvedValueOnce(initialWire);
		await client.fetchInfiniteQuery({ ...conversationQueryOptions("s1"), staleTime: 0 });
		expect(cached()?.pages[0].latestSequence).toBe(6);
		expect(cached()?.pages[0].items[0]).toBe(firstRowBefore);

		getMock.mockResolvedValueOnce(wire({
			afterSequence: 3,
			oldestSequence: 4,
			latestSequence: 5,
			activeBranchId: "b1",
			turns: [wireTurn("t2", "running")],
			messages: [wireMessage("m2", "t2", 4)],
			activities: [{ kind: "activity", id: "a2", turnId: "t2", sequence: 5, revision: 1, activityKind: "command", status: "completed", summary: "a2", createdAt: "" }],
		}));
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(true);
		expect(getMock).toHaveBeenCalledTimes(3);
		expect(cached()?.pages[0].items.map((item) => item.id)).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
		expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
			id: "r2",
			revision: 0,
			text: "Hello",
			streaming: true,
		});
		clearLiveChatDeltas(client);
	});

	it("keeps a revision 2 late delta overlay when an in-flight tail read returns revision 1 with streaming=false", async () => {
		const baseLive = page(
			[turn("t1", "completed"), turn("t2", "running")],
			[
				message("m1", "t1", 1),
				tool("a1", "t1", 2),
				message("r1", "t1", 3),
				message("m2", "t2", 4),
				{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 1, role: "assistant", origin: "provider", text: "Hello", streaming: false, createdAt: "2026-12-18T12:00:00Z" },
			],
			{ hasMoreBefore: true, oldestSequence: 1, latestSequence: 5, activeBranchId: "b1" },
		);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [baseLive, older], pageParams: [undefined, 1] });
		const observer = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s1"), enabled: true });
		const unsub = observer.subscribe(() => {});
		let resolveTail!: (value: unknown) => void;
		getMock.mockReturnValueOnce(new Promise((done) => { resolveTail = done; }));
		const staleRev1Wire = wire({
			afterSequence: 3,
			oldestSequence: 4,
			latestSequence: 5,
			activeBranchId: "b1",
			turns: [wireTurn("t2", "running")],
			messages: [
				wireMessage("m2", "t2", 4),
				{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 1, role: "assistant", origin: "provider", text: "Hello", streaming: false, createdAt: "2026-12-18T12:00:00Z" },
			],
		});
		try {
			const tailPromise = refreshLocalConversationTail(client, "s1");

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
				sequence: 5, revision: 2, delta: " world", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);

			resolveTail(staleRev1Wire);
			await expect(tailPromise).resolves.toBe(true);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2",
				revision: 2,
				text: "Hello world",
				streaming: true,
			});

			getMock.mockResolvedValueOnce(staleRev1Wire);
			await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(true);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2",
				revision: 2,
				text: "Hello world",
				streaming: true,
			});

			getMock.mockResolvedValueOnce(wire({
				afterSequence: 3,
				oldestSequence: 4,
				latestSequence: 5,
				activeBranchId: "b1",
				turns: [wireTurn("t2", "running")],
				messages: [
					wireMessage("m2", "t2", 4),
					{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 2, role: "assistant", origin: "provider", text: "Hello world", streaming: true, createdAt: "2026-12-18T12:00:00Z" },
				],
			}));
			await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(true);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2",
				revision: 2,
				text: "Hello world",
				streaming: true,
			});
		} finally {
			unsub();
			clearLiveChatDeltas(client);
		}
	});

	it("keeps newer late deltas on a completed turn, drops rolled-back overlays, and refuses tail commits that lose a live revision", async () => {
		const baseLive = page(
			[turn("t1", "completed"), turn("t2", "completed")],
			[
				message("m1", "t1", 1),
				tool("a1", "t1", 2),
				message("r1", "t1", 3),
				message("m2", "t2", 4),
				{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 1, role: "assistant", origin: "provider", text: "Hello", streaming: false, createdAt: "2026-12-18T12:00:00Z" },
			],
			{ hasMoreBefore: true, oldestSequence: 1, latestSequence: 5, activeBranchId: "b1" },
		);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [baseLive, older], pageParams: [undefined, 1] });
		const observer = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s1"), enabled: true });
		const unsub = observer.subscribe(() => {});
		let resolveTail!: (value: unknown) => void;
		getMock.mockReturnValueOnce(new Promise((done) => { resolveTail = done; }));
		const completedRev1Wire = wire({
			afterSequence: 3,
			oldestSequence: 4,
			latestSequence: 5,
			activeBranchId: "b1",
			turns: [wireTurn("t2", "completed")],
			messages: [
				wireMessage("m2", "t2", 4),
				{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 1, role: "assistant", origin: "provider", text: "Hello", streaming: false, createdAt: "2026-12-18T12:00:00Z" },
			],
		});
		try {
			const tailPromise = refreshLocalConversationTail(client, "s1");

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
				sequence: 5, revision: 2, delta: "!", streaming: false, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);

			resolveTail(completedRev1Wire);
			await expect(tailPromise).resolves.toBe(true);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2",
				revision: 2,
				text: "Hello!",
				streaming: false,
			});

			clearLiveChatDeltas(client, "s1");
			getMock.mockResolvedValueOnce(completedRev1Wire);
			await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(false);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2",
				revision: 2,
				text: "Hello!",
				streaming: false,
			});

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
				sequence: 5, revision: 3, delta: "?", streaming: false, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			getMock.mockResolvedValueOnce(wire({
				oldestSequence: 1,
				latestSequence: 5,
				activeBranchId: "b1",
				turns: [wireTurn("t1", "completed"), { ...wireTurn("t2", "completed"), rolledBack: true }],
				messages: [
					wireMessage("m1", "t1", 1),
					wireMessage("r1", "t1", 3),
					wireMessage("m2", "t2", 4),
					{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 1, role: "assistant", origin: "provider", text: "Hello", streaming: false, createdAt: "2026-12-18T12:00:00Z" },
				],
				activities: [{ kind: "activity", id: "a1", turnId: "t1", sequence: 2, revision: 1, activityKind: "command", status: "completed", summary: "a1", createdAt: "" }],
			}));
			const rolledBack = await client.fetchInfiniteQuery({ ...conversationQueryOptions("s1"), staleTime: 0 });
			expect(rolledBack.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2",
				revision: 1,
				text: "Hello",
				streaming: false,
			});
		} finally {
			unsub();
			clearLiveChatDeltas(client);
		}
	});

	it("patches a prefetched inactive conversation snapshot before mount and preserves invalidation state", async () => {
		getMock.mockResolvedValueOnce(wire({
			oldestSequence: 1,
			latestSequence: 1,
			activeBranchId: "b1",
			turns: [wireTurn("t1", "running")],
			messages: [wireMessage("m1", "t1", 1, "hi")],
		}));
		await client.prefetchInfiniteQuery(conversationQueryOptions("s1"));
		expect(client.getQueryCache().find({ queryKey: key, type: "active" })).toBeUndefined();

		try {
			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "other-branch", turnId: "t1", messageId: "a-wrong",
				sequence: 2, revision: 0, delta: "Ignored", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].items.map((item) => item.id)).toEqual(["m1"]);

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t1", messageId: "a1",
				sequence: 2, revision: 0, delta: "Opening", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].items.map((item) => item.id)).toEqual(["m1", "a1"]);
			expect(cached()?.pages[0].items[1]).toMatchObject({ id: "a1", revision: 0, text: "Opening", streaming: true });

			const observer = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s1"), enabled: true });
			const unsub = observer.subscribe(() => {});
			try {
				const initial = observer.getCurrentResult().data;
				expect(initial?.pages[0].items.map((item) => item.id)).toEqual(["m1", "a1"]);
				expect(initial?.pages[0].items[1]).toMatchObject({ id: "a1", revision: 0, text: "Opening", streaming: true });
				expect(getMock).toHaveBeenCalledTimes(1);
			} finally {
				unsub();
			}

			await client.invalidateQueries({ queryKey: key, refetchType: "none" });
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);
			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t1", messageId: "a1",
				sequence: 2, revision: 1, delta: " delta", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].items[1]).toMatchObject({ id: "a1", revision: 1, text: "Opening delta", streaming: true });
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);
		} finally {
			clearLiveChatDeltas(client);
		}
	});

	it("marks an inactive prefetched snapshot stale when a new live delta skips sequences while keeping contiguous deltas fresh", async () => {
		getMock.mockResolvedValueOnce(wire({
			oldestSequence: 1,
			latestSequence: 4,
			activeBranchId: "b1",
			turns: [wireTurn("t1", "completed"), wireTurn("t2", "running")],
			messages: [wireMessage("m1", "t1", 1, "hi"), wireMessage("m2", "t2", 4, "next")],
		}));
		await client.prefetchInfiniteQuery(conversationQueryOptions("s1"));
		expect(client.getQueryState(key)?.isInvalidated).toBe(false);

		try {
			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "a1",
				sequence: 5, revision: 0, delta: "Contiguous", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].items.at(-1)).toMatchObject({ id: "a1", sequence: 5, text: "Contiguous" });
			expect(client.getQueryState(key)?.isInvalidated).toBe(false);

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "a2",
				sequence: 7, revision: 0, delta: "Skipped", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].items.at(-1)).toMatchObject({ id: "a2", sequence: 7, text: "Skipped" });
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "a2",
				sequence: 7, revision: 1, delta: " more", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].items.at(-1)).toMatchObject({ id: "a2", sequence: 7, revision: 1, text: "Skipped more" });
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);

			const activeKey = conversationQueryKey("s-active");
			client.setQueryData<InfiniteData<ConversationSnapshot>>(activeKey, {
				pages: [page([turn("t1", "running")], [message("m1", "t1", 1, "hi")], { sessionId: "s-active", latestSequence: 4, oldestSequence: 1 })],
				pageParams: [undefined],
			});
			const observer = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s-active"), enabled: true });
			const unsub = observer.subscribe(() => {});
			try {
				expect(applyLiveChatDelta(client, {
					sessionId: "s-active", conversationId: "c1", branchId: "b1", turnId: "t1", messageId: "a-active",
					sequence: 6, revision: 0, delta: "Active skip", streaming: true, createdAt: "2026-12-18T12:00:00Z",
				})).toBe(false);
				expect(client.getQueryState(activeKey)?.isInvalidated).toBe(false);
			} finally {
				unsub();
			}
		} finally {
			clearLiveChatDeltas(client);
		}
	});

	it("notifies an in-flight refreshLocalConversationOnce when a skipped delta invalidates a newly closed chat", async () => {
		const baseLive = page(
			[turn("t1", "completed"), turn("t2", "running")],
			[message("m1", "t1", 1), tool("a1", "t1", 2), message("r1", "t1", 3), message("m2", "t2", 4)],
			{ hasMoreBefore: true, oldestSequence: 1, latestSequence: 4, activeBranchId: "b1" },
		);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [baseLive, older], pageParams: [undefined, 1] });
		await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
		const waitDone = () => new Promise<void>((resolve) => {
			if (!isLocalConversationRefreshing(client, "s1")) {
				resolve();
				return;
			}
			const stop = subscribeLocalConversationRefresh(client, () => {
				if (!isLocalConversationRefreshing(client, "s1")) {
					stop();
					resolve();
				}
			});
		});
		const observer = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s1"), enabled: true });
		let unsub: (() => void) | undefined = observer.subscribe(() => {});
		let resolveRefresh!: (value: unknown) => void;
		getMock.mockReturnValueOnce(new Promise((done) => { resolveRefresh = done; }));
		try {
			refreshLocalConversationOnce(client, "s1");
			unsub();
			unsub = undefined;
			expect(client.getQueryCache().find({ queryKey: key, exact: true })?.getObserversCount()).toBe(0);

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
				sequence: 6, revision: 0, delta: "Hello", streaming: true, createdAt: "2026-12-18T12:00:00Z",
			})).toBe(false);
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);

			await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);

			const firstDone = waitDone();
			resolveRefresh(wire({
				afterSequence: 3,
				oldestSequence: 4,
				latestSequence: 4,
				activeBranchId: "b1",
				turns: [wireTurn("t2", "running")],
				messages: [wireMessage("m2", "t2", 4)],
			}));
			await firstDone;

			expect(client.getQueryState(key)?.isInvalidated).toBe(true);
			expect(cached()?.pages[0].items.map((item) => item.id)).toEqual(["m1", "a1", "r1", "m2", "r2"]);

			const reopenObserver = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s1"), enabled: true });
			unsub = reopenObserver.subscribe(() => {});
			getMock.mockResolvedValueOnce(wire({
				afterSequence: 3,
				oldestSequence: 4,
				latestSequence: 5,
				activeBranchId: "b1",
				turns: [wireTurn("t2", "running")],
				messages: [wireMessage("m2", "t2", 4)],
				activities: [{ kind: "activity", id: "a2", turnId: "t2", sequence: 5, revision: 1, activityKind: "command", status: "completed", summary: "a2", createdAt: "" }],
			}));
			refreshLocalConversationOnce(client, "s1");
			await waitDone();

			expect(getMock).toHaveBeenCalledTimes(2);
			expect(client.getQueryState(key)?.isInvalidated).toBe(false);
			expect(cached()?.pages[0].items.map((item) => item.id)).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2",
				revision: 0,
				text: "Hello",
				streaming: true,
			});
		} finally {
			unsub?.();
			clearLiveChatDeltas(client);
		}
	});

	it("expires unattended session overlays after the TTL with zero idle timers remaining and caps retained sessions globally", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
		try {
			expect(applyLiveChatDelta(client, {
				sessionId: "unattended-1", conversationId: "c-u1", branchId: "b1", turnId: "t1", messageId: "a-u1",
				sequence: 2, revision: 0, delta: "First orphan", streaming: true, createdAt: "2026-12-20T00:00:00Z",
			})).toBe(false);
			expect(vi.getTimerCount()).toBe(1);

			vi.advanceTimersByTime(5_000);
			expect(applyLiveChatDelta(client, {
				sessionId: "unattended-2", conversationId: "c-u2", branchId: "b1", turnId: "t1", messageId: "a-u2",
				sequence: 2, revision: 0, delta: "Second orphan", streaming: true, createdAt: "2026-12-20T00:00:05Z",
			})).toBe(false);
			expect(vi.getTimerCount()).toBe(1);

			vi.advanceTimersByTime(10_000);
			expect(vi.getTimerCount()).toBe(1);

			vi.advanceTimersByTime(5_000);
			expect(vi.getTimerCount()).toBe(0);

			getMock.mockResolvedValueOnce(wire({
				conversationId: "c-u1",
				sessionId: "unattended-1",
				latestSequence: 1,
				oldestSequence: 1,
				turns: [wireTurn("t1", "completed")],
				messages: [wireMessage("m1", "t1", 1, "hi")],
			}));
			const expiredFirst = await client.fetchInfiniteQuery(conversationQueryOptions("unattended-1"));
			expect(expiredFirst.pages[0].items.map((item) => item.id)).toEqual(["m1"]);

			getMock.mockResolvedValueOnce(wire({
				conversationId: "c-u2",
				sessionId: "unattended-2",
				latestSequence: 1,
				oldestSequence: 1,
				turns: [wireTurn("t1", "completed")],
				messages: [wireMessage("m1", "t1", 1, "hi")],
			}));
			const expiredSecond = await client.fetchInfiniteQuery(conversationQueryOptions("unattended-2"));
			expect(expiredSecond.pages[0].items.map((item) => item.id)).toEqual(["m1"]);

			client.clear();
			expect(vi.getTimerCount()).toBe(0);

			for (let i = 1; i <= 16; i += 1) {
				applyLiveChatDelta(client, {
					sessionId: `cap-${i}`, conversationId: `c-cap-${i}`, branchId: "b1", turnId: "t1", messageId: `a-cap-${i}`,
					sequence: 2, revision: 0, delta: `chunk-${i}`, streaming: true, createdAt: "2026-12-20T00:00:20Z",
				});
			}
			applyLiveChatDelta(client, {
				sessionId: "cap-1", conversationId: "c-cap-1", branchId: "b1", turnId: "t1", messageId: "a-cap-1",
				sequence: 2, revision: 1, delta: "-kept", streaming: true, createdAt: "2026-12-20T00:00:20Z",
			});
			applyLiveChatDelta(client, {
				sessionId: "cap-17", conversationId: "c-cap-17", branchId: "b1", turnId: "t1", messageId: "a-cap-17",
				sequence: 2, revision: 0, delta: "chunk-17", streaming: true, createdAt: "2026-12-20T00:00:20Z",
			});
			expect(vi.getTimerCount()).toBe(1);

			getMock.mockResolvedValueOnce(wire({
				conversationId: "c-cap-2",
				sessionId: "cap-2",
				latestSequence: 1,
				oldestSequence: 1,
				turns: [wireTurn("t1", "running")],
				messages: [wireMessage("m1", "t1", 1, "hi")],
			}));
			const evictedOldest = await client.fetchInfiniteQuery(conversationQueryOptions("cap-2"));
			expect(evictedOldest.pages[0].items.map((item) => item.id)).toEqual(["m1"]);

			getMock.mockResolvedValueOnce(wire({
				conversationId: "c-cap-1",
				sessionId: "cap-1",
				latestSequence: 1,
				oldestSequence: 1,
				turns: [wireTurn("t1", "running")],
				messages: [wireMessage("m1", "t1", 1, "hi")],
			}));
			const keptTouched = await client.fetchInfiniteQuery(conversationQueryOptions("cap-1"));
			expect(keptTouched.pages[0].items.map((item) => item.id)).toEqual(["m1", "a-cap-1"]);
			expect(keptTouched.pages[0].items[1]).toMatchObject({ id: "a-cap-1", revision: 1, text: "chunk-1-kept" });

			getMock.mockResolvedValueOnce(wire({
				conversationId: "c-cap-17",
				sessionId: "cap-17",
				latestSequence: 1,
				oldestSequence: 1,
				turns: [wireTurn("t1", "running")],
				messages: [wireMessage("m1", "t1", 1, "hi")],
			}));
			const keptNewest = await client.fetchInfiniteQuery(conversationQueryOptions("cap-17"));
			expect(keptNewest.pages[0].items.map((item) => item.id)).toEqual(["m1", "a-cap-17"]);
			expect(keptNewest.pages[0].items[1]).toMatchObject({ id: "a-cap-17", revision: 0, text: "chunk-17" });

			client.clear();
			clearLiveChatDeltas(client);
			expect(vi.getTimerCount()).toBe(0);

			for (let i = 1; i <= 6; i += 1) {
				getMock.mockResolvedValueOnce(wire({
					conversationId: `c-lru-${i}`,
					sessionId: `lru-${i}`,
					controller: "ready",
					latestSequence: 1,
					oldestSequence: 1,
					turns: [wireTurn("t1", "completed")],
					messages: [wireMessage("m1", "t1", 1, "hi")],
				}));
				await client.fetchInfiniteQuery(conversationQueryOptions(`lru-${i}`));
				if (i === 1) {
					applyLiveChatDelta(client, {
						sessionId: "lru-1", conversationId: "c-lru-1", branchId: "b1", turnId: "t1", messageId: "a-lru-1",
						sequence: 2, revision: 0, delta: "stale overlay", streaming: false, createdAt: "2026-12-20T00:00:20Z",
					});
				}
			}
			expect(client.getQueryCache().find({ queryKey: conversationQueryKey("lru-1"), exact: true })).toBeUndefined();
			getMock.mockResolvedValueOnce(wire({
				conversationId: "c-lru-1",
				sessionId: "lru-1",
				controller: "ready",
				latestSequence: 1,
				oldestSequence: 1,
				turns: [wireTurn("t1", "completed")],
				messages: [wireMessage("m1", "t1", 1, "hi")],
			}));
			const reloadedEvicted = await client.fetchInfiniteQuery(conversationQueryOptions("lru-1"));
			expect(reloadedEvicted.pages[0].items.map((item) => item.id)).toEqual(["m1"]);
		} finally {
			client.clear();
			clearLiveChatDeltas(client);
			vi.useRealTimers();
		}
	});

	it("preserves overlays for pending initial reads at the session cap and re-reads if >16 simultaneous initial reads force eviction", async () => {
		const resolvers = new Map<string, Array<(value: unknown) => void>>();
		const enqueueDeferred = (sessionId: string) => new Promise((resolve) => {
			const list = resolvers.get(sessionId) ?? [];
			list.push(resolve);
			resolvers.set(sessionId, list);
		});
		const resolveNext = (sessionId: string, value: unknown) => {
			const next = resolvers.get(sessionId)?.shift();
			if (!next) throw new Error(`no pending fetch for ${sessionId}`);
			next(value);
		};
		const sessionFromCall = (opts: { params?: { path?: { sessionId?: string } } }) => opts.params?.path?.sessionId ?? "";
		const pendingWire = (sessionId: string, extra: Partial<Record<string, unknown>> = {}) => wire({
			conversationId: `c-${sessionId}`,
			sessionId,
			latestSequence: 1,
			oldestSequence: 1,
			turns: [wireTurn("t1", "running")],
			messages: [wireMessage("m1", "t1", 1, "hi")],
			...extra,
		});

		getMock.mockImplementation((_path: string, opts: { params?: { path?: { sessionId?: string } } }) =>
			enqueueDeferred(sessionFromCall(opts)));

		try {
			const pendingFetch = client.fetchInfiniteQuery(conversationQueryOptions("pending-1"));
			expect(applyLiveChatDelta(client, {
				sessionId: "pending-1", conversationId: "c-pending-1", branchId: "b1", turnId: "t1", messageId: "a-pending-1",
				sequence: 2, revision: 0, delta: "Pending first", streaming: true, createdAt: "2026-12-20T00:00:00Z",
			})).toBe(false);

			for (let i = 2; i <= 17; i += 1) {
				applyLiveChatDelta(client, {
					sessionId: `bg-${i}`, conversationId: `c-bg-${i}`, branchId: "b1", turnId: "t1", messageId: `a-bg-${i}`,
					sequence: 2, revision: 0, delta: `bg-chunk-${i}`, streaming: true, createdAt: "2026-12-20T00:00:00Z",
				});
			}

			resolveNext("pending-1", pendingWire("pending-1"));
			const landedPending = await pendingFetch;
			expect(landedPending.pages[0].items.map((item) => item.id)).toEqual(["m1", "a-pending-1"]);
			expect(landedPending.pages[0].items[1]).toMatchObject({ id: "a-pending-1", revision: 0, text: "Pending first", streaming: true });
			expect(getMock).toHaveBeenCalledTimes(1);

			const evictedBgFetch = client.fetchInfiniteQuery(conversationQueryOptions("bg-2"));
			resolveNext("bg-2", pendingWire("bg-2"));
			const evictedBg = await evictedBgFetch;
			expect(evictedBg.pages[0].items.map((item) => item.id)).toEqual(["m1"]);

			client.clear();
			clearLiveChatDeltas(client);
			getMock.mockClear();
			resolvers.clear();

			const simultaneousFetches = new Map<string, Promise<InfiniteData<ConversationSnapshot>>>();
			for (let i = 1; i <= 17; i += 1) {
				const sid = `sim-${i}`;
				simultaneousFetches.set(sid, client.fetchInfiniteQuery(conversationQueryOptions(sid)));
			}
			for (let i = 1; i <= 17; i += 1) {
				const sid = `sim-${i}`;
				applyLiveChatDelta(client, {
					sessionId: sid, conversationId: `c-${sid}`, branchId: "b1", turnId: "t1", messageId: `a-${sid}`,
					sequence: 2, revision: 0, delta: `sim-chunk-${i}`, streaming: true, createdAt: "2026-12-20T00:00:01Z",
				});
			}

			resolveNext("sim-1", pendingWire("sim-1"));
			await vi.waitFor(() => {
				expect(resolvers.get("sim-1")?.length).toBe(1);
			});
			resolveNext("sim-1", pendingWire("sim-1", {
				latestSequence: 2,
				messages: [
					wireMessage("m1", "t1", 1, "hi"),
					{ kind: "message", id: "a-sim-1", turnId: "t1", sequence: 2, revision: 0, role: "assistant", origin: "provider", text: "sim-chunk-1", streaming: true, createdAt: "2026-12-20T00:00:01Z" },
				],
			}));
			const recoveredSim1 = await simultaneousFetches.get("sim-1")!;
			expect(recoveredSim1.pages[0].items.map((item) => item.id)).toEqual(["m1", "a-sim-1"]);
			expect(recoveredSim1.pages[0].items[1]).toMatchObject({ id: "a-sim-1", revision: 0, text: "sim-chunk-1", streaming: true });

			for (let i = 2; i <= 17; i += 1) {
				const sid = `sim-${i}`;
				resolveNext(sid, pendingWire(sid));
			}
			const keptSim17 = await simultaneousFetches.get("sim-17")!;
			expect(keptSim17.pages[0].items.map((item) => item.id)).toEqual(["m1", "a-sim-17"]);
			expect(keptSim17.pages[0].items[1]).toMatchObject({ id: "a-sim-17", revision: 0, text: "sim-chunk-17", streaming: true });
			await Promise.all(simultaneousFetches.values());
		} finally {
			for (const list of resolvers.values()) {
				while (list.length > 0) {
					list.shift()?.(pendingWire("cleanup"));
				}
			}
			client.clear();
			clearLiveChatDeltas(client);
		}
	});

	it("preserves consecutive live deltas across an in-flight fetchNextPage without extra refetches", async () => {
		const baseLive = page(
			[turn("t1", "completed"), turn("t2", "running")],
			[
				message("m1", "t1", 1),
				tool("a1", "t1", 2),
				message("r1", "t1", 3),
				message("m2", "t2", 4),
				{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 0, role: "assistant", origin: "provider", text: "Hel", streaming: true, createdAt: "2026-12-20T00:00:00Z" },
			],
			{ hasMoreBefore: true, oldestSequence: 1, latestSequence: 5, activeBranchId: "b1" },
		);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [baseLive], pageParams: [undefined] });
		const observedR2Texts: string[] = [];
		const observer = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s1"), enabled: true });
		let unsub: (() => void) | undefined = observer.subscribe((result) => {
			const r2 = result.data?.pages[0]?.items.find((item) => item.id === "r2");
			if (r2 && r2.kind === "message") observedR2Texts.push(r2.text);
		});
		let resolveOlder!: (value: unknown) => void;
		getMock.mockReturnValueOnce(new Promise((done) => { resolveOlder = done; }));
		try {
			const nextPagePromise = observer.fetchNextPage();

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
				sequence: 5, revision: 1, delta: "lo", streaming: true, createdAt: "2026-12-20T00:00:00Z",
			})).toBe(false);
			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
				sequence: 5, revision: 2, delta: " world", streaming: true, createdAt: "2026-12-20T00:00:00Z",
			})).toBe(false);
			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r3",
				sequence: 6, revision: 0, delta: "Next", streaming: true, createdAt: "2026-12-20T00:00:01Z",
			})).toBe(false);
			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r3",
				sequence: 6, revision: 1, delta: " chunk", streaming: true, createdAt: "2026-12-20T00:00:01Z",
			})).toBe(false);

			for (let i = 2; i <= 17; i += 1) {
				applyLiveChatDelta(client, {
					sessionId: `idle-bg-${i}`, conversationId: `c-idle-${i}`, branchId: "b1", turnId: "t1", messageId: `a-idle-${i}`,
					sequence: 2, revision: 0, delta: `bg-${i}`, streaming: true, createdAt: "2026-12-20T00:00:01Z",
				});
			}

			resolveOlder(wire({
				oldestSequence: 0,
				latestSequence: 0,
				hasMoreBefore: true,
				activeBranchId: "b1",
				turns: [wireTurn("t0", "completed")],
				messages: [wireMessage("m0", "t0", 0)],
			}));
			await nextPagePromise;

			expect(getMock).toHaveBeenCalledTimes(1);
			expect(cached()?.pages).toHaveLength(2);
			expect(cached()?.pages[1].items.map((item) => item.id)).toEqual(["m0"]);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2", revision: 2, text: "Hello world", streaming: true,
			});
			expect(cached()?.pages[0].items.find((item) => item.id === "r3")).toMatchObject({
				id: "r3", sequence: 6, revision: 1, text: "Next chunk", streaming: true,
			});
			expect(observedR2Texts.filter((text, index) => index === 0 || text !== observedR2Texts[index - 1])).toEqual([
				"Hel", "Hello", "Hello world",
			]);

			getMock.mockResolvedValueOnce(wire({
				afterSequence: 3,
				oldestSequence: 4,
				latestSequence: 5,
				activeBranchId: "b1",
				turns: [wireTurn("t2", "running")],
				messages: [
					wireMessage("m2", "t2", 4),
					{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 1, role: "assistant", origin: "provider", text: "Hello", streaming: true, createdAt: "2026-12-20T00:00:00Z" },
				],
			}));
			await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(true);
			expect(getMock).toHaveBeenCalledTimes(2);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2", revision: 2, text: "Hello world", streaming: true,
			});
			expect(cached()?.pages[0].items.find((item) => item.id === "r3")).toMatchObject({
				id: "r3", sequence: 6, revision: 1, text: "Next chunk", streaming: true,
			});

			let resolveSecondOlder!: (value: unknown) => void;
			getMock.mockReturnValueOnce(new Promise((done) => { resolveSecondOlder = done; }));
			const secondOlderPromise = observer.fetchNextPage();
			unsub();
			unsub = undefined;
			await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);

			resolveSecondOlder(wire({
				oldestSequence: -1,
				latestSequence: -1,
				hasMoreBefore: false,
				activeBranchId: "b1",
				turns: [wireTurn("t-1", "completed")],
				messages: [wireMessage("m-1", "t-1", -1)],
			}));
			await secondOlderPromise;
			expect(client.getQueryState(key)?.isInvalidated).toBe(true);
			expect(cached()?.pages).toHaveLength(3);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2", revision: 2, text: "Hello world", streaming: true,
			});
		} finally {
			unsub?.();
			client.clear();
			clearLiveChatDeltas(client);
		}
	});

	it("recovers via tail catch-up without regressing text when liveDeltaOverlays evicts a session during fetchNextPage", async () => {
		const baseLive = page(
			[turn("t1", "completed"), turn("t2", "running")],
			[
				message("m1", "t1", 1),
				tool("a1", "t1", 2),
				message("r1", "t1", 3),
				message("m2", "t2", 4),
				{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 0, role: "assistant", origin: "provider", text: "Hel", streaming: true, createdAt: "2026-12-20T00:00:00Z" },
			],
			{ hasMoreBefore: true, oldestSequence: 1, latestSequence: 5, activeBranchId: "b1" },
		);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [baseLive], pageParams: [undefined] });
		const observedR2Texts: string[] = [];
		const observer = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s1"), enabled: true });
		const unsub = observer.subscribe((result) => {
			const r2 = result.data?.pages[0]?.items.find((item) => item.id === "r2");
			if (r2 && r2.kind === "message") observedR2Texts.push(r2.text);
		});
		const resolvers = new Map<string, Array<{ query: Record<string, unknown>; resolve: (value: unknown) => void }>>();
		const enqueueDeferred = (sessionId: string, query: Record<string, unknown>) => new Promise((resolve) => {
			const list = resolvers.get(sessionId) ?? [];
			list.push({ query, resolve });
			resolvers.set(sessionId, list);
		});
		const resolveNext = (sessionId: string, value: unknown) => {
			const next = resolvers.get(sessionId)?.shift();
			if (!next) throw new Error(`no pending fetch for ${sessionId}`);
			next.resolve(value);
			return next.query;
		};
		const pendingWire = (sessionId: string) => wire({
			conversationId: `c-${sessionId}`,
			sessionId,
			latestSequence: 1,
			oldestSequence: 1,
			turns: [wireTurn("t1", "running")],
			messages: [wireMessage("m1", "t1", 1, "hi")],
		});
		getMock.mockImplementation((_path: string, opts: { params?: { path?: { sessionId?: string }; query?: Record<string, unknown> } }) =>
			enqueueDeferred(opts.params?.path?.sessionId ?? "", opts.params?.query ?? {}));

		const simultaneousFetches = new Map<string, Promise<InfiniteData<ConversationSnapshot>>>();
		try {
			const nextPagePromise = observer.fetchNextPage();
			for (let i = 2; i <= 17; i += 1) {
				const sid = `sim-older-${i}`;
				simultaneousFetches.set(sid, client.fetchInfiniteQuery(conversationQueryOptions(sid)));
			}

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
				sequence: 5, revision: 1, delta: "lo", streaming: true, createdAt: "2026-12-20T00:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2", revision: 1, text: "Hello", streaming: true,
			});

			for (let i = 2; i <= 17; i += 1) {
				const sid = `sim-older-${i}`;
				applyLiveChatDelta(client, {
					sessionId: sid, conversationId: `c-${sid}`, branchId: "b1", turnId: "t1", messageId: `a-${sid}`,
					sequence: 2, revision: 0, delta: `chunk-${i}`, streaming: true, createdAt: "2026-12-20T00:00:01Z",
				});
			}

			const olderQuery = resolveNext("s1", wire({
				oldestSequence: 0,
				latestSequence: 0,
				hasMoreBefore: false,
				activeBranchId: "b1",
				turns: [wireTurn("t0", "completed")],
				messages: [wireMessage("m0", "t0", 0)],
			}));
			expect(olderQuery).toMatchObject({ beforeSequence: 1 });
			await nextPagePromise;

			expect(cached()?.pages).toHaveLength(2);
			expect(cached()?.pages[1].items.map((item) => item.id)).toEqual(["m0"]);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2", revision: 1, text: "Hello", streaming: true,
			});
			expect(observedR2Texts.filter((text, index) => index === 0 || text !== observedR2Texts[index - 1])).toEqual([
				"Hel", "Hello",
			]);

			await vi.waitFor(() => {
				expect(resolvers.get("s1")?.length).toBe(1);
			});
			const catchUpQuery = resolveNext("s1", wire({
				afterSequence: 3,
				oldestSequence: 4,
				latestSequence: 5,
				activeBranchId: "b1",
				turns: [wireTurn("t2", "running")],
				messages: [
					wireMessage("m2", "t2", 4),
					{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 2, role: "assistant", origin: "provider", text: "Hello world", streaming: true, createdAt: "2026-12-20T00:00:00Z" },
				],
			}));
			expect(catchUpQuery).toMatchObject({ afterSequence: 3 });

			await vi.waitFor(() => {
				expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
					id: "r2", revision: 2, text: "Hello world", streaming: true,
				});
			});
			expect(cached()?.pages).toHaveLength(2);
			expect(cached()?.pages[1].items.map((item) => item.id)).toEqual(["m0"]);
			expect(observedR2Texts.filter((text, index) => index === 0 || text !== observedR2Texts[index - 1])).toEqual([
				"Hel", "Hello", "Hello world",
			]);

			for (let i = 2; i <= 17; i += 1) {
				const sid = `sim-older-${i}`;
				resolveNext(sid, pendingWire(sid));
			}
			await Promise.all(simultaneousFetches.values());
		} finally {
			unsub();
			for (const list of resolvers.values()) {
				while (list.length > 0) {
					list.shift()?.resolve(pendingWire("cleanup"));
				}
			}
			await Promise.allSettled(simultaneousFetches.values());
			client.clear();
			clearLiveChatDeltas(client);
		}
	});

	it("preserves durable tail text and queues post-fetch catch-up when a second fetchNextPage overlaps recovery after overlay expiry", async () => {
		const baseLive = page(
			[turn("t1", "completed"), turn("t2", "running")],
			[
				message("m1", "t1", 1),
				tool("a1", "t1", 2),
				message("r1", "t1", 3),
				message("m2", "t2", 4),
				{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 0, role: "assistant", origin: "provider", text: "Hel", streaming: true, createdAt: "2026-12-20T00:00:00Z" },
			],
			{ hasMoreBefore: true, oldestSequence: 1, latestSequence: 5, activeBranchId: "b1" },
		);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [baseLive], pageParams: [undefined] });
		const observedR2Texts: string[] = [];
		const observer = new InfiniteQueryObserver(client, { ...conversationQueryOptions("s1"), enabled: true });
		const unsub = observer.subscribe((result) => {
			const r2 = result.data?.pages[0]?.items.find((item) => item.id === "r2");
			if (r2 && r2.kind === "message") observedR2Texts.push(r2.text);
		});
		const pending: Array<{ query: Record<string, unknown>; resolve: (value: unknown) => void }> = [];
		getMock.mockImplementation((_path: string, opts: { params?: { query?: Record<string, unknown> } }) => new Promise((resolve) => {
			pending.push({ query: opts.params?.query ?? {}, resolve });
		}));
		const takeMatching = (predicate: (query: Record<string, unknown>) => boolean) => {
			const idx = pending.findIndex((entry) => predicate(entry.query));
			if (idx < 0) throw new Error("expected pending request");
			return pending.splice(idx, 1)[0]!;
		};
		let nowMs = Date.parse("2026-12-20T00:00:00Z");
		const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
		try {
			const firstOlderPromise = observer.fetchNextPage();
			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
				sequence: 5, revision: 1, delta: "lo", streaming: true, createdAt: "2026-12-20T00:00:00Z",
			})).toBe(false);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2", revision: 1, text: "Hello", streaming: true,
			});

			nowMs += 16_000;
			takeMatching((q) => q.beforeSequence === 1).resolve(wire({
				oldestSequence: 0,
				latestSequence: 0,
				hasMoreBefore: true,
				activeBranchId: "b1",
				turns: [wireTurn("t0", "completed")],
				messages: [wireMessage("m0", "t0", 0)],
			}));
			await firstOlderPromise;

			expect(cached()?.pages).toHaveLength(2);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2", revision: 1, text: "Hello", streaming: true,
			});

			await vi.waitFor(() => {
				expect(pending.some((entry) => entry.query.afterSequence === 3)).toBe(true);
			});

			const secondOlderPromise = observer.fetchNextPage();
			await vi.waitFor(() => {
				expect(pending.some((entry) => entry.query.beforeSequence === 0)).toBe(true);
			});

			expect(applyLiveChatDelta(client, {
				sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
				sequence: 5, revision: 2, delta: " world", streaming: true, createdAt: "2026-12-20T00:00:16Z",
			})).toBe(false);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2", revision: 2, text: "Hello world", streaming: true,
			});

			takeMatching((q) => q.afterSequence === 3).resolve(wire({
				afterSequence: 3,
				oldestSequence: 4,
				latestSequence: 5,
				activeBranchId: "b1",
				turns: [wireTurn("t2", "running")],
				messages: [
					wireMessage("m2", "t2", 4),
					{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 2, role: "assistant", origin: "provider", text: "Hello world", streaming: true, createdAt: "2026-12-20T00:00:00Z" },
				],
			}));
			await Promise.resolve();
			await Promise.resolve();

			expect(pending.some((entry) => entry.query.afterSequence === 3)).toBe(false);
			expect(client.getQueryState(key)?.isInvalidated).toBe(false);

			takeMatching((q) => q.beforeSequence === 0).resolve(wire({
				oldestSequence: -1,
				latestSequence: -1,
				hasMoreBefore: false,
				activeBranchId: "b1",
				turns: [wireTurn("t-1", "completed")],
				messages: [wireMessage("m-1", "t-1", -1)],
			}));
			await secondOlderPromise;

			expect(cached()?.pages).toHaveLength(3);
			expect(cached()?.pages[2].items.map((item) => item.id)).toEqual(["m-1"]);
			expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
				id: "r2", revision: 2, text: "Hello world", streaming: true,
			});
			expect(observedR2Texts.filter((text, index) => index === 0 || text !== observedR2Texts[index - 1])).toEqual([
				"Hel", "Hello", "Hello world",
			]);

			await vi.waitFor(() => {
				expect(pending.some((entry) => entry.query.afterSequence === 3)).toBe(true);
			});
			takeMatching((q) => q.afterSequence === 3).resolve(wire({
				afterSequence: 3,
				oldestSequence: 4,
				latestSequence: 5,
				activeBranchId: "b1",
				turns: [wireTurn("t2", "running")],
				messages: [
					wireMessage("m2", "t2", 4),
					{ kind: "message", id: "r2", turnId: "t2", sequence: 5, revision: 3, role: "assistant", origin: "provider", text: "Hello world!", streaming: true, createdAt: "2026-12-20T00:00:00Z" },
				],
			}));

			await vi.waitFor(() => {
				expect(cached()?.pages[0].items.find((item) => item.id === "r2")).toMatchObject({
					id: "r2", revision: 3, text: "Hello world!", streaming: true,
				});
			});
			expect(cached()?.pages).toHaveLength(3);
			expect(client.getQueryState(key)?.isInvalidated).toBe(false);
			expect(pending).toHaveLength(0);
			expect(observedR2Texts.filter((text, index) => index === 0 || text !== observedR2Texts[index - 1])).toEqual([
				"Hel", "Hello", "Hello world", "Hello world!",
			]);
		} finally {
			unsub();
			nowSpy.mockRestore();
			while (pending.length > 0) {
				pending.shift()?.resolve(wire({ oldestSequence: -2, latestSequence: -2, hasMoreBefore: false }));
			}
			client.clear();
			clearLiveChatDeltas(client);
		}
	});
});

describe("seedDelegatedConversation", () => {
	it("seeds frame-1 user message as invalidated with updatedAt 0 and replaces cleanly on durable refresh", async () => {
		getMock.mockReset();
		const client = new QueryClient();
		const key = conversationQueryKey("s-new");

		seedDelegatedConversation(client, "s-new", {
			harness: "claude-code",
			text: "Fix Turn 1 mount",
			clientMessageId: "cid-1",
			createdAt: "2026-12-20T00:00:00Z",
			settings: { model: "sonnet", approvalMode: "auto" },
		});

		const state = client.getQueryState<InfiniteData<ConversationSnapshot>>(key);
		expect(state?.dataUpdatedAt).toBe(0);
		expect(state?.isInvalidated).toBe(true);
		const seeded = state?.data?.pages[0];
		expect(isSeededConversationSnapshot(seeded)).toBe(true);
		expect(seeded?.sessionId).toBe("s-new");
		expect(seeded?.controller.state).toBe("connecting");
		expect(seeded?.items).toEqual([
			expect.objectContaining({
				kind: "message",
				role: "user",
				origin: "human",
				text: "Fix Turn 1 mount",
				clientMessageId: "cid-1",
			}),
		]);

		seedDelegatedConversation(client, "s-new", { harness: "codex", text: "Other" });
		expect(client.getQueryData<InfiniteData<ConversationSnapshot>>(key)?.pages[0].harness).toBe("claude-code");

		getMock.mockResolvedValueOnce(wire({
			conversationId: "conv-durable",
			sessionId: "s-new",
			harness: "claude-code",
			controller: "busy",
			latestSequence: 2,
			oldestSequence: 1,
			activeBranchId: "b-real",
			settings: { model: "sonnet", approvalMode: "auto" },
			turns: [wireTurn("t-real", "running")],
			messages: [
				wireMessage("m-real", "t-real", 1, "Fix Turn 1 mount"),
				{ kind: "message", id: "a-real", turnId: "t-real", sequence: 2, revision: 1, role: "assistant", origin: "agent", text: "Working on it", streaming: true, createdAt: "" },
			],
		}));
		refreshLocalConversationOnce(client, "s-new");
		await vi.waitFor(() => expect(isLocalConversationRefreshing(client, "s-new")).toBe(false));

		const durable = client.getQueryData<InfiniteData<ConversationSnapshot>>(key)?.pages[0];
		expect(isSeededConversationSnapshot(durable)).toBe(false);
		expect(durable?.conversationId).toBe("conv-durable");
		expect(durable?.activeBranchId).toBe("b-real");
		expect(durable?.controller.state).toBe("busy");
		expect(durable?.items.map((item) => item.id)).toEqual(["m-real", "a-real"]);
	});
});
