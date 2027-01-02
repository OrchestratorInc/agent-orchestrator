import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationSnapshot } from "../types/conversation";

const { getMock, baseUrlMock } = vi.hoisted(() => ({ getMock: vi.fn(), baseUrlMock: vi.fn() }));
vi.mock("../lib/host-clients", () => ({ baseUrlForHost: baseUrlMock, clientForSessionHost: () => ({ GET: getMock }) }));

import {
	applyConversationRows,
	applyLiveChatDelta,
	clearLiveChatDeltas,
	conversationQueryKey,
	conversationRowsDigest,
	conversationRowsHave,
	patchWireRow,
	remoteConversationFloor,
	toSnapshot,
	type ConversationRowPatch,
	type ConversationRowsFrame,
} from "./useConversation";

// The daemon's digest, computed independently with BigInt.
function referenceFnv(text: string): string {
	let hash = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= BigInt(byte);
		hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
	}
	return hash.toString(16).padStart(16, "0");
}
const referenceDigest = (rows: Array<[id: string, sequence: number, revision: number]>) =>
	`${rows.length}-${referenceFnv(rows.map(([id, sequence, revision]) => `${id}:${sequence}:${revision};`).join(""))}`;

const envelope = {
	conversationId: "c1", sessionId: "s1", mode: "chat", controller: "busy", latestSequence: 16, activeBranchId: "b1",
	nativeForkAvailableAfterSequence: 0, branchedFromEarlierMessage: false, continueTurnId: "", settings: { model: "gpt" }, title: "Fixing the build",
};
const wireTurn = (id: string, state: string, second: number) => ({ id, state, requestedAt: `2026-11-03T00:00:${String(second).padStart(2, "0")}Z` });
const wireMessage = (id: string, turnId: string, sequence: number, text = id, revision = 1) =>
	({ kind: "message", id, turnId, sequence, revision, role: "assistant", origin: "agent", text, createdAt: "" });
const wireTool = (id: string, turnId: string, sequence: number, status = "completed", revision = 1) =>
	({ kind: "activity", id, turnId, sequence, revision, activityKind: "command", status, summary: id, createdAt: "" });
const snapshot = (fields: Record<string, unknown>) => toSnapshot({ ...envelope, messages: [], activities: [], turns: [], hasMoreBefore: false, ...fields } as never);

