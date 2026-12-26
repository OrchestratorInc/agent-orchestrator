import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationSnapshot } from "../types/conversation";

const { getMock, baseUrlMock } = vi.hoisted(() => ({ getMock: vi.fn(), baseUrlMock: vi.fn() }));
vi.mock("../lib/host-clients", () => ({ baseUrlForHost: baseUrlMock, clientForSessionHost: () => ({ GET: getMock }) }));

import { applyConversationRows, conversationQueryKey, remoteConversationFloor, toSnapshot, type ConversationRowsFrame } from "./useConversation";

function referenceFnv(text: string): string {
	let hash = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= BigInt(byte);
		hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
	}
	return hash.toString(16).padStart(16, "0");
}
const digest = (rows: Array<[id: string, sequence: number, revision: number]>) =>
	`${rows.length}-${referenceFnv(rows.map(([id, sequence, revision]) => `${id}:${sequence}:${revision};`).join(""))}`;

const envelope = {
	conversationId: "c1", sessionId: "s1", mode: "chat", controller: "busy", latestSequence: 16, activeBranchId: "b1",
	nativeForkAvailableAfterSequence: 0, branchedFromEarlierMessage: false, continueTurnId: "", settings: { model: "gpt" },
};
const wireTurn = (id: string, state: string, second: number, extra: Record<string, unknown> = {}) => ({ id, state, requestedAt: `2026-11-03T00:00:${String(second).padStart(2, "0")}Z`, ...extra });
const wireMessage = (id: string, turnId: string, sequence: number, text = id, revision = 1) =>
	({ kind: "message", id, turnId, sequence, revision, role: "assistant", origin: "agent", text, createdAt: "" });
const wireTool = (id: string, turnId: string, sequence: number, status = "completed", revision = 1) =>
	({ kind: "activity", id, turnId, sequence, revision, activityKind: "command", status, summary: id, createdAt: "" });
