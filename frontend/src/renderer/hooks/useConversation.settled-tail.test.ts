import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationItem, ConversationSnapshot, ConversationTurn } from "../types/conversation";

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock("../lib/host-clients", () => ({ baseUrlForHost: () => "http://host", clientForSessionHost: () => ({ GET: getMock }) }));

import {
	conversationQueryKey,
	mergeRemoteConversationTail,
	refreshLocalConversationTail,
	refreshRemoteConversation,
	remoteConversationFloor,
	settledConversationFloor,
	settledConversationRows,
	settledRowsDigest,
} from "./useConversation";

const turn = (id: string, state: ConversationTurn["state"], extra: Partial<ConversationTurn> = {}): ConversationTurn =>
	({ id, state, requestedAt: `2026-11-03T00:00:0${id.slice(-1)}Z`, ...extra });
const message = (id: string, turnId: string, sequence: number, extra: Record<string, unknown> = {}): ConversationItem =>
	({ kind: "message", id, turnId, sequence, revision: 1, role: "user", origin: "human", text: id, content: [], createdAt: "", ...extra }) as unknown as ConversationItem;
const tool = (id: string, turnId: string, sequence: number, status = "completed", revision = 1): ConversationItem =>
	({ kind: "activity", id, turnId, sequence, revision, activityKind: "command", status, summary: id, createdAt: "" }) as unknown as ConversationItem;
const page = (turns: ConversationTurn[], items: ConversationItem[], extra: Partial<ConversationSnapshot> = {}): ConversationSnapshot =>
	({
		conversationId: "c1", sessionId: "s1", harness: "codex", mode: "chat", controller: { state: "busy" },
		turns, items, latestSequence: Math.max(0, ...items.map((item) => item.sequence)),
		oldestSequence: items[0]?.sequence ?? 1, hasMoreBefore: false, settings: {}, activeBranchId: "b1", nativeForkAvailableAfterSequence: 0, ...extra,
	}) as ConversationSnapshot;
const ids = (snapshot: ConversationSnapshot | undefined) => snapshot?.items.map((item) => item.id);

// t1 settled at 1-3. t2 runs at 4-7: its prompt m2 and the finished command a2
// (revision 2) are settled; a3 is still running and r2 still streams. The tail
// floor stays under t2's prompt (3); the rows held settled end just below a3 (5).
const prior = page(
	[turn("t1", "completed"), turn("t2", "running")],
	[
		message("m1", "t1", 1), tool("a1", "t1", 2), message("r1", "t1", 3),
		message("m2", "t2", 4), tool("a2", "t2", 5, "completed", 2), tool("a3", "t2", 6, "running"), message("r2", "t2", 7, { streaming: true, text: "partial" }),
	],
	{ hasMoreBefore: true, oldestSequence: 1 },
);
// id:sequence:revision of m2 and a2, "m2:4:1;a2:5:2;", hashed with 64-bit
// FNV-1a. The daemon's controller test pins the same value.
const SETTLED_DIGEST = "2-27987ef6afad2e29";

