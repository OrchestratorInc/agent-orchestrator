import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationItem, ConversationSnapshot, ConversationTurn } from "../types/conversation";

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock("../lib/host-clients", () => ({ baseUrlForHost: () => undefined, clientForSessionHost: () => ({ GET: getMock }) }));

import { conversationQueryKey, fetchActivityOutput, isLocalConversationRefreshing, isSeededConversationSnapshot, refreshLocalConversationOnce, refreshLocalConversationTail, seedDelegatedConversation } from "./useConversation";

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
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [{ ...live, settings: { model: "picked" } } as ConversationSnapshot, older], pageParams: [undefined, 1] });
		const pick = client.getMutationCache().build(client, { mutationKey: ["conversation-settings"], mutationFn: () => new Promise<never>(() => {}) });
		void pick.execute({ targetSessionId: "s1", settings: { model: "picked" } });
		getMock.mockResolvedValueOnce(wire({ settings: { model: "saved" }, afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4), wireMessage("r2", "t2", 6, "partial and more")] }));
		await expect(refreshLocalConversationTail(client, "s1")).resolves.toBe(true);
		const livePage = cached()!.pages[0];
		expect(livePage.settings).toEqual({ model: "picked" });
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
