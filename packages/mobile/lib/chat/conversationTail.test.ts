// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { ConversationPage } from "./snapshot";
import type { ConversationItem } from "./types";
import { conversationTailFloor, mergeConversationTail, settledConversationFloor, settledConversationRows, settledRowsDigest, type ConversationTailEcho } from "./conversationTail";
import { readLiveConversationPage } from "./liveConversationRead";

type Turn = ConversationPage["turns"][number];
const turn = (id: string, state: string, extra: Record<string, unknown> = {}): Turn =>
	({ id, state, requestedAt: `2026-11-03T00:00:0${id.slice(-1)}Z`, ...extra }) as unknown as Turn;
const message = (id: string, turnId: string, sequence: number, extra: Record<string, unknown> = {}): ConversationItem =>
	({ kind: "message", id, turnId, sequence, revision: 1, role: "user", origin: "human", text: id, content: [], createdAt: "", ...extra }) as unknown as ConversationItem;
const tool = (id: string, turnId: string, sequence: number, status = "completed", revision = 1, extra: Record<string, unknown> = {}): ConversationItem =>
	({ kind: "activity", id, turnId, sequence, revision, activityKind: "command", status, summary: id, createdAt: "", ...extra }) as unknown as ConversationItem;
const page = (turns: Turn[], items: ConversationItem[], extra: Partial<ConversationPage> = {}): ConversationPage =>
	({
		conversationId: "c1", sessionId: "s1", harness: "codex", mode: "chat", controller: { state: "busy" },
		turns, items, latestSequence: Math.max(0, ...items.map((item) => item.sequence)),
		oldestSequence: items[0]?.sequence ?? 1, hasMoreBefore: false, settings: {}, activeBranchId: "b1", nativeForkAvailableAfterSequence: 0, ...extra,
	}) as unknown as ConversationPage;
const ids = (snapshot: ConversationPage | undefined) => snapshot?.items.map((item) => item.id);

const prior = page(
	[turn("t1", "completed"), turn("t2", "running")],
	[
		message("m1", "t1", 1), tool("a1", "t1", 2), message("r1", "t1", 3),
		message("m2", "t2", 4), tool("a2", "t2", 5, "completed", 2), tool("a3", "t2", 6, "running"), message("r2", "t2", 7, { streaming: true, text: "partial" }),
	],
	{ hasMoreBefore: true, oldestSequence: 1 },
);
// The desktop's and the daemon controller test's digest for the same m2 and a2.
const SETTLED_DIGEST = "2-27987ef6afad2e29";
const request = { floor: 3, settled: { through: 5, digest: SETTLED_DIGEST } };
const changedRows = [tool("a3", "t2", 6, "completed", 2), message("r2", "t2", 7, { revision: 2, streaming: true, text: "partial and more" })];
const leftOutTail = (extra: Partial<ConversationPage> = {}, items = changedRows) => page([turn("t2", "running")], items, { oldestSequence: 4, latestSequence: 7, ...extra });
const leftOut: ConversationTailEcho = { afterSequence: 3, settledThrough: 5 };