describe("settled rows of a tail", () => {
	it("end just below the lowest row that can still change in place", () => {
		expect(remoteConversationFloor(prior)).toBe(3);
		expect(settledConversationFloor(prior)).toBe(5);
		// An approval waiting for an answer can still change, and so can a streaming message.
		const approval = { ...tool("q1", "t2", 5), activityKind: "approval", status: "pending" } as ConversationItem;
		expect(settledConversationFloor(page(prior.turns, [message("m2", "t2", 4), approval, message("r2", "t2", 6)]))).toBe(4);
		expect(settledConversationFloor(page(prior.turns, [message("m2", "t2", 4), message("r2", "t2", 5, { streaming: true })]))).toBe(4);
		// With nothing left to change, every row up to the newest one is settled.
		expect(settledConversationFloor(page([turn("t1", "completed")], [message("m1", "t1", 1), tool("a1", "t1", 2)], { latestSequence: 9 }))).toBe(9);
		expect(settledConversationFloor(page([], []))).toBe(0);
	});

	it("are named by count and the 64-bit FNV-1a hash of each id:sequence:revision", () => {
		expect(settledConversationRows(prior, 3)).toEqual({ through: 5, digest: SETTLED_DIGEST });
		expect(settledRowsDigest(prior, 3, 4)).toBe("1-2c1758eba2aef93a");
		expect(settledRowsDigest(prior, 7, 9)).toBe("0-cbf29ce484222325");
		// A later change to a settled row raises its revision, which changes the digest.
		const revised = { ...prior, items: prior.items.map((item) => item.id === "a2" ? { ...item, revision: 3 } : item) };
		expect(settledRowsDigest(revised, 3, 5)).toBe("2-279b7ef6afaf6400");
		// Nothing is named when no row sits between the floor and the first row that can change.
		expect(settledConversationRows(prior, 5)).toBeUndefined();
		expect(settledConversationRows(page([turn("t2", "running")], [tool("a3", "t2", 6, "running")]), 3)).toBeUndefined();
	});

	it("are kept from the page when the daemon left them out", () => {
		const tail = page([turn("t2", "running")], [tool("a3", "t2", 6, "completed", 2), message("r2", "t2", 7, { revision: 2, streaming: true, text: "partial and more" })], { oldestSequence: 4 });
		const merged = mergeRemoteConversationTail(prior, tail, 3, { through: 5, digest: SETTLED_DIGEST })!;
		expect(ids(merged)).toEqual(["m1", "a1", "r1", "m2", "a2", "a3", "r2"]);
		expect(merged.items.find((item) => item.id === "a2")).toBe(prior.items[4]);
		expect(merged.items.find((item) => item.id === "a3")).toMatchObject({ status: "completed", revision: 2 });
		expect(merged.turns.map((entry) => entry.id)).toEqual(["t1", "t2"]);
		expect(merged).toMatchObject({ oldestSequence: 1, hasMoreBefore: true, latestSequence: 7 });

		// The page no longer holds the rows the daemon matched, so the tail cannot be merged.
		const changed = { ...prior, items: prior.items.map((item) => item.id === "a2" ? { ...item, revision: 3 } : item) };
		expect(mergeRemoteConversationTail(changed, tail, 3, { through: 5, digest: SETTLED_DIGEST })).toBeUndefined();
	});

	it("never stand in for a turn the page holds as open or newest", () => {
		// t2 is open: a tail that does not report it cannot say whether it settled or was undone.
		expect(mergeRemoteConversationTail(prior, page([], [], { latestSequence: 7 }), 3, { through: 5, digest: SETTLED_DIGEST })).toBeUndefined();
		// The newest turn of a settled chat must be reported too.
		const idle = page([turn("t1", "completed"), turn("t2", "completed")], [message("m1", "t1", 1), message("m2", "t2", 2), message("r2", "t2", 3)]);
		expect(remoteConversationFloor(idle)).toBe(1);
		expect(mergeRemoteConversationTail(idle, page([], [], { latestSequence: 3 }), 1, settledConversationRows(idle, 1))).toBeUndefined();
		expect(ids(mergeRemoteConversationTail(idle, page([turn("t2", "completed")], [], { latestSequence: 3 }), 1, settledConversationRows(idle, 1)))).toEqual(["m1", "m2", "r2"]);
	});
});

const wire = (snapshot: Partial<Record<string, unknown>>) => ({
	data: { conversationId: "c1", sessionId: "s1", mode: "chat", controller: "busy", latestSequence: 7, activeBranchId: "b1", turns: [], messages: [], activities: [], ...snapshot },
});
const wireTurn = (id: string, state: string, extra: Record<string, unknown> = {}) => ({ id, state, requestedAt: `2026-11-03T00:00:0${id.slice(-1)}Z`, ...extra });
const wireMessage = (id: string, turnId: string, sequence: number, extra: Record<string, unknown> = {}) =>
	({ kind: "message", id, turnId, sequence, revision: 1, role: "user", origin: "human", text: id, createdAt: "", ...extra });
const wireActivity = (id: string, turnId: string, sequence: number, status = "completed", revision = 1, extra: Record<string, unknown> = {}) =>
	({ kind: "activity", id, turnId, sequence, revision, activityKind: "command", status, summary: id, createdAt: "", ...extra });

// What a daemon answers after a3 finished and r2 streamed on.
const changedRows = {
	activities: [wireActivity("a3", "t2", 6, "completed", 2)],
	messages: [wireMessage("r2", "t2", 7, { revision: 2, streaming: true, text: "partial and more" })],
};
// A daemon that matched the digest leaves out m2 and a2 and says so.
const leftOutTail = (extra: Record<string, unknown> = {}) =>
	wire({ afterSequence: 3, settledThrough: 5, oldestSequence: 4, turns: [wireTurn("t2", "running")], ...changedRows, ...extra });