// History on an older page at 5-6; the live page holds t1 settled at 11-13 and
// t2 running at 14-16 with a running tool at 15, so its floor is 13.
const olderPage = snapshot({ latestSequence: 6, oldestSequence: 5, turns: [wireTurn("t0", "completed", 1)], messages: [wireMessage("m0", "t0", 5)], activities: [wireTool("a0", "t0", 6)] });
const livePage = snapshot({
	oldestSequence: 11, hasMoreBefore: true,
	turns: [wireTurn("t1", "completed", 2), wireTurn("t2", "running", 4)],
	messages: [wireMessage("m1", "t1", 11), wireMessage("r1", "t1", 13), wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial")],
	activities: [wireTool("a1", "t1", 12), wireTool("a2", "t2", 15, "running")],
});

const frame = (fields: Partial<ConversationRowsFrame>): ConversationRowsFrame => ({ v: 1, sessionId: "s1", mode: "rows", ...fields });
// The sync a daemon sends for the held live page: its rows above 13 and every page field.
const sync = (fields: Partial<ConversationRowsFrame> = {}) => frame({
	mode: "sync", from: 13, set: { ...envelope },
	messages: [wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial")] as never,
	activities: [wireTool("a2", "t2", 15, "running")] as never,
	turns: [wireTurn("t2", "running", 4)] as never,
	rowsDigest: referenceDigest([["m2", 14, 1], ["a2", 15, 1], ["r2", 16, 1]]),
	...fields,
});

describe("applyConversationRows", () => {
	let client: QueryClient;
	const key = conversationQueryKey("s1", "box");
	const pages = () => client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!.pages;
	const ids = (page: ConversationSnapshot) => page.items.map((item) => item.id);
	const item = (id: string) => pages().flatMap((page) => page.items).find((candidate) => candidate.id === id);
	const fellBack = () => getMock.mock.calls.length > 0;

	beforeEach(() => {
		getMock.mockReset().mockReturnValue(new Promise(() => undefined));
		baseUrlMock.mockReset().mockReturnValue("http://host");
		client = new QueryClient();
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [livePage, olderPage], pageParams: [undefined, 11] });
	});
	afterEach(() => client.clear());

	it("digests the rows above a floor exactly as the BigInt reference does", () => {
		expect(conversationRowsDigest([livePage, olderPage], 13)).toBe(referenceDigest([["m2", 14, 1], ["a2", 15, 1], ["r2", 16, 1]]));
		expect(conversationRowsDigest([livePage], 100)).toBe(`0-${referenceFnv("")}`);
	});

	it("tells the daemon what a loaded chat holds above its floor", () => {
		expect(remoteConversationFloor(livePage)).toBe(13);
		expect(conversationRowsHave(client, "s1", "box")).toBe(`s1~13~${referenceDigest([["m2", 14, 1], ["a2", 15, 1], ["r2", 16, 1]])}`);
		expect(conversationRowsHave(client, "other", "box")).toBeUndefined();
	});

	it("applies a sync's rows above its floor, keeping every unchanged row and page field", () => {
		const settings = livePage.settings;
		applyConversationRows(client, "box", sync({
			messages: [wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial and more", 2)] as never,
			activities: [wireTool("a2", "t2", 15, "running"), wireTool("a3", "t2", 17, "running")] as never,
			set: { ...envelope, latestSequence: 17 },
			rowsDigest: referenceDigest([["m2", 14, 1], ["a2", 15, 1], ["r2", 16, 2], ["a3", 17, 1]]),
		}));
		const [live, older] = pages();
		expect(ids(live)).toEqual(["m1", "a1", "r1", "m2", "a2", "r2", "a3"]);
		expect(item("r2")).toMatchObject({ text: "partial and more", revision: 2 });
		// Unchanged rows, pages and page fields are the objects already held.
		for (const index of [0, 1, 2, 3, 4]) expect(live.items[index]).toBe(livePage.items[index]);
		expect(older).toBe(olderPage);
		expect(live.settings).toBe(settings);
		expect(live).toMatchObject({ latestSequence: 17, oldestSequence: 11, hasMoreBefore: true, title: "Fixing the build" });
		expect(fellBack()).toBe(false);
	});

	it("drops the rows above a sync's floor that it leaves out, but keeps them when it sends no rows at all", () => {
		applyConversationRows(client, "box", sync({ activities: undefined, messages: undefined, rowsDigest: referenceDigest([["m2", 14, 1], ["a2", 15, 1], ["r2", 16, 1]]) }));
		expect(ids(pages()[0])).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
		expect(fellBack()).toBe(false);

		applyConversationRows(client, "box", sync({ activities: [], rowsDigest: referenceDigest([["m2", 14, 1], ["r2", 16, 1]]) }));
		expect(ids(pages()[0])).toEqual(["m1", "a1", "r1", "m2", "r2"]);
		expect(fellBack()).toBe(false);
	});

	it("appends, updates and removes rows from rows frames, building on the page fields the stream described", () => {
		applyConversationRows(client, "box", sync());
		applyConversationRows(client, "box", frame({ from: 13, messages: [wireMessage("r2", "t2", 16, "partial and more", 2)] as never, activities: [wireTool("a3", "t2", 17, "running")] as never, set: { latestSequence: 17 } }));
		expect(ids(pages()[0])).toEqual(["m1", "a1", "r1", "m2", "a2", "r2", "a3"]);
		expect(item("r2")).toMatchObject({ text: "partial and more" });

		applyConversationRows(client, "box", frame({
			from: 13, activities: [wireTool("a2", "t2", 15, "completed", 2)] as never, removed: { activities: ["a3"] },
			rowsDigest: referenceDigest([["m2", 14, 1], ["a2", 15, 2], ["r2", 16, 2]]),
		}));
		expect(ids(pages()[0])).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
		expect(item("a2")).toMatchObject({ status: "completed", revision: 2 });
		expect(pages()[0]).toMatchObject({ latestSequence: 17, title: "Fixing the build", controller: { state: "busy" } });
		expect(fellBack()).toBe(false);
	});

	it("sets and unsets page fields, such as the controller settling", () => {
		applyConversationRows(client, "box", sync());
		const settings = pages()[0].settings;
		applyConversationRows(client, "box", frame({ from: 13, set: { controller: "ready" }, unset: ["title"] }));
		expect(pages()[0].controller.state).toBe("ready");
		expect(pages()[0].title).toBeUndefined();
		expect(pages()[0].settings).toBe(settings);
		expect(fellBack()).toBe(false);
	});

	it("upserts turns in request order and removes the ones the frame names", () => {
		applyConversationRows(client, "box", sync());
		applyConversationRows(client, "box", frame({ from: 13, turns: [wireTurn("t2", "completed", 4), wireTurn("t3", "queued", 6), wireTurn("tq", "queued", 3)] as never }));
		expect(pages()[0].turns.map((turn) => `${turn.id}:${turn.state}`)).toEqual(["t1:completed", "tq:queued", "t2:completed", "t3:queued"]);
		expect(pages()[0].turns[0]).toBe(livePage.turns[0]);
		applyConversationRows(client, "box", frame({ from: 13, removed: { turns: ["tq"] } }));
		expect(pages()[0].turns.map((turn) => turn.id)).toEqual(["t1", "t2", "t3"]);
	});

	it("patches a row that an older loaded page holds", () => {
		applyConversationRows(client, "box", sync());
		applyConversationRows(client, "box", frame({ from: 13, activities: [wireTool("a0", "t0", 6, "failed", 2)] as never }));
		expect(pages()).toHaveLength(2);
		expect(pages()[1].items.find((candidate) => candidate.id === "a0")).toMatchObject({ status: "failed", revision: 2 });
		expect(ids(pages()[0])).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
	});

	it("puts a whole page in place of every loaded page, and builds later frames on its fields", () => {
		const page = { ...envelope, title: "Rolled back", latestSequence: 12, oldestSequence: 11, hasMoreBefore: true, turns: [wireTurn("t1", "completed", 2)], messages: [wireMessage("m1", "t1", 11)], activities: [wireTool("a1", "t1", 12)] };
		applyConversationRows(client, "box", frame({ mode: "page", reason: "rollback", page: page as never }));
		const data = client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!;
		expect(data.pageParams).toEqual([undefined]);
		expect(data.pages).toHaveLength(1);
		expect(ids(data.pages[0])).toEqual(["m1", "a1"]);
		expect(data.pages[0].items[0]).toBe(livePage.items[0]);
		applyConversationRows(client, "box", frame({ from: 12, set: { controller: "ready" } }));
		expect(pages()[0]).toMatchObject({ title: "Rolled back", controller: { state: "ready" } });
		expect(fellBack()).toBe(false);
	});

	it("records a sync for a chat not loaded yet without writing it, and reads one it cannot build on", () => {
		client.clear();
		applyConversationRows(client, "box", sync());
		expect(client.getQueryData(key)).toBeUndefined();
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [livePage], pageParams: [undefined] });
		applyConversationRows(client, "box", frame({ from: 13, set: { controller: "ready" } }));
		expect(pages()[0]).toMatchObject({ controller: { state: "ready" }, title: "Fixing the build" });
		expect(fellBack()).toBe(false);

		// A rows frame with no page fields to build on (no sync on this client) reads the chat.
		applyConversationRows(new QueryClient(), "box", frame({ from: 13 }));
		expect(fellBack()).toBe(false);
		const fresh = new QueryClient();
		fresh.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [livePage], pageParams: [undefined] });
		applyConversationRows(fresh, "box", frame({ from: 13 }));
		expect(fellBack()).toBe(true);
	});

	it("reads the tail over HTTP after a sync whose floor is above the held page's", () => {
		applyConversationRows(client, "box", sync({ from: 15, messages: [wireMessage("r2", "t2", 16, "partial")] as never, activities: [] as never, rowsDigest: referenceDigest([["r2", 16, 1]]) }));
		expect(ids(pages()[0])).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
		expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/conversation", expect.objectContaining({ params: expect.objectContaining({ query: expect.objectContaining({ afterSequence: 13 }) }) }));
	});

	it("reads a sync for another conversation over HTTP instead of mixing its rows in", () => {
		applyConversationRows(client, "box", sync({ set: { ...envelope, conversationId: "c2" } }));
		expect(pages()[0]).toBe(livePage);
		expect(fellBack()).toBe(true);
	});

	it("warns once and reads the chat when its rows do not match the digest", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			applyConversationRows(client, "box", sync({ rowsDigest: "3-0000000000000000" }));
			expect(warn).toHaveBeenCalledOnce();
			expect(fellBack()).toBe(true);
			applyConversationRows(client, "box", frame({ from: 13, rowsDigest: "9-0000000000000000" }));
			expect(warn).toHaveBeenCalledOnce();
			// A frame without a digest is not checked.
			getMock.mockClear();
			const fresh = new QueryClient();
			fresh.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [livePage], pageParams: [undefined] });
			applyConversationRows(fresh, "box", sync());
			applyConversationRows(fresh, "box", frame({ from: 13, messages: [wireMessage("r2", "t2", 16, "more", 2)] as never }));
			expect(getMock).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	it("builds patched rows on the copies the stream sent, whether or not the chat was loaded", () => {
		client.clear();
		applyConversationRows(client, "box", sync());
		applyConversationRows(client, "box", frame({ from: 13, patches: [{ kind: "message", id: "r2", append: { text: [7, " and more"] }, set: { revision: 2 } }] }));
		expect(client.getQueryData(key)).toBeUndefined();
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [livePage], pageParams: [undefined] });
		applyConversationRows(client, "box", frame({
			from: 13, set: { latestSequence: 17 },
			patches: [
				{ kind: "message", id: "r2", append: { text: [16, " still"] }, set: { revision: 3 } },
				{ kind: "activity", id: "a2", set: { status: "completed", revision: 2 } },
			],
		}));
		expect(item("r2")).toMatchObject({ text: "partial and more still", revision: 3 });
		expect(item("a2")).toMatchObject({ status: "completed", revision: 2 });
		expect(ids(pages()[0])).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
		expect(pages()[0].items[3]).toBe(livePage.items[3]);
		expect(fellBack()).toBe(false);
	});

	it("reads the chat when a patch does not fit the row the stream sent", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			applyConversationRows(client, "box", sync());
			applyConversationRows(client, "box", frame({ from: 13, patches: [{ kind: "message", id: "r2", append: { text: [8, "x"] } }] }));
			expect(item("r2")).toMatchObject({ text: "partial" });
			expect(fellBack()).toBe(true);
			expect(warn).toHaveBeenCalledOnce();
			// A row the daemon no longer follows (at or below the floor) is not patched either.
			getMock.mockClear();
			const fresh = new QueryClient();
			fresh.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [livePage], pageParams: [undefined] });
			applyConversationRows(fresh, "box", sync());
			applyConversationRows(fresh, "box", frame({ from: 14, patches: [{ kind: "message", id: "m2", set: { revision: 2 } }] }));
			expect(fellBack()).toBe(true);
		} finally {
			warn.mockRestore();
		}
	});

	it("patches nested paths on a copy, and refuses paths the row does not have", () => {
		const row = { id: "a", detail: { output: "ab😀", files: [{ path: "x", patch: "+1" }] }, revision: 1 };
		const patched = patchWireRow(row, { kind: "activity", id: "a", append: { "detail.output": [4, "c"], "detail.files.0.patch": [2, "\n+2"] }, set: { revision: 2, "detail.exitCode": 0 } });
		expect(patched).toEqual({ id: "a", detail: { output: "ab😀c", files: [{ path: "x", patch: "+1\n+2" }], exitCode: 0 }, revision: 2 });
		expect(row).toEqual({ id: "a", detail: { output: "ab😀", files: [{ path: "x", patch: "+1" }] }, revision: 1 });
		const misfits: Array<Pick<ConversationRowPatch, "append" | "set">> = [
			{ append: { "detail.output": [3, "c"] } },
			{ append: { "detail.missing": [0, "c"] } },
			{ set: { "detail.files.1.path": "y" } },
			{ set: { "revision.inner": 1 } },
			{ set: { "__proto__.polluted": true } },
		];
		for (const patch of misfits) expect(patchWireRow(row, { kind: "activity", id: "a", ...patch })).toBeUndefined();
	});

	it("reads the chat itself once the daemon stops following it, and builds nothing on the old fields", () => {
		applyConversationRows(client, "box", sync());
		applyConversationRows(client, "box", frame({ mode: "error", code: "CONVERSATION_READ_FAILED" }));
		expect(getMock).toHaveBeenCalledOnce();
	});
});

