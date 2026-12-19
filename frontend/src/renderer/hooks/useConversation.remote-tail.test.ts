import { QueryClient, QueryClientProvider, type InfiniteData } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationItem, ConversationSnapshot, ConversationTurn } from "../types/conversation";

const { getMock, postMock, baseUrlMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn(), baseUrlMock: vi.fn() }));
vi.mock("../lib/host-clients", () => ({ baseUrlForHost: baseUrlMock, clientForSessionHost: () => ({ GET: getMock, POST: postMock }) }));

import { conversationQueryKey, forgetRemoteConversationRereads, mergeRemoteConversationTail, refreshRemoteConversation, remoteConversationFloor, useConversationCommands } from "./useConversation";

const turn = (id: string, state: ConversationTurn["state"], extra: Partial<ConversationTurn> = {}): ConversationTurn =>
	({ id, state, requestedAt: `2026-11-03T00:00:0${id.slice(-1)}Z`, ...extra });
const message = (id: string, turnId: string, sequence: number, text = id): ConversationItem =>
	({ kind: "message", id, turnId, sequence, revision: 1, role: "user", origin: "human", text, content: [], createdAt: "" }) as unknown as ConversationItem;
const tool = (id: string, turnId: string, sequence: number, status = "completed"): ConversationItem =>
	({ kind: "activity", id, turnId, sequence, revision: 1, activityKind: "command", status, summary: id, createdAt: "" }) as unknown as ConversationItem;
const plan = (id: string, turnId: string, sequence: number, spansTurns = true): ConversationItem =>
	({ kind: "activity", id, turnId, sequence, revision: 1, activityKind: "plan", status: "completed", summary: id, createdAt: "", detail: { spansTurns } }) as ConversationItem;
const page = (turns: ConversationTurn[], items: ConversationItem[], extra: Partial<ConversationSnapshot> = {}): ConversationSnapshot =>
	({
		conversationId: "c1", sessionId: "s1", harness: "codex", mode: "chat", controller: { state: "busy" },
		turns, items, latestSequence: Math.max(0, ...items.map((item) => item.sequence)),
		oldestSequence: items[0]?.sequence ?? 1, hasMoreBefore: false, settings: {}, activeBranchId: "b1", nativeForkAvailableAfterSequence: 0, ...extra,
	}) as ConversationSnapshot;

// t1 settled at 1-3; t2 running at 4-6 with a running tool at 5.
const prior = page(
	[turn("t1", "completed"), turn("t2", "running")],
	[message("m1", "t1", 1), tool("a1", "t1", 2), message("r1", "t1", 3), message("m2", "t2", 4), tool("a2", "t2", 5, "running"), message("r2", "t2", 6, "partial")],
	{ hasMoreBefore: true, oldestSequence: 1 },
);