// An older daemon, or one whose copies differ from the digest, sends every row after the floor.
const wholeTail = (extra: Record<string, unknown> = {}) =>
	wire({
		afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "running")],
		messages: [wireMessage("m2", "t2", 4), ...changedRows.messages],
		activities: [wireActivity("a2", "t2", 5, "completed", 2), ...changedRows.activities],
		...extra,
	});
const livePage = wire({
	oldestSequence: 1, turns: [wireTurn("t1", "completed"), wireTurn("t2", "completed")],
	messages: [wireMessage("m1", "t1", 1), wireMessage("r1", "t1", 3), wireMessage("m2", "t2", 4), wireMessage("r2", "t2", 7, { revision: 3, text: "done" })],
	activities: [wireActivity("a1", "t1", 2), wireActivity("a2", "t2", 5, "completed", 2), wireActivity("a3", "t2", 6, "completed", 2)],
});

type Outcome = "merged" | "full read";
const paths = {
	remote: {
		key: conversationQueryKey("s1", "box"),
		query: { afterSequence: 3, limit: 30, outputLimit: 512, settledThrough: 5, settledDigest: SETTLED_DIGEST },
		async refresh(client: QueryClient): Promise<Outcome> {
			await refreshRemoteConversation(client, "s1", "box");
			return getMock.mock.calls.some((call) => call[1].params.query.afterSequence === undefined) ? "full read" : "merged";
		},
	},
	local: {
		key: conversationQueryKey("s1"),
		query: { afterSequence: 3, limit: 30, settledThrough: 5, settledDigest: SETTLED_DIGEST },
		// The event transport refetches the chat when the local tail answers false.
		async refresh(client: QueryClient): Promise<Outcome> {
			return (await refreshLocalConversationTail(client, "s1")) ? "merged" : "full read";
		},
	},
};

// Each change a settled row below the narrow floor could miss. The daemon still
// reports every turn above the tail floor, so these reach the client as before.
const risks: Array<[string, ReturnType<typeof wire>]> = [
	// A rollback is refused while a turn runs: the turn is stopped, then undone.
	// Its rows are hidden, so the daemon's copies no longer match the digest.
	["the running turn is stopped and undone", wire({ afterSequence: 3, oldestSequence: 4, turns: [wireTurn("t2", "interrupted", { rolledBack: true })] })],
	["the tail no longer reports the running turn", leftOutTail({ turns: [], messages: [], activities: [] })],
	["the history is compacted", leftOutTail({ compactedAt: "2026-11-29T10:00:00Z" })],
	["the branch switches", leftOutTail({ activeBranchId: "b2" })],
	["a new copy of a list kept across turns arrives", leftOutTail({ activities: [...changedRows.activities, wireActivity("p2", "t2", 8, "completed", 1, { activityKind: "plan", detail: { spansTurns: true } })] })],
	// t1 has rows below the floor that the tail neither read nor checked.
	["a turn with rows below the floor changes state", leftOutTail({ turns: [wireTurn("t1", "failed"), wireTurn("t2", "running")] })],
	["the tail leaves out rows other than the ones named", leftOutTail({ settledThrough: 4 })],
	["the tail did not reach its floor", wholeTail({ hasMoreBefore: true })],
];