describe("applyConversationRows for a local chat", () => {
	let client: QueryClient;
	const key = conversationQueryKey("s1");
	const pages = () => client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!.pages;
	const ids = (page: ConversationSnapshot) => page.items.map((item) => item.id);
	// The older page still holds a running tool at 6, below every frame's floor.
	const olderRunning = snapshot({ latestSequence: 6, oldestSequence: 5, turns: [wireTurn("t0", "completed", 1)], messages: [wireMessage("m0", "t0", 5)], activities: [wireTool("a0", "t0", 6, "running")] });

	beforeEach(() => {
		getMock.mockReset().mockReturnValue(new Promise(() => undefined));
		baseUrlMock.mockReset().mockReturnValue(undefined);
		client = new QueryClient();
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [livePage, olderPage], pageParams: [undefined, 11] });
	});
	afterEach(() => client.clear());

	it("names what a loaded local chat holds by the same floor rule as a remote one", () => {
		expect(conversationRowsHave(client, "s1")).toBe(`s1~13~${referenceDigest([["m2", 14, 1], ["a2", 15, 1], ["r2", 16, 1]])}`);
		expect(conversationRowsHave(client, "s1", "box")).toBeUndefined();
	});

	it("applies sync and rows frames to the local chat only, with whole outputs", () => {
		const remoteKey = conversationQueryKey("s1", "box");
		client.setQueryData<InfiniteData<ConversationSnapshot>>(remoteKey, { pages: [livePage], pageParams: [undefined] });
		const refresh = vi.fn();
		applyConversationRows(client, undefined, sync(), refresh);
		const output = "x".repeat(4096);
		applyConversationRows(client, undefined, frame({ from: 13, activities: [{ ...wireTool("a2", "t2", 15, "running", 2), detail: { output } }] as never, set: { latestSequence: 17 } }), refresh);
		expect(ids(pages()[0])).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
		expect(pages()[0].items.find((item) => item.id === "a2")).toMatchObject({ revision: 2, detail: { output } });
		expect(pages()[0].latestSequence).toBe(17);
		expect(pages()[1]).toBe(olderPage);
		expect(client.getQueryData<InfiniteData<ConversationSnapshot>>(remoteKey)!.pages[0]).toBe(livePage);
		expect(refresh).not.toHaveBeenCalled();
		expect(getMock).not.toHaveBeenCalled();
	});

	it("falls back to the refresh it is given, or reloads the chat when given none", async () => {
		const refresh = vi.fn();
		applyConversationRows(client, undefined, sync({ set: { ...envelope, conversationId: "c2" } }), refresh);
		expect(refresh).toHaveBeenCalledOnce();
		applyConversationRows(client, undefined, frame({ mode: "error", code: "CONVERSATION_READ_FAILED" }), refresh);
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(getMock).not.toHaveBeenCalled();

		const invalidate = vi.spyOn(client, "invalidateQueries");
		applyConversationRows(client, undefined, frame({ mode: "error", code: "CONVERSATION_READ_FAILED" }));
		expect(invalidate).toHaveBeenCalledWith({ queryKey: key }, { cancelRefetch: false });
	});

	it("rereads a running row an older page holds, with the page's output cap", async () => {
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [livePage, olderRunning], pageParams: [undefined, 11] });
		getMock.mockResolvedValue({ data: { ...envelope, latestSequence: 6, afterSequence: 5, messages: [], activities: [wireTool("a0", "t0", 6, "completed", 2)], turns: [wireTurn("t0", "completed", 1)] } });
		applyConversationRows(client, undefined, sync(), vi.fn());
		await vi.waitFor(() => expect(pages()[1].items.find((item) => item.id === "a0")).toMatchObject({ status: "completed", revision: 2 }));
		expect(getMock).toHaveBeenCalledOnce();
		expect(getMock.mock.calls[0]![1].params.query).toEqual({ beforeSequence: 7, afterSequence: 5, limit: 1, outputLimit: 512 });
	});

	it("keeps a settings pick on screen while its write is pending", () => {
		applyConversationRows(client, undefined, sync(), vi.fn());
		const picked = { model: "picked" };
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, (current) => current && { ...current, pages: [{ ...current.pages[0]!, settings: picked as never }, ...current.pages.slice(1)] });
		const mutation = client.getMutationCache().build(client, { mutationKey: ["conversation-settings"], mutationFn: () => new Promise(() => undefined) });
		void mutation.execute({ targetSessionId: "s1" });
		applyConversationRows(client, undefined, frame({ from: 13, set: { settings: { model: "gpt" }, controller: "ready" } }), vi.fn());
		expect(pages()[0].settings).toEqual(picked);
		expect(pages()[0].controller.state).toBe("ready");
	});
});