describe("remote conversation tail", () => {
	it("puts the floor under the newest turn, open turns and unsettled activities", () => {
		expect(remoteConversationFloor(prior)).toBe(3);
		const idle = page([turn("t1", "completed"), turn("t2", "completed")], [message("m1", "t1", 1), tool("x", "t1", 2, "running"), message("m2", "t2", 3)]);
		expect(remoteConversationFloor(idle)).toBe(1);
		expect(remoteConversationFloor(page([], []))).toBe(0);
	});

	it("protects the newest turn with rows when a later turn shows none", () => {
		// An undone or cancelled turn stays last in turns with its rows hidden.
		const undone = page(
			[turn("t1", "completed"), turn("t2", "completed"), turn("t3", "completed", { rolledBack: true })],
			[message("m1", "t1", 1), message("m2", "t2", 2), message("r2", "t2", 3)],
		);
		expect(remoteConversationFloor(undone)).toBe(1);
		// A second undo from another client allocates no sequence, so its tail is empty.
		const tail = page(undone.turns.slice(2), [], { latestSequence: 3, oldestSequence: 2 });
		expect(mergeRemoteConversationTail(undone, tail, 1)).toBeUndefined();
		const reported = page([{ ...undone.turns[1], rolledBack: true }], [], { latestSequence: 3, oldestSequence: 2 });
		expect(mergeRemoteConversationTail(undone, reported, 1)).toBeUndefined();
	});

	it("replaces the rows above the floor and keeps the rows below it", () => {
		const tail = page([turn("t2", "running")], [message("m2", "t2", 4), tool("a2", "t2", 5, "completed"), message("r2", "t2", 6, "partial and more"), tool("a3", "t2", 7)], { controller: { state: "busy" }, oldestSequence: 4 });
		const merged = mergeRemoteConversationTail(prior, tail, 3)!;
		expect(merged.items.map((item) => item.id)).toEqual(["m1", "a1", "r1", "m2", "a2", "r2", "a3"]);
		expect(merged.items.find((item) => item.id === "r2")).toMatchObject({ text: "partial and more" });
		expect(merged.turns.map((entry) => entry.id)).toEqual(["t1", "t2"]);
		// The cursor for older pages stays where the live page had it.
		expect(merged).toMatchObject({ oldestSequence: 1, hasMoreBefore: true, latestSequence: 7 });
	});

	it("merges a tail when a turn above the floor settles or a new turn starts", () => {
		const settled = page([turn("t2", "completed")], [message("m2", "t2", 4), tool("a2", "t2", 5, "completed"), message("r2", "t2", 6, "done")], { controller: { state: "ready" }, oldestSequence: 4 });
		const mergedSettled = mergeRemoteConversationTail(prior, settled, 3)!;
		expect(mergedSettled.controller.state).toBe("ready");
		expect(mergedSettled.turns.map((entry) => `${entry.id}:${entry.state}`)).toEqual(["t1:completed", "t2:completed"]);
		expect(mergedSettled.items.find((item) => item.id === "r2")).toMatchObject({ text: "done" });

		const started = page([turn("t2", "completed"), turn("t3", "queued")], [message("m2", "t2", 4), message("r2", "t2", 6, "done"), message("m3", "t3", 7)], { oldestSequence: 4 });
		const mergedStarted = mergeRemoteConversationTail(prior, started, 3)!;
		expect(mergedStarted.turns.map((entry) => `${entry.id}:${entry.state}`)).toEqual(["t1:completed", "t2:completed", "t3:queued"]);
		expect(mergedStarted.items.map((item) => item.id)).toEqual(["m1", "a1", "r1", "m2", "r2", "m3"]);
	});

	it("refuses a tail when history was taken back, a kept turn changed, the branch moved or rows are missing", () => {
		const keptChanged = page([turn("t1", "failed"), turn("t2", "running")], [message("m2", "t2", 4), message("r2", "t2", 6)]);
		expect(mergeRemoteConversationTail(prior, keptChanged, 3)).toBeUndefined();
		const undone = page([turn("t2", "running", { rolledBack: true })], [], { latestSequence: 6 });
		expect(mergeRemoteConversationTail(prior, undone, 3)).toBeUndefined();
		expect(mergeRemoteConversationTail(prior, page([turn("t2", "running")], [], { activeBranchId: "b2", latestSequence: 6 }), 3)).toBeUndefined();
		expect(mergeRemoteConversationTail(prior, page([turn("t2", "running")], [], { hasMoreBefore: true, latestSequence: 6 }), 3)).toBeUndefined();
	});

	it("refuses a tail that brings a new copy of a list kept across turns", () => {
		// The daemon marks t1's copy superseded, and that row is below the floor.
		const listed = page([turn("t1", "completed"), turn("t2", "running")], [message("m1", "t1", 1), plan("p1", "t1", 2), message("m2", "t2", 3)]);
		const floor = remoteConversationFloor(listed);
		expect(floor).toBe(2);
		const newCopy = page([turn("t2", "running")], [message("m2", "t2", 3), plan("p2", "t2", 4)], { oldestSequence: 3 });
		expect(mergeRemoteConversationTail(listed, newCopy, floor)).toBeUndefined();

		// The whole page now holds that copy, and later revisions rewrite the same row.
		const reread = page(listed.turns, [...listed.items, plan("p2", "t2", 4)]);
		const revised = page([turn("t2", "running")], [message("m2", "t2", 3), plan("p2", "t2", 4), tool("a1", "t2", 5)], { oldestSequence: 3 });
		expect(mergeRemoteConversationTail(reread, revised, floor)?.items.map((item) => item.id)).toEqual(["m1", "p1", "m2", "p2", "a1"]);

		// A list that belongs to one turn supersedes nothing.
		const ownList = page([turn("t2", "running")], [message("m2", "t2", 3), plan("p3", "t2", 4, false)], { oldestSequence: 3 });
		expect(mergeRemoteConversationTail(listed, ownList, floor)?.items.map((item) => item.id)).toEqual(["m1", "p1", "m2", "p3"]);
	});
});