const wire = (fields: Record<string, unknown>) => ({ ...envelope, messages: [], activities: [], turns: [], hasMoreBefore: false, ...fields });
const frame = (fields: Partial<ConversationRowsFrame>): ConversationRowsFrame => ({ v: 1, sessionId: "s1", mode: "rows", ...fields });
const flush = async () => {
	for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("applyConversationRows review cases", () => {
	let client: QueryClient;
	const key = conversationQueryKey("s1", "box");
	const pages = () => client.getQueryData<InfiniteData<ConversationSnapshot>>(key)!.pages;
	const item = (id: string) => pages().flatMap((page) => page.items).find((candidate) => candidate.id === id);

	beforeEach(() => {
		getMock.mockReset();
		baseUrlMock.mockReset().mockReturnValue("http://host");
		client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	});
	afterEach(() => client.clear());

	// Claim 2. The client held t1 as the newest turn (floor 5). While the stream
	// was away the host undid t1 (its rows 6-8 leave every page) and ran t2 (9-10).
	// The new stream's sync starts at the host's floor, 8.
	it("claim 2: the recovery read after a stale sync removes the undone turn's rows", async () => {
		const held = toSnapshot(wire({
			latestSequence: 8, oldestSequence: 4, controller: "ready",
			turns: [wireTurn("t0", "completed", 1), wireTurn("t1", "completed", 2)],
			messages: [wireMessage("m0", "t0", 4), wireMessage("r0", "t0", 5), wireMessage("m1", "t1", 6), wireMessage("r1", "t1", 8)],
			activities: [wireTool("a1", "t1", 7)],
		}) as never);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [held], pageParams: [undefined] });
		expect(remoteConversationFloor(held)).toBe(5);
		// The host now: t1 rolled back and hidden, t2 settled.
		const hostRows = [wireMessage("m0", "t0", 4), wireMessage("r0", "t0", 5), wireMessage("m2", "t2", 9), wireMessage("r2", "t2", 10)];
		getMock.mockImplementation((_path: string, init: { params: { query: { afterSequence?: number } } }) => {
			const after = init.params.query.afterSequence ?? 0;
			const messages = hostRows.filter((row) => row.sequence > after);
			const turns = [
				...(after < 4 ? [wireTurn("t0", "completed", 1)] : []),
				...(after < 8 ? [wireTurn("t1", "completed", 2, { rolledBack: true })] : []),
				wireTurn("t2", "completed", 3),
			];
			return Promise.resolve({ data: wire({ controller: "ready", latestSequence: 10, oldestSequence: messages[0]?.sequence ?? after, afterSequence: after || undefined, messages, turns }) });
		});

		applyConversationRows(client, "box", frame({
			mode: "sync", from: 8, set: { ...envelope, controller: "ready", latestSequence: 10 },
			messages: [wireMessage("m2", "t2", 9), wireMessage("r2", "t2", 10)] as never,
			turns: [wireTurn("t2", "completed", 3)] as never,
			rowsDigest: digest([["m2", 9, 1], ["r2", 10, 1]]),
		}));
		await flush();

		const afters = getMock.mock.calls.map((call) => call[1].params.query.afterSequence);
		// The recovery read starts from the floor the cache held, below the undone turn.
		expect(afters[0]).toBe(5);
		expect(pages()[0].items.map((row) => row.id)).toEqual(["m0", "r0", "m2", "r2"]);
	});

	// Claim 3. The client missed the rows frame that raised r2 to revision 2. The
	// next frame settles a2 and carries a digest, which the cache fails, and the
	// recovery read fails. What does the cache hold?
	it("claim 3: after a digest mismatch and a failed recovery the cache holds the frame's rows over the rows it already had", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const live = toSnapshot(wire({
			oldestSequence: 11, turns: [wireTurn("t1", "completed", 2), wireTurn("t2", "running", 4)],
			messages: [wireMessage("m1", "t1", 11), wireMessage("r1", "t1", 13), wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial")],
			activities: [wireTool("a1", "t1", 12), wireTool("a2", "t2", 15, "running")],
		}) as never);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [live], pageParams: [undefined] });
		getMock.mockResolvedValue({ error: { code: "INTERNAL" } });
		applyConversationRows(client, "box", frame({
			mode: "sync", from: 13, set: { ...envelope },
			messages: [wireMessage("m2", "t2", 14), wireMessage("r2", "t2", 16, "partial")] as never,
			activities: [wireTool("a2", "t2", 15, "running")] as never,
			turns: [wireTurn("t2", "running", 4)] as never,
			rowsDigest: digest([["m2", 14, 1], ["a2", 15, 1], ["r2", 16, 1]]),
		}));
		expect(getMock).not.toHaveBeenCalled();
		applyConversationRows(client, "box", frame({
			from: 13, activities: [wireTool("a2", "t2", 15, "completed", 2)] as never, turns: [wireTurn("t2", "completed", 4)] as never,
			rowsDigest: digest([["m2", 14, 1], ["a2", 15, 2], ["r2", 16, 2]]),
		}));
		await flush();
		warn.mockRestore();
		expect(getMock).toHaveBeenCalled();
		// The frame's own row is the host's current one; the row that fails the
		// digest (r2 at revision 1) was in the cache before the frame arrived.
		expect(item("a2")).toMatchObject({ status: "completed", revision: 2 });
		expect(item("r2")).toMatchObject({ revision: 1, text: "partial" });
		expect(item("r2")).toBe(live.items.find((row) => row.id === "r2"));
		expect(client.getQueryData(["remote-conversation-refresh-error", "box", "s1"])).toBe(true);
	});

	// Claim 4: a frame lists only the deliveries above its floor, so an unset
	// batchedDeliveries must not drop the ones the client holds below it.
	it("claim 4: a rows frame that unsets batchedDeliveries keeps the held ones on the live page", () => {
		const live = toSnapshot(wire({
			oldestSequence: 11, turns: [wireTurn("t1", "completed", 2), wireTurn("t2", "running", 4)],
			messages: [wireMessage("m1", "t1", 11), wireMessage("r1", "t1", 13), wireMessage("m2", "t2", 14)],
			activities: [], batchedDeliveries: [{ turnId: "q1", deliveredWithTurnId: "t1" }],
		}) as never);
		client.setQueryData<InfiniteData<ConversationSnapshot>>(key, { pages: [live], pageParams: [undefined] });
		applyConversationRows(client, "box", frame({
			mode: "sync", from: 13, set: { ...envelope, batchedDeliveries: [{ turnId: "q1", deliveredWithTurnId: "t1" }] },
			messages: [wireMessage("m2", "t2", 14)] as never, turns: [wireTurn("t2", "running", 4)] as never,
		}));
		expect(pages()[0].batchedDeliveries).toHaveLength(1);
		applyConversationRows(client, "box", frame({ from: 14, messages: [wireMessage("r2", "t2", 15)] as never, unset: ["batchedDeliveries"] }));
		expect(item("m1")).toBeDefined();
		// The host lists only the deliveries above its floor; turn t1 is still shown.
		expect(pages()[0].batchedDeliveries).toEqual([{ turnId: "q1", deliveredWithTurnId: "t1" }]);
	});
});
