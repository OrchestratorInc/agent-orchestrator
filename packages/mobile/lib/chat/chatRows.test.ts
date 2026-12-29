import { describe, expect, it } from "vitest";
import {
	applyConversationRows,
	conversationRowsDigest,
	conversationRowsFloor,
	fnv1a64Hex,
	nextRowsEnvelope,
	type ConversationRowsEnvelope,
	type ConversationRowsFrame,
} from "./chatRows";
import type { ConversationPage } from "./snapshot";
import { toSnapshot } from "./wire";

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
	conversationId: "c1", sessionId: "s1", harness: "codex", mode: "chat", controller: "busy", latestSequence: 16, activeBranchId: "b1",
	nativeForkAvailableAfterSequence: 0, branchedFromEarlierMessage: false, continueTurnId: "", settings: { model: "gpt" }, title: "Fixing the build",
};
const wireTurn = (id: string, state: string, second: number) => ({ id, state, requestedAt: `2026-11-03T00:00:${String(second).padStart(2, "0")}Z` });
const wireMessage = (id: string, turnId: string, sequence: number, text = id, revision = 1) =>
	({ id, turnId, sequence, revision, role: "assistant", origin: "provider", text, streaming: false, createdAt: "" });
const wireTool = (id: string, turnId: string, sequence: number, status = "completed", revision = 1) =>
	({ id, turnId, sequence, revision, activityKind: "command", status, summary: id, createdAt: "" });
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
const held = [livePage, olderPage];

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

/** Applies frames in order the way the stream does: each one builds on the page fields before it. */
function applyAll(start: ConversationPage[], ...frames: ConversationRowsFrame[]) {
	let pages = start;
	let prior: ConversationRowsEnvelope | undefined;
	const rereads: boolean[] = [];
	for (const next of frames) {
		const applied = applyConversationRows(pages, next, prior);
		prior = nextRowsEnvelope(prior, next);
		pages = applied.pages ?? pages;
		rereads.push(applied.reread);
	}
	return { pages, rereads, reread: rereads.some(Boolean), envelope: prior };
}

const ids = (page: ConversationPage) => page.items.map((item) => item.id);
const find = (pages: ConversationPage[], id: string) => pages.flatMap((page) => page.items).find((item) => item.id === id);