const wire = (snapshot: Partial<Record<string, unknown>>) => ({
	data: { conversationId: "c1", sessionId: "s1", mode: "chat", controller: "busy", latestSequence: 6, activeBranchId: "b1", turns: [], messages: [], activities: [], ...snapshot },
});
const wireTurn = (id: string, state: string) => ({ id, state, requestedAt: `2026-11-03T00:00:0${id.slice(-1)}Z` });
const wireMessage = (id: string, turnId: string, sequence: number, text = id) => ({ kind: "message", id, turnId, sequence, revision: 1, role: "user", origin: "human", text, createdAt: "" });

describe("refreshRemoteConversation", () => {
	let client: QueryClient;
	const key = conversationQueryKey("s1", "box");
	beforeEach(() => {
		getMock.mockReset();
		baseUrlMock.mockReset().mockReturnValue("http://host");
		client = new QueryClient();
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [prior, page([], [])], pageParams: [undefined, 1] });
	});

	it("reports a failed read only from a host that answered", async () => {
		const failed = () => client.getQueryData(["remote-conversation-refresh-error", "box", "s1"]);
		getMock.mockResolvedValue({ error: { code: "UPSTREAM_UNAVAILABLE" } });
		await expect(refreshRemoteConversation(client, "s1", "box")).rejects.toBeTruthy();
		expect(failed()).toBeUndefined();

		getMock.mockResolvedValue({ error: { code: "INTERNAL" } });
		baseUrlMock.mockReturnValue(undefined);
		await expect(refreshRemoteConversation(client, "s1", "box")).rejects.toBeTruthy();
		expect(failed()).toBeUndefined();

		baseUrlMock.mockReturnValue("http://host");
		await expect(refreshRemoteConversation(client, "s1", "box")).rejects.toBeTruthy();
		expect(failed()).toBe(true);
	});

	it("reads only the tail and merges it into the live page", async () => {
		getMock.mockResolvedValueOnce(wire({ afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4), wireMessage("r2", "t2", 6, "more")] }));
		await refreshRemoteConversation(client, "s1", "box");
		expect(getMock).toHaveBeenCalledOnce();
		expect(getMock.mock.calls[0][1].params.query).toEqual({ afterSequence: 3, limit: 30, outputLimit: 512, omitCommandCopies: true, settledThrough: 4, settledDigest: "1-2c1758eba2aef93a" });
		const live = client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!;
		expect(live.pages).toHaveLength(2);
		expect(live.pages[0].items.map((item) => item.id)).toEqual(["m1", "a1", "r1", "m2", "r2"]);
	});

	it("reads the whole live page when the tail cannot be merged", async () => {
		getMock
			.mockResolvedValueOnce(wire({ afterSequence: 3, hasMoreBefore: true, turns: [wireTurn("t2", "completed")], messages: [wireMessage("m2", "t2", 4)] }))
			.mockResolvedValueOnce(wire({ oldestSequence: 4, turns: [wireTurn("t2", "completed")], messages: [wireMessage("m2", "t2", 4)] }));
		await refreshRemoteConversation(client, "s1", "box");
		expect(getMock).toHaveBeenCalledTimes(2);
		expect(getMock.mock.calls[1][1].params.query).toEqual({ beforeSequence: undefined, limit: 30, outputLimit: 512, omitCommandCopies: true });
	});

	it("starts over from the new page when it does not reach the cached one", async () => {
		const newest = { hasMoreBefore: true, oldestSequence: 200, latestSequence: 201, turns: [wireTurn("t9", "completed")], messages: [wireMessage("n1", "t9", 200), wireMessage("n2", "t9", 201)] };
		getMock.mockResolvedValueOnce(wire({ afterSequence: 3, ...newest })).mockResolvedValueOnce(wire(newest));
		await refreshRemoteConversation(client, "s1", "box");
		const data = client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!;
		expect(data.pageParams).toEqual([undefined]);
		expect(data.pages[0].items.map((item) => item.id)).toEqual(["n1", "n2"]);
		expect(data.pages[0]).toMatchObject({ oldestSequence: 200, hasMoreBefore: true });
	});

	it("keeps the rows that slid out of a new page that still reaches the cached one", async () => {
		const newest = { hasMoreBefore: true, oldestSequence: 7, latestSequence: 8, turns: [wireTurn("t3", "completed")], messages: [wireMessage("n1", "t3", 7), wireMessage("n2", "t3", 8)] };
		getMock.mockResolvedValueOnce(wire({ afterSequence: 3, ...newest })).mockResolvedValueOnce(wire(newest));
		await refreshRemoteConversation(client, "s1", "box");
		const data = client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!;
		expect(data.pages).toHaveLength(2);
		expect(data.pages[0].items.map((item) => item.id)).toEqual(["m1", "a1", "r1", "m2", "a2", "r2", "n1", "n2"]);
	});

	// A daemon's startup repair settles running rows stranded on finished turns,
	// which sit in history: an older page the refresh does not reread.
	it("rereads a row an older page still holds as running, and patches it once it settled", async () => {
		const history = page([turn("t0", "failed")], [message("m0", "t0", 1), tool("n0", "t0", 2, "running")]);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [prior, history], pageParams: [undefined, 1] });
		const settledRow = { id: "n0", turnId: "t0", sequence: 2, revision: 2, activityKind: "command", status: "failed", summary: "n0", createdAt: "" };
		getMock
			.mockResolvedValueOnce(wire({ afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4)] }))
			.mockResolvedValueOnce(wire({ oldestSequence: 2, latestSequence: 2, turns: [wireTurn("t0", "failed")], activities: [settledRow] }));
		await refreshRemoteConversation(client, "s1", "box");
		expect(getMock).toHaveBeenCalledTimes(2);
		expect(getMock.mock.calls[1][1].params.query).toEqual({ beforeSequence: 3, afterSequence: 1, limit: 1, outputLimit: 512, omitCommandCopies: true });
		const data = client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!;
		expect(data.pages[1].items.find((item) => item.id === "n0")).toMatchObject({ status: "failed", revision: 2 });
	});

	it("does not put back an older revision another refresh replaced while the row was read", async () => {
		const history = page([turn("t0", "failed")], [message("m0", "t0", 1), tool("n0", "t0", 2, "running")]);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [prior, history], pageParams: [undefined, 1] });
		const staleRead = { id: "n0", turnId: "t0", sequence: 2, revision: 2, activityKind: "command", status: "running", summary: "n0", createdAt: "" };
		getMock
			.mockResolvedValueOnce(wire({ afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4)] }))
			.mockImplementationOnce(async () => {
				// An overlapping refresh commits revision 3 before this read answers with 2.
				client.setQueryData<InfiniteData<ConversationSnapshot>>(key, (current) => current && {
					...current,
					pages: current.pages.map((entry, index) => index === 0 ? entry : { ...entry, items: entry.items.map((item) => item.id === "n0" ? { ...item, status: "failed", revision: 3 } as ConversationItem : item) }),
				});
				return wire({ oldestSequence: 2, latestSequence: 2, turns: [wireTurn("t0", "failed")], activities: [staleRead] });
			});
		await refreshRemoteConversation(client, "s1", "box");
		const data = client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!;
		expect(data.pages[1].items.find((item) => item.id === "n0")).toMatchObject({ status: "failed", revision: 3 });
	});

	it("leaves an older page's running row alone while the host still reports it running", async () => {
		const history = page([turn("t0", "running")], [message("m0", "t0", 1), tool("n0", "t0", 2, "running")]);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [prior, history], pageParams: [undefined, 1] });
		const sameRow = { id: "n0", turnId: "t0", sequence: 2, revision: 1, activityKind: "command", status: "running", summary: "n0", createdAt: "" };
		getMock
			.mockResolvedValueOnce(wire({ afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4)] }))
			.mockResolvedValueOnce(wire({ oldestSequence: 2, latestSequence: 2, turns: [wireTurn("t0", "running")], activities: [sameRow] }));
		await refreshRemoteConversation(client, "s1", "box");
		const data = client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!;
		expect(getMock).toHaveBeenCalledTimes(2);
		expect(data.pages[1]).toEqual(history);
	});

	// A new live page that no longer reaches a running row still carries it, but
	// did not cover it, so its settled status has to be read on its own.
	it("rereads a running row that slid out of a new live page", async () => {
		const newest = { hasMoreBefore: true, oldestSequence: 7, latestSequence: 8, turns: [wireTurn("t3", "completed")], messages: [wireMessage("n1", "t3", 7), wireMessage("n2", "t3", 8)] };
		const settledRow = { id: "a2", turnId: "t2", sequence: 5, revision: 2, activityKind: "command", status: "completed", summary: "a2", createdAt: "" };
		getMock
			.mockResolvedValueOnce(wire({ afterSequence: 3, ...newest }))
			.mockResolvedValueOnce(wire(newest))
			.mockResolvedValueOnce(wire({ oldestSequence: 5, latestSequence: 5, turns: [wireTurn("t2", "completed")], activities: [settledRow] }));
		await refreshRemoteConversation(client, "s1", "box");
		expect(getMock).toHaveBeenCalledTimes(3);
		expect(getMock.mock.calls[2][1].params.query).toEqual({ beforeSequence: 6, afterSequence: 4, limit: 1, outputLimit: 512, omitCommandCopies: true });
		const live = client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!.pages[0];
		expect(live.items.find((item) => item.id === "a2")).toMatchObject({ status: "completed", revision: 2 });
		// The rows the new page brought are left as it returned them.
		expect(live.items.filter((item) => item.sequence >= 7).map((item) => item.id)).toEqual(["n1", "n2"]);
	});

	// A row the host keeps running (an older daemon, an AO action, an old pending
	// approval) must not cost a request on every refresh of a streaming turn.
	describe("a row the host still reports unchanged", () => {
		const runningRow = { id: "n0", turnId: "t0", sequence: 2, revision: 1, activityKind: "command", status: "running", summary: "n0", createdAt: "" };
		const tail = (controller = "busy") => wire({ controller, afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4)] });
		const reread = () => wire({ oldestSequence: 2, latestSequence: 2, turns: [wireTurn("t0", "running")], activities: [runningRow] });
		const rereads = () => getMock.mock.calls.filter((call) => call[1].params.query.limit === 1).length;
		beforeEach(async () => {
			const history = page([turn("t0", "running")], [message("m0", "t0", 1), tool("n0", "t0", 2, "running")]);
			client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [prior, history], pageParams: [undefined, 1] });
			getMock.mockResolvedValueOnce(tail()).mockResolvedValueOnce(reread());
			await refreshRemoteConversation(client, "s1", "box");
			expect(rereads()).toBe(1);
		});

		it("is not reread by the next refresh", async () => {
			getMock.mockResolvedValueOnce(tail());
			await refreshRemoteConversation(client, "s1", "box");
			expect(getMock).toHaveBeenCalledTimes(3);
			expect(rereads()).toBe(1);
		});

		it("is reread once the chat reopens or its host's stream reconnects", async () => {
			forgetRemoteConversationRereads(client, "box");
			getMock.mockResolvedValueOnce(tail()).mockResolvedValueOnce(reread());
			await refreshRemoteConversation(client, "s1", "box");
			expect(rereads()).toBe(2);
		});

		// A daemon settles stranded rows when the chat's controller starts.
		it("is reread when the chat's controller state changes", async () => {
			getMock.mockResolvedValueOnce(tail("ready")).mockResolvedValueOnce(reread());
			await refreshRemoteConversation(client, "s1", "box");
			expect(rereads()).toBe(2);
		});
	});

	it.each([
		["accepted", { error: undefined }],
		["already answered", { error: { code: "CHAT_REQUEST_NOT_PENDING" } }],
	])("keeps an approval closed when a read from before the answer (%s) lands last", async (_, reply) => {
		const approval = { id: "ap", turnId: "t2", sequence: 7, revision: 1, activityKind: "approval", status: "pending", requestId: "acp:1", summary: "rm -rf build", createdAt: "" };
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [page([turn("t2", "running")], [message("m2", "t2", 4), approval as ConversationItem])], pageParams: [undefined] });
		const tailWith = (row: object) => wire({ afterSequence: 3, oldestSequence: 4, latestSequence: 7, turns: [wireTurn("t2", "running")], messages: [wireMessage("m2", "t2", 4)], activities: [row] });
		let answerStale!: (value: unknown) => void;
		getMock.mockReturnValueOnce(new Promise((resolve) => { answerStale = resolve; })).mockResolvedValue(tailWith({ ...approval, revision: 2, status: "resolved", detail: { decision: "allow-once" } }));
		postMock.mockResolvedValue(reply);
		const stale = refreshRemoteConversation(client, "s1", "box");
		const { result } = renderHook(() => useConversationCommands("s1", "box"), {
			wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
		});
		const card = () => client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!.pages[0].items.find((item) => item.id === "ap");

		await act(() => result.current.resolve("acp:1", "allow-once"));
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
		answerStale(tailWith(approval));
		await stale;

		expect(card()).toMatchObject({ status: "resolved" });
	});

	it("uses the answer of a daemon that ignores afterSequence as the live page", async () => {
		getMock.mockResolvedValueOnce(wire({ oldestSequence: 4, turns: [wireTurn("t2", "completed")], messages: [wireMessage("m2", "t2", 4)] }));
		await refreshRemoteConversation(client, "s1", "box");
		expect(getMock).toHaveBeenCalledOnce();
	});

	it("skips applying a fallback page if the cached branch changed while the read was in flight", async () => {
		const branchB = page([turn("t9", "completed")], [message("mb", "t9", 1)], { activeBranchId: "b2" });
		getMock
			.mockResolvedValueOnce(wire({ afterSequence: 3, hasMoreBefore: true, turns: [wireTurn("t2", "completed")], messages: [wireMessage("m2", "t2", 4)] }))
			.mockImplementationOnce(async () => {
				client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [branchB], pageParams: [undefined] });
				return wire({ activeBranchId: "b1", oldestSequence: 1, latestSequence: 6, turns: [wireTurn("t2", "completed")], messages: [wireMessage("m2", "t2", 4)] });
			});
		await refreshRemoteConversation(client, "s1", "box");
		expect(client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!.pages[0].activeBranchId).toBe("b2");
	});
});