describe("applyConversationRows on a local chat streaming live deltas", () => {
	let client: QueryClient;
	const key = conversationQueryKey("s1");
	const live = () => client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!.pages[0]!;
	const r2 = () => live().items.find((item) => item.id === "r2") as { text: string; revision: number } | undefined;
	const storedHave = `s1~13~${referenceDigest([["m2", 14, 1], ["a2", 15, 1], ["r2", 16, 1]])}`;

	beforeEach(() => {
		client = new QueryClient();
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [livePage, olderPage], pageParams: [undefined, 11] });
		applyLiveChatDelta(client, {
			sessionId: "s1", conversationId: "c1", branchId: "b1", turnId: "t2", messageId: "r2",
			sequence: 16, revision: 2, delta: " more", streaming: true, createdAt: "",
		});
	});
	afterEach(() => {
		clearLiveChatDeltas(client);
		client.clear();
	});

	it("patches the stored rows, keeps the streamed text on screen and reports what the daemon stored", () => {
		expect(r2()).toMatchObject({ text: "partial more", revision: 2 });
		// The daemon digests stored rows; streamed text over them must not count.
		expect(conversationRowsHave(client, "s1")).toBe(storedHave);
		const invalidate = vi.spyOn(client, "invalidateQueries");
		applyConversationRows(client, undefined, sync({ set: { ...envelope, title: "Renamed" } }));
		expect(invalidate).not.toHaveBeenCalled();
		expect(live().title).toBe("Renamed");
		expect(r2()).toMatchObject({ text: "partial more", revision: 2 });
		expect(conversationRowsHave(client, "s1")).toBe(storedHave);
	});

	it("drops the streamed text once the stored row catches up", () => {
		const invalidate = vi.spyOn(client, "invalidateQueries");
		applyConversationRows(client, undefined, sync({
			messages: [wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial more!", 2)] as never,
			rowsDigest: referenceDigest([["m2", 14, 1], ["a2", 15, 1], ["r2", 16, 2]]),
		}));
		expect(invalidate).not.toHaveBeenCalled();
		expect(r2()).toMatchObject({ text: "partial more!", revision: 2 });
		expect(conversationRowsHave(client, "s1")).toBe(`s1~13~${referenceDigest([["m2", 14, 1], ["a2", 15, 1], ["r2", 16, 2]])}`);
	});
});