describe.each(["remote", "local"] as const)("a %s chat's tail refresh", (name) => {
	const path = paths[name];
	let client: QueryClient;
	const live = () => client.getQueryData<InfiniteData<ConversationSnapshot>>(path.key)!.pages[0];
	beforeEach(() => {
		getMock.mockReset();
		client = new QueryClient();
		client.setQueryData<InfiniteData<ConversationSnapshot>>(path.key, { pages: [prior, page([], [])], pageParams: [undefined, 1] });
	});

	it("names the settled rows, and keeps them when the daemon leaves them out", async () => {
		getMock.mockResolvedValueOnce(leftOutTail());
		await expect(path.refresh(client)).resolves.toBe("merged");
		expect(getMock).toHaveBeenCalledOnce();
		expect(getMock.mock.calls[0][1].params.query).toEqual(path.query);
		expect(ids(live())).toEqual(["m1", "a1", "r1", "m2", "a2", "a3", "r2"]);
		expect(live().items.find((item) => item.id === "a2")).toBe(prior.items[4]);
		expect(live().items.find((item) => item.id === "r2")).toMatchObject({ text: "partial and more", revision: 2 });
	});

	it("merges every row from a daemon that ignores the settled rows", async () => {
		getMock.mockResolvedValueOnce(wholeTail());
		await expect(path.refresh(client)).resolves.toBe("merged");
		expect(getMock).toHaveBeenCalledOnce();
		expect(ids(live())).toEqual(["m1", "a1", "r1", "m2", "a2", "a3", "r2"]);
	});

	it("takes a settled row that changed late, which the daemon sends again", async () => {
		// a2's command got more output after it finished: its revision rose, so the
		// daemon's digest differs and every row after the floor comes back.
		getMock.mockResolvedValueOnce(wholeTail({ activities: [wireActivity("a2", "t2", 5, "completed", 3, { summary: "a2 with late output" }), ...changedRows.activities] }));
		await expect(path.refresh(client)).resolves.toBe("merged");
		expect(live().items.find((item) => item.id === "a2")).toMatchObject({ revision: 3, summary: "a2 with late output" });
	});

	it("takes a late change to a queued prompt the same way", async () => {
		// m2 is the queued prompt of t3 here; editing it raises its revision.
		const queued = page([turn("t1", "completed"), turn("t2", "running"), turn("t3", "queued")], [
			message("m1", "t1", 1), message("m2", "t2", 2), message("q3", "t3", 3), tool("a2", "t2", 4), tool("a3", "t2", 5, "running"),
		]);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(path.key, { pages: [queued, page([], [])], pageParams: [undefined, 1] });
		expect(remoteConversationFloor(queued)).toBe(1);
		expect(settledConversationRows(queued, 1)?.through).toBe(4);
		getMock.mockResolvedValueOnce(wire({
			afterSequence: 1, oldestSequence: 2, latestSequence: 5, turns: [wireTurn("t2", "running"), wireTurn("t3", "queued")],
			messages: [wireMessage("m2", "t2", 2), wireMessage("q3", "t3", 3, { revision: 2, text: "edited while queued" })],
			activities: [wireActivity("a2", "t2", 4), wireActivity("a3", "t2", 5, "running")],
		}));
		await expect(path.refresh(client)).resolves.toBe("merged");
		expect(live().items.find((item) => item.id === "q3")).toMatchObject({ revision: 2, text: "edited while queued" });
	});

	// The settled rows left out were checked by digest, so a turn holding only
	// those, and rows above the floor, still merges as it settles or starts.
	it("merges the running turn settling and another turn starting, keeping the settled rows left out", async () => {
		getMock.mockResolvedValueOnce(leftOutTail({
			latestSequence: 8,
			turns: [wireTurn("t2", "completed"), wireTurn("t3", "queued")],
			messages: [...changedRows.messages, wireMessage("m3", "t3", 8)],
		}));
		await expect(path.refresh(client)).resolves.toBe("merged");
		expect(getMock).toHaveBeenCalledOnce();
		expect(ids(live())).toEqual(["m1", "a1", "r1", "m2", "a2", "a3", "r2", "m3"]);
		expect(live().items.find((item) => item.id === "a2")).toBe(prior.items[4]);
		expect(live().turns.map((entry) => [entry.id, entry.state])).toEqual([["t1", "completed"], ["t2", "completed"], ["t3", "queued"]]);
	});

	it.each(risks)("reads the whole live page when %s", async (_label, tail) => {
		getMock.mockResolvedValueOnce(tail).mockResolvedValue(livePage);
		await expect(path.refresh(client)).resolves.toBe("full read");
	});
});

describe("a remote chat whose live page changed during the tail read", () => {
	it("reads the whole live page instead of keeping rows the daemon did not check", async () => {
		const key = conversationQueryKey("s1", "box");
		getMock.mockReset();
		const client = new QueryClient();
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [prior, page([], [])], pageParams: [undefined, 1] });
		getMock
			.mockImplementationOnce(async () => {
				// Another refresh commits a newer a2 before this tail answers.
				client.setQueryData<InfiniteData<ConversationSnapshot>>(key, (current) => current && {
					...current,
					pages: current.pages.map((entry, index) => index === 0 ? { ...entry, items: entry.items.map((item) => item.id === "a2" ? { ...item, revision: 3 } as ConversationItem : item) } : entry),
				});
				return leftOutTail();
			})
			.mockResolvedValue(livePage);
		await refreshRemoteConversation(client, "s1", "box");
		expect(getMock).toHaveBeenCalledTimes(2);
		expect(getMock.mock.calls[1][1].params.query).toEqual({ beforeSequence: undefined, limit: 30, outputLimit: 512 });
		expect(client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!.pages[0].items.find((item) => item.id === "r2")).toMatchObject({ text: "done" });
	});
});