describe("a chat's tail", () => {
	it("starts below every row that can still change", () => {
		expect(conversationTailFloor(prior)).toBe(3);
		expect(settledConversationFloor(prior)).toBe(5);
		expect(conversationTailFloor(page([], []))).toBe(0);
	});

	it("names its settled rows as the daemon does", () => {
		expect(settledConversationRows(prior, 3)).toEqual({ through: 5, digest: SETTLED_DIGEST });
		expect(settledRowsDigest(prior, 3, 4)).toBe("1-2c1758eba2aef93a");
		expect(settledRowsDigest(prior, 7, 9)).toBe("0-cbf29ce484222325");
		const revised = { ...prior, items: prior.items.map((item) => item.id === "a2" ? { ...item, revision: 3 } : item) };
		expect(settledRowsDigest(revised, 3, 5)).toBe("2-279b7ef6afaf6400");
		expect(settledConversationRows(prior, 5)).toBeUndefined();
	});

	it("keeps the settled rows the daemon left out", () => {
		const merged = mergeConversationTail(prior, leftOutTail(), request, leftOut)!;
		expect(ids(merged)).toEqual(["m1", "a1", "r1", "m2", "a2", "a3", "r2"]);
		expect(merged.items.find((item) => item.id === "a2")).toBe(prior.items[4]);
		expect(merged.items.find((item) => item.id === "r2")).toMatchObject({ text: "partial and more", revision: 2 });
		expect(merged).toMatchObject({ oldestSequence: 1, hasMoreBefore: true, latestSequence: 7 });
		expect(merged.turns.map((entry) => entry.id)).toEqual(["t1", "t2"]);
	});

	it("takes every row from a daemon that sent the settled rows anyway", () => {
		const whole = leftOutTail({}, [message("m2", "t2", 4), tool("a2", "t2", 5, "completed", 3, { summary: "late" }), ...changedRows]);
		const merged = mergeConversationTail(prior, whole, request, { afterSequence: 3 })!;
		expect(ids(merged)).toEqual(["m1", "a1", "r1", "m2", "a2", "a3", "r2"]);
		expect(merged.items.find((item) => item.id === "a2")).toMatchObject({ revision: 3, summary: "late" });
	});

	const risks: Array<[string, ConversationPage, ConversationTailEcho, ConversationPage?]> = [
		["the running turn is stopped and undone", page([turn("t2", "interrupted", { rolledBack: true })], [], { latestSequence: 7 }), { afterSequence: 3 }],
		["the tail no longer reports the running turn", leftOutTail({ turns: [] }, []), leftOut],
		["the history is compacted", leftOutTail({ compactedAt: "2026-11-29T10:00:00Z" }), leftOut],
		["the branch switches", leftOutTail({ activeBranchId: "b2" }), leftOut],
		["a list kept across turns arrives", leftOutTail({}, [...changedRows, tool("p2", "t2", 8, "completed", 1, { activityKind: "plan", detail: { spansTurns: true } })]), leftOut],
		["a turn with rows below the floor changes state", leftOutTail({ turns: [turn("t1", "failed"), turn("t2", "running")] }), leftOut],
		["the tail leaves out rows other than the ones named", leftOutTail(), { afterSequence: 3, settledThrough: 4 }],
		["the tail did not reach its floor", leftOutTail({ hasMoreBefore: true }), leftOut],
		["a settled row changed during the read", leftOutTail(), leftOut, { ...prior, items: prior.items.map((item) => item.id === "a2" ? { ...item, revision: 3 } : item) }],
	];

	it.each(risks)("is read whole again when %s", async (_, tail, echo, current) => {
		const whole = page([turn("t2", "completed")], [message("r2", "t2", 7, { text: "done" })], { hasMoreBefore: true });
		const full = vi.fn(async () => whole);
		const read = await readLiveConversationPage(prior, { full, tail: async () => ({ page: tail, echo }), current: () => current ?? prior }, true);
		expect(read).toEqual({ page: whole, kind: "full" });
	});

	it("asks for the floor and the settled rows, and reads nothing more when they merge", async () => {
		const tail = vi.fn(async () => ({ page: leftOutTail(), echo: leftOut }));
		const full = vi.fn();
		const read = await readLiveConversationPage(prior, { full, tail, current: () => prior }, true);
		expect(tail).toHaveBeenCalledWith(request);
		expect(full).not.toHaveBeenCalled();
		expect(read.kind).toBe("tail");
		expect(ids(read.page)).toEqual(["m1", "a1", "r1", "m2", "a2", "a3", "r2"]);
	});

	it("reads whole when a whole read is due, so an older turn's later changes show", async () => {
		const tail = vi.fn();
		const whole = page(prior.turns, prior.items);
		const read = await readLiveConversationPage(prior, { full: async () => whole, tail, current: () => prior }, true, true);
		expect(tail).not.toHaveBeenCalled();
		expect(read).toEqual({ page: whole, kind: "full" });
	});

	it("shows an older daemon's answer as the newest rows", async () => {
		const newest = page(prior.turns, prior.items);
		const full = vi.fn();
		const read = await readLiveConversationPage(prior, { full, tail: async () => ({ page: newest, echo: {} }), current: () => prior }, true);
		expect(read).toEqual({ page: newest, kind: "untailed" });
		expect(full).not.toHaveBeenCalled();
	});

	it("reads whole when there is nothing to start from, the tail is off, or the page holds many messages", async () => {
		const whole = page([], []);
		const tail = vi.fn();
		const long = page(prior.turns, Array.from({ length: 151 }, (_, index) => message(`m${index}`, "t1", index + 1)));
		const manyTools = page(prior.turns, [...prior.items, ...Array.from({ length: 200 }, (_, index) => tool(`x${index}`, "t2", index + 8))]);
		await expect(readLiveConversationPage(manyTools, { full: async () => whole, tail: async () => ({ page: leftOutTail({ latestSequence: 207 }), echo: leftOut }), current: () => manyTools }, true)).resolves.toMatchObject({ kind: "tail" });
		for (const [start, usable] of [[undefined, true], [prior, false], [long, true]] as const) {
			await expect(readLiveConversationPage(start, { full: async () => whole, tail, current: () => start }, usable)).resolves.toEqual({ page: whole, kind: "full" });
		}
		expect(tail).not.toHaveBeenCalled();
	});
});