describe("applyConversationRows against a held history", () => {
	let client: QueryClient;
	const key = conversationQueryKey("s1", "box");
	const pages = () => client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!.pages;
	const fellBack = () => getMock.mock.calls.length > 0;

	beforeEach(() => {
		getMock.mockReset().mockReturnValue(new Promise(() => undefined));
		baseUrlMock.mockReset().mockReturnValue("http://host");
		client = new QueryClient();
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [livePage, olderPage], pageParams: [undefined, 11] });
	});
	afterEach(() => client.clear());

	it("reads the chat when a sync leaves out a turn it holds as open", () => {
		const queued = snapshot({ ...livePage, turns: [wireTurn("t1", "completed", 2), wireTurn("t2", "running", 4), wireTurn("t3", "queued", 5)], messages: [wireMessage("m1", "t1", 11), wireMessage("r1", "t1", 13), wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial")], activities: [wireTool("a1", "t1", 12), wireTool("a2", "t2", 15, "running")] });
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [queued, olderPage], pageParams: [undefined, 11] });
		applyConversationRows(client, "box", sync());
		expect(fellBack()).toBe(true);
	});

	it("keeps the older pages for a page that only adds rows", () => {
		const page = { ...envelope, latestSequence: 17, oldestSequence: 11, hasMoreBefore: true,
			turns: [wireTurn("t1", "completed", 2), wireTurn("t2", "running", 4)],
			messages: [wireMessage("m1", "t1", 11), wireMessage("r1", "t1", 13), wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial"), wireMessage("p2", "t2", 17, "plan")],
			activities: [wireTool("a1", "t1", 12), wireTool("a2", "t2", 15, "running")] };
		applyConversationRows(client, "box", frame({ mode: "page", reason: "plan", page: page as never }));
		expect(pages()).toHaveLength(2);
		expect(pages()[1]).toBe(olderPage);
		expect(pages()[0].items.at(-1)?.id).toBe("p2");
	});

	it("accepts a sync whose floor is above the held one only below the page it was read from", () => {
		const settledBelow = snapshot({ ...livePage, turns: [wireTurn("t1", "completed", 2), wireTurn("t2", "running", 4)], messages: [wireMessage("m1", "t1", 11), wireMessage("r1", "t1", 13), wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial")], activities: [wireTool("a1", "t1", 12), wireTool("a2", "t2", 15)] });
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [settledBelow, olderPage], pageParams: [undefined, 11] });
		const longTurn = sync({ from: 15, messages: [wireMessage("r2", "t2", 16, "partial")] as never, activities: [] as never, rowsDigest: referenceDigest([["r2", 16, 1]]) });
		applyConversationRows(client, "box", longTurn);
		expect(fellBack()).toBe(true);
		getMock.mockClear();
		applyConversationRows(client, "box", { ...longTurn, oldest: 16 });
		expect(fellBack()).toBe(false);
		expect(conversationRowsHave(client, "s1", "box")).toBe(`s1~15~${referenceDigest([["r2", 16, 1]])}`);
	});
});