describe("chat rows", () => {
	it("computes FNV-1a 64 in 32-bit halves exactly as the BigInt reference does", () => {
		expect(fnv1a64Hex("")).toBe("cbf29ce484222325");
		expect(fnv1a64Hex("a")).toBe("af63dc4c8601ec8c");
		for (const text of ["m2:14:1;a2:15:1;r2:16:1;", "ünïcødé:1:2;🙂:3:4;", "x".repeat(1000)]) expect(fnv1a64Hex(text)).toBe(referenceFnv(text));
		// Random strings across the byte range, so every carry path is exercised.
		let seed = 7;
		const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
		for (let run = 0; run < 200; run++) {
			const text = Array.from({ length: Math.floor(random() * 40) }, () => String.fromCodePoint(Math.floor(random() * 0x2fff) + 1)).join("");
			expect(fnv1a64Hex(text)).toBe(referenceFnv(text));
		}
		expect(conversationRowsDigest(held, 13)).toBe(referenceDigest([["m2", 14, 1], ["a2", 15, 1], ["r2", 16, 1]]));
		expect(conversationRowsDigest([livePage], 100)).toBe(`0-${referenceFnv("")}`);
	});

	it("finds the floor the daemon follows from: below the newest turn, every open turn and every unsettled activity", () => {
		expect(conversationRowsFloor(livePage)).toBe(13);
		expect(conversationRowsFloor(snapshot({ turns: [wireTurn("t1", "completed", 2)], messages: [wireMessage("m1", "t1", 11), wireMessage("r1", "t1", 13)], activities: [wireTool("a1", "t1", 12)] }))).toBe(10);
		expect(conversationRowsFloor(snapshot({}))).toBe(0);
	});

	it("applies a sync's rows above its floor, keeping every unchanged row and page field", () => {
		const { pages, reread } = applyAll(held, sync({
			messages: [wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial and more", 2)] as never,
			activities: [wireTool("a2", "t2", 15, "running"), wireTool("a3", "t2", 17, "running")] as never,
			set: { ...envelope, latestSequence: 17 },
			rowsDigest: referenceDigest([["m2", 14, 1], ["a2", 15, 1], ["r2", 16, 2], ["a3", 17, 1]]),
		}));
		const [live, older] = pages;
		expect(ids(live)).toEqual(["m1", "a1", "r1", "m2", "a2", "r2", "a3"]);
		expect(find(pages, "r2")).toMatchObject({ text: "partial and more", revision: 2 });
		for (const index of [0, 1, 2, 3, 4]) expect(live.items[index]).toBe(livePage.items[index]);
		expect(older).toBe(olderPage);
		expect(live.settings).toBe(livePage.settings);
		expect(live).toMatchObject({ latestSequence: 17, oldestSequence: 11, hasMoreBefore: true, title: "Fixing the build", controller: { state: "busy" } });
		expect(reread).toBe(false);
	});

	it("leaves the pages as they are when a sync matches what is held", () => {
		const applied = applyConversationRows(held, sync(), undefined);
		expect(applied).toEqual({ pages: undefined, reread: false });
	});

	it("drops the rows above a sync's floor that it leaves out, but keeps them when it sends no rows at all", () => {
		let result = applyAll(held, sync({ activities: undefined, messages: undefined }));
		expect(ids(result.pages[0])).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
		expect(result.reread).toBe(false);

		result = applyAll(held, sync({ activities: [], rowsDigest: referenceDigest([["m2", 14, 1], ["r2", 16, 1]]) }));
		expect(ids(result.pages[0])).toEqual(["m1", "a1", "r1", "m2", "r2"]);
		expect(result.reread).toBe(false);
	});

	it("appends, updates and removes rows from rows frames, building on the page fields the stream described", () => {
		let result = applyAll(held, sync(), frame({ from: 13, messages: [wireMessage("r2", "t2", 16, "partial and more", 2)] as never, activities: [wireTool("a3", "t2", 17, "running")] as never, set: { latestSequence: 17 } }));
		expect(ids(result.pages[0])).toEqual(["m1", "a1", "r1", "m2", "a2", "r2", "a3"]);
		expect(find(result.pages, "r2")).toMatchObject({ text: "partial and more" });

		result = applyAll(result.pages, sync({ set: { ...envelope, latestSequence: 17 }, messages: [wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial and more", 2)] as never, activities: [wireTool("a2", "t2", 15, "running"), wireTool("a3", "t2", 17, "running")] as never, rowsDigest: undefined }), frame({
			from: 13, activities: [wireTool("a2", "t2", 15, "completed", 2)] as never, removed: { activities: ["a3"] },
			rowsDigest: referenceDigest([["m2", 14, 1], ["a2", 15, 2], ["r2", 16, 2]]),
		}));
		expect(ids(result.pages[0])).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
		expect(find(result.pages, "a2")).toMatchObject({ status: "completed", revision: 2 });
		expect(result.pages[0]).toMatchObject({ latestSequence: 17, title: "Fixing the build", controller: { state: "busy" } });
		expect(result.reread).toBe(false);
	});

	it("sets and unsets page fields, such as the controller settling", () => {
		const { pages, reread } = applyAll(held, sync(), frame({ from: 13, set: { controller: "ready" }, unset: ["title"] }));
		expect(pages[0].controller.state).toBe("ready");
		expect(pages[0].title).toBeUndefined();
		expect("title" in pages[0]).toBe(false);
		expect(pages[0].settings).toBe(livePage.settings);
		expect(reread).toBe(false);
	});

	it("upserts turns in request order and removes the ones the frame names", () => {
		let result = applyAll(held, sync(), frame({ from: 13, turns: [wireTurn("t2", "completed", 4), wireTurn("t3", "queued", 6), wireTurn("tq", "queued", 3)] as never }));
		expect(result.pages[0].turns.map((turn) => `${turn.id}:${turn.state}`)).toEqual(["t1:completed", "tq:queued", "t2:completed", "t3:queued"]);
		expect(result.pages[0].turns[0]).toBe(livePage.turns[0]);
		const prior = result.envelope;
		const applied = applyConversationRows(result.pages, frame({ from: 13, removed: { turns: ["tq"] } }), prior);
		expect(applied.pages![0].turns.map((turn) => turn.id)).toEqual(["t1", "t2", "t3"]);
	});

	it("patches a row that an older loaded page holds", () => {
		const { pages } = applyAll(held, sync(), frame({ from: 13, activities: [wireTool("a0", "t0", 6, "failed", 2)] as never }));
		expect(pages).toHaveLength(2);
		expect(pages[1].items.find((candidate) => candidate.id === "a0")).toMatchObject({ status: "failed", revision: 2 });
		expect(ids(pages[0])).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
	});

	it("puts a whole page in place of every loaded page, and builds later frames on its fields", () => {
		const page = { ...envelope, title: "Rolled back", latestSequence: 12, oldestSequence: 11, hasMoreBefore: true, turns: [wireTurn("t1", "completed", 2)], messages: [wireMessage("m1", "t1", 11)], activities: [wireTool("a1", "t1", 12)] };
		const { pages, reread } = applyAll(held, frame({ mode: "page", reason: "rollback", page: page as never }), frame({ from: 12, set: { controller: "ready" } }));
		expect(pages).toHaveLength(1);
		expect(ids(pages[0])).toEqual(["m1", "a1"]);
		expect(pages[0].items[0]).toBe(livePage.items[0]);
		expect(pages[0]).toMatchObject({ title: "Rolled back", controller: { state: "ready" } });
		expect(reread).toBe(false);
	});

	it("records a sync for a chat not loaded yet without writing it, and reads one it cannot build on", () => {
		const unloaded = applyAll([], sync());
		expect(unloaded.pages).toEqual([]);
		expect(unloaded.reread).toBe(false);
		const later = applyConversationRows([livePage], frame({ from: 13, set: { controller: "ready" } }), unloaded.envelope);
		expect(later.pages![0]).toMatchObject({ controller: { state: "ready" }, title: "Fixing the build" });
		expect(later.reread).toBe(false);

		// A rows frame with no page fields to build on (no sync on this stream) reads the chat, once one is loaded.
		expect(applyConversationRows([], frame({ from: 13 }), undefined)).toEqual({ reread: false });
		expect(applyConversationRows([livePage], frame({ from: 13 }), undefined)).toEqual({ reread: true });
	});

	it("reads the chat after a sync whose floor is above the held page's", () => {
		const { pages, rereads } = applyAll(held, sync({ from: 15, messages: [wireMessage("r2", "t2", 16, "partial")] as never, activities: [] as never, rowsDigest: referenceDigest([["r2", 16, 1]]) }));
		expect(ids(pages[0])).toEqual(["m1", "a1", "r1", "m2", "a2", "r2"]);
		expect(rereads).toEqual([true]);
	});

	it("reads a sync for another conversation or branch instead of mixing its rows in", () => {
		for (const set of [{ ...envelope, conversationId: "c2" }, { ...envelope, activeBranchId: "b2" }, { ...envelope, compactedAt: "2026-11-03T00:00:00Z" }]) {
			const applied = applyConversationRows(held, sync({ set }), undefined);
			expect(applied).toEqual({ reread: true });
		}
	});

	it("reads the chat when its rows do not match the digest, and checks no frame without one", () => {
		expect(applyConversationRows(held, sync({ rowsDigest: "3-0000000000000000" }), undefined).reread).toBe(true);
		const { reread } = applyAll(held, sync(), frame({ from: 13, messages: [wireMessage("r2", "t2", 16, "more", 2)] as never }));
		expect(reread).toBe(false);
		const mismatch = applyAll(held, sync(), frame({ from: 13, rowsDigest: "9-0000000000000000" }));
		expect(mismatch.rereads).toEqual([false, true]);
	});

	it("stops showing a returned steer and still counts it in the digest", () => {
		const returned = { ...wireTool("a2", "t2", 15, "completed", 2), detail: { event: "steer_returned" } };
		const { pages, rereads } = applyAll(
			held,
			sync(),
			frame({ from: 13, activities: [returned] as never, rowsDigest: referenceDigest([["m2", 14, 1], ["a2", 15, 2], ["r2", 16, 1]]) }),
			frame({ from: 13, messages: [wireMessage("r2", "t2", 16, "partial and more", 2)] as never, rowsDigest: referenceDigest([["m2", 14, 1], ["a2", 15, 2], ["r2", 16, 2]]) }),
		);
		expect(rereads).toEqual([false, false, false]);
		expect(find(pages, "a2")).toBeUndefined();
		expect(find(pages, "r2")).toMatchObject({ text: "partial and more" });
		const resynced = applyAll(pages, sync({ activities: [returned] as never, rowsDigest: referenceDigest([["m2", 14, 1], ["a2", 15, 2], ["r2", 16, 1]]) }));
		expect(resynced.rereads).toEqual([false]);
	});

	it("reads the chat itself once the daemon stops following it, and builds nothing on the old fields", () => {
		const { rereads, envelope: after } = applyAll(held, sync(), frame({ mode: "error", code: "CONVERSATION_READ_FAILED" }));
		expect(rereads).toEqual([false, true]);
		expect(after).toBeUndefined();
		expect(applyConversationRows([], frame({ mode: "error" }), undefined).reread).toBe(true);
		expect(applyConversationRows(held, frame({ mode: "page" }), undefined).reread).toBe(true);
	});

	it("reads the chat when a sync leaves out a turn it holds as open", () => {
		const queued = snapshot({ ...livePage, turns: [wireTurn("t1", "completed", 2), wireTurn("t2", "running", 4), wireTurn("t3", "queued", 5)], messages: [wireMessage("m1", "t1", 11), wireMessage("r1", "t1", 13), wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial")], activities: [wireTool("a1", "t1", 12), wireTool("a2", "t2", 15, "running")] });
		expect(applyConversationRows([queued, olderPage], sync(), undefined)).toEqual({ reread: true });
	});

	it("keeps the older pages for a page that only adds rows", () => {
		const page = { ...envelope, latestSequence: 17, oldestSequence: 11, hasMoreBefore: true,
			turns: [wireTurn("t1", "completed", 2), wireTurn("t2", "running", 4)],
			messages: [wireMessage("m1", "t1", 11), wireMessage("r1", "t1", 13), wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial"), wireMessage("p2", "t2", 17, "plan")],
			activities: [wireTool("a1", "t1", 12), wireTool("a2", "t2", 15, "running")] };
		const { pages, reread } = applyAll(held, frame({ mode: "page", reason: "plan", page: page as never }));
		expect(reread).toBe(false);
		expect(pages).toHaveLength(2);
		expect(pages[1]).toBe(olderPage);
		expect(ids(pages[0]!).at(-1)).toBe("p2");
	});

	it("accepts a sync whose floor is above the held one only below the page it was read from", () => {
		const settledBelow = snapshot({ ...livePage, turns: [wireTurn("t1", "completed", 2), wireTurn("t2", "running", 4)], messages: [wireMessage("m1", "t1", 11), wireMessage("r1", "t1", 13), wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial")], activities: [wireTool("a1", "t1", 12), wireTool("a2", "t2", 15)] });
		const longTurn = sync({ from: 15, messages: [wireMessage("r2", "t2", 16, "partial")] as never, activities: [] as never, rowsDigest: referenceDigest([["r2", 16, 1]]) });
		expect(applyAll([settledBelow, olderPage], longTurn).reread).toBe(true);
		expect(applyAll([settledBelow, olderPage], { ...longTurn, oldest: 16 }).reread).toBe(false);
	});
});
