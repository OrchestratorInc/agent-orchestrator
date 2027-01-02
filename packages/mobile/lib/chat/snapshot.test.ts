import { describe, expect, it } from "vitest";
import * as snapshotModule from "./snapshot";

const { cacheConversationPages, cachedConversationState, createConversationPageCache, discardHistoricalPages, estimatePageBytes, mergeConversationPages, olderPageFits, streamingTextChanges, withLivePage } = snapshotModule;
type ConversationPage = snapshotModule.ConversationPage;

function page(overrides: Partial<ConversationPage> = {}): ConversationPage {
	return {
		conversationId: "conv-1",
		sessionId: "session-1",
		harness: "codex",
		mode: "chat",
		controller: { state: "ready" },
		latestSequence: 3,
		oldestSequence: 1,
		hasMoreBefore: false,
		turns: [],
		items: [],
		settings: {},
		...overrides,
	};
}

describe("mobile conversation pagination", () => {
	it("keeps chronological order and the oldest page cursor", () => {
		const merged = mergeConversationPages([
			page({ oldestSequence: 3, hasMoreBefore: true, items: [{ kind: "message", id: "m3", sequence: 3, revision: 1, role: "assistant", origin: "provider", text: "new", streaming: false, createdAt: "2026-01-01" }] }),
			page({ oldestSequence: 1, hasMoreBefore: false, items: [{ kind: "message", id: "m1", sequence: 1, revision: 1, role: "user", origin: "human", text: "old", streaming: false, createdAt: "2026-01-01" }] }),
		]);
		expect(merged?.items.map((item) => item.id)).toEqual(["m1", "m3"]);
		expect(merged?.oldestSequence).toBe(1);
		expect(merged?.hasMoreBefore).toBe(false);
	});

	it("lets the live page replace an overlapping streaming revision", () => {
		const historical = { kind: "message" as const, id: "m2", sequence: 2, revision: 1, role: "assistant" as const, origin: "provider" as const, text: "hel", streaming: true, createdAt: "2026-01-01" };
		const live = { ...historical, revision: 2, text: "hello", streaming: false };
		const merged = mergeConversationPages([page({ items: [live] }), page({ items: [historical] })]);
		expect(merged?.items).toEqual([live]);
	});

	it("drops stale historical rows before a rollback projection is reloaded", () => {
		const live = page({ oldestSequence: 3, hasMoreBefore: true });
		const historical = page({ oldestSequence: 1, hasMoreBefore: false });
		expect(discardHistoricalPages([live, historical])).toEqual([live]);
	});
});

describe("live page and branch changes", () => {
	const message = (id: string, sequence: number) => ({ kind: "message" as const, id, sequence, revision: 1, role: "user" as const, origin: "human" as const, text: id, streaming: false, createdAt: "2026-01-01" });

	it("keeps loaded history across refreshes of the same branch", () => {
		const live = page({ activeBranchId: "root", items: [message("new", 5)] });
		const older = page({ activeBranchId: "root", items: [message("old", 1)] });
		const refreshed = page({ activeBranchId: "root", items: [message("new", 5)] });
		expect(withLivePage([live, older], refreshed)).toEqual([refreshed, older]);
	});

	it("drops source-branch history once an edit, even an uncertain one, activates another branch", () => {
		const live = page({ activeBranchId: "root", items: [message("source-new", 5)] });
		const older = page({ activeBranchId: "root", items: [message("source-old", 1)] });
		const replacement = page({ activeBranchId: "child", items: [message("replacement", 6)] });
		const pages = withLivePage([live, older], replacement);
		expect(mergeConversationPages(pages)?.items.map((item) => item.id)).toEqual(["replacement"]);
	});

	it("starts over for another conversation and keeps history when an older host omits the branch", () => {
		const older = page({ items: [message("old", 1)] });
		expect(withLivePage([page(), older], page({ conversationId: "conv-2" }))).toHaveLength(1);
		expect(withLivePage([page(), older], page())).toHaveLength(2);
	});

	it("keeps every unchanged row as the same object, so its view skips a render", () => {
		const settled = message("settled", 1);
		const live = page({ items: [settled, { ...message("reply", 2), text: "hel" }] });
		const refreshed = page({ items: [message("settled", 1), { ...message("reply", 2), revision: 2, text: "hello" }] });
		const [next] = withLivePage([live], refreshed);
		expect(next.items[0]).toBe(settled);
		expect(next.items[1]).toBe(refreshed.items[1]);
	});

	it("returns the same pages when a refresh changed nothing, so the screen does not render", () => {
		const live = page({ items: [message("a", 1)], turns: [{ id: "t", state: "completed", requestedAt: "2026-01-01" }] });
		const older = page({ items: [message("old", 0)] });
		const pages = [live, older];
		expect(withLivePage(pages, page({ items: [message("a", 1)], turns: [{ id: "t", state: "completed", requestedAt: "2026-01-01" }] }))).toBe(pages);
		expect(withLivePage(pages, page({ items: [message("a", 1)], controller: { state: "busy" } }))).not.toBe(pages);
	});

	it("keeps rows newer ones pushed off the live page, so the list's first rows stay put", () => {
		const turn = (id: string) => ({ id, state: "completed" as const, requestedAt: "2026-01-01" });
		const live = page({ oldestSequence: 1, hasMoreBefore: true, items: [{ ...message("first", 1), turnId: "t1" }, message("second", 2)], turns: [turn("t1"), turn("t2")] });
		const slidPast = page({ oldestSequence: 2, hasMoreBefore: true, items: [message("second", 2), message("third", 3)], turns: [turn("t2"), turn("t3")] });
		const pages = withLivePage([live], slidPast);
		const merged = mergeConversationPages(pages);
		expect(merged?.items.map((item) => item.id)).toEqual(["first", "second", "third"]);
		expect(merged?.turns.map((item) => item.id)).toEqual(["t1", "t2", "t3"]);
		// Older rows still load from where the first page left off.
		expect(merged?.oldestSequence).toBe(1);
		expect(merged?.hasMoreBefore).toBe(true);
		// The kept row is the object already on screen.
		expect(merged?.items[0]).toBe(live.items[0]);
	});

	it("keeps no queued or running turn the live page no longer lists", () => {
		// Every page lists each active turn whatever its rows, so an active turn the
		// new live page leaves out was cancelled or batched into another.
		const turn = (id: string, state: "completed" | "queued" | "running") => ({ id, state, requestedAt: "2026-01-01" });
		const live = page({ oldestSequence: 1, hasMoreBefore: true, items: [{ ...message("first", 1), turnId: "t1" }, message("second", 2)], turns: [turn("t1", "completed"), turn("queued", "queued"), turn("running", "running")] });
		const slidPast = page({ oldestSequence: 2, hasMoreBefore: true, items: [message("second", 2), message("third", 3)], turns: [turn("t3", "completed")] });
		const merged = mergeConversationPages(withLivePage([live], slidPast));
		expect(merged?.items.map((item) => item.id)).toEqual(["first", "second", "third"]);
		expect(merged?.turns.map((item) => item.id)).toEqual(["t1", "t3"]);
	});

	it("keeps no rows across a gap, so older rows still load from the live page", () => {
		const live = page({ oldestSequence: 1, hasMoreBefore: false, items: [message("first", 1), message("second", 2)] });
		const afterGap = page({ oldestSequence: 5, hasMoreBefore: true, items: [message("fifth", 5), message("sixth", 6)] });
		const pages = withLivePage([live], afterGap);
		const merged = mergeConversationPages(pages);
		expect(pages).toHaveLength(1);
		expect(merged?.items.map((item) => item.id)).toEqual(["fifth", "sixth"]);
		expect(merged?.oldestSequence).toBe(5);
		expect(merged?.hasMoreBefore).toBe(true);
	});

	it("drops loaded history across a gap, so the rows in the gap still load", () => {
		const older = page({ oldestSequence: 1, hasMoreBefore: false, items: [message("first", 1), message("second", 2)] });
		const live = page({ oldestSequence: 3, hasMoreBefore: true, items: [message("third", 3), message("fourth", 4)] });
		const afterGap = page({ oldestSequence: 7, hasMoreBefore: true, items: [message("seventh", 7), message("eighth", 8)] });
		const pages = withLivePage([live, older], afterGap);
		const merged = mergeConversationPages(pages);
		expect(pages).toHaveLength(1);
		expect(merged?.items.map((item) => item.id)).toEqual(["seventh", "eighth"]);
		expect(merged?.oldestSequence).toBe(7);
		expect(merged?.hasMoreBefore).toBe(true);
	});

	it("adds pushed-off rows to loaded history without repeating them", () => {
		const older = page({ oldestSequence: 0, hasMoreBefore: false, items: [message("oldest", 0), message("first", 1)] });
		const live = page({ oldestSequence: 1, items: [message("first", 1), message("second", 2)] });
		const pages = withLivePage([live, older], page({ oldestSequence: 2, hasMoreBefore: true, items: [message("second", 2), message("third", 3)] }));
		expect(pages).toHaveLength(2);
		expect(pages[1].items.map((item) => item.id)).toEqual(["oldest", "first"]);
		expect(mergeConversationPages(pages)?.items.map((item) => item.id)).toEqual(["oldest", "first", "second", "third"]);
		expect(mergeConversationPages(pages)?.hasMoreBefore).toBe(false);
	});

	it("joins every page's links between messages delivered together, the newest page's first", () => {
		const live = page({ items: [message("third", 3)], batchedDeliveries: [{ turnId: "b", deliveredWithTurnId: "lead", steerActivityId: "steer" }] });
		const older = page({ items: [message("first", 1)], batchedDeliveries: [{ turnId: "a", deliveredWithTurnId: "earlier" }, { turnId: "b", deliveredWithTurnId: "lead" }] });
		expect(mergeConversationPages([live, older])?.batchedDeliveries).toEqual([{ turnId: "a", deliveredWithTurnId: "earlier" }, { turnId: "b", deliveredWithTurnId: "lead", steerActivityId: "steer" }]);
		expect(mergeConversationPages([page()])).not.toHaveProperty("batchedDeliveries");
	});

	it("keeps the links of rows newer ones pushed off the live page, with or without loaded history", () => {
		const link = { turnId: "a", deliveredWithTurnId: "lead" };
		const live = page({ oldestSequence: 1, hasMoreBefore: true, items: [message("first", 1), message("second", 2)], batchedDeliveries: [link] });
		const slidPast = page({ oldestSequence: 2, hasMoreBefore: true, items: [message("second", 2), message("third", 3)] });
		const older = page({ oldestSequence: 0, items: [message("oldest", 0)] });
		expect(mergeConversationPages(withLivePage([live], slidPast))?.batchedDeliveries).toEqual([link]);
		expect(mergeConversationPages(withLivePage([live, older], slidPast))?.batchedDeliveries).toEqual([link]);
	});

	it("keeps no row a live page holding the whole conversation left out", () => {
		const live = page({ hasMoreBefore: false, items: [message("first", 1), message("second", 2)] });
		const pages = withLivePage([live], page({ hasMoreBefore: false, items: [message("second", 2), message("third", 3)] }));
		expect(mergeConversationPages(pages)?.items.map((item) => item.id)).toEqual(["second", "third"]);
	});

	it("refuses an older page asked for from a cursor a gap refresh has since moved", () => {
		const live = page({ oldestSequence: 3, hasMoreBefore: true, items: [message("third", 3), message("fourth", 4)] });
		const afterGap = withLivePage([live], page({ oldestSequence: 7, hasMoreBefore: true, items: [message("seventh", 7), message("eighth", 8)] }));
		const stale = page({ oldestSequence: 1, hasMoreBefore: false, items: [message("first", 1), message("second", 2)] });
		expect(olderPageFits(afterGap, stale, 3)).toBe(false);
		expect(olderPageFits([live], stale, 3)).toBe(true);
	});

	it("refuses an older page that loaded for a branch no longer active", () => {
		expect(olderPageFits([page({ activeBranchId: "child" })], page({ activeBranchId: "root" }))).toBe(false);
		expect(olderPageFits([page({ activeBranchId: "child" })], page({ activeBranchId: "child" }))).toBe(true);
		expect(olderPageFits([], page())).toBe(false);
	});
});

describe("mobile conversation reopen cache", () => {
	it("retains multiple lightweight sessions within the mobile memory budget", () => {
		const createMobileCache = (
			snapshotModule as unknown as {
				createMobileConversationPageCache?: (weigh: (page: ConversationPage) => number) => ReturnType<typeof createConversationPageCache>;
			}
		).createMobileConversationPageCache;
		const cache = createMobileCache?.(() => 1);
		for (let index = 1; index <= 5; index += 1) {
			cache?.set(`session-${index}`, [page({ sessionId: `session-${index}` })]);
		}

		expect(cache?.get("session-1")?.[0]?.sessionId).toBe("session-1");
		expect(cache?.get("session-5")?.[0]?.sessionId).toBe("session-5");
	});

	it("starts with cached content visible while the live page revalidates", () => {
		const cache = createConversationPageCache(2);
		const live = page({ items: [{ kind: "message", id: "m1", sequence: 1, revision: 1, role: "assistant", origin: "provider", text: "Cached", streaming: false, createdAt: "2026-01-01" }] });
		cache.set("server/session-1", [live]);

		expect(cachedConversationState(cache, "server/session-1")).toEqual({
			pages: [live],
			loading: false,
		});
	});

	it("reuses only the live page instead of retaining expanded history", () => {
		const cache = createConversationPageCache(2);
		const live = page({ oldestSequence: 50, hasMoreBefore: true });
		const history = page({ oldestSequence: 1, hasMoreBefore: false });

		cache.set("server/session-1", [live, history]);

		expect(cache.get("server/session-1")).toEqual([live]);
	});

	it("puts a conversation back in the cache on an unchanged refresh once another evicted it", () => {
		const cache = createConversationPageCache(1);
		const pages = [page({ sessionId: "session-1" })];
		cache.set("session-1", pages);
		cache.set("session-2", [page({ sessionId: "session-2" })]);
		expect(cache.get("session-1")).toBeUndefined();

		// The refresh found nothing new: the same pages are shown again.
		cacheConversationPages(cache, "session-1", pages, pages);

		expect(cache.get("session-1")?.[0]).toBe(pages[0]);
	});

	it("skips the write when nothing changed and the cache still holds the conversation", () => {
		const inner = createConversationPageCache(2);
		let writes = 0;
		const cache = { get: inner.get, set: (key: string, value: ConversationPage[]) => { writes += 1; inner.set(key, value); } };
		const pages = [page({ sessionId: "session-1" })];
		cacheConversationPages(cache, "session-1", [], pages);
		cacheConversationPages(cache, "session-1", pages, pages);
		expect(writes).toBe(1);

		const changed = [page({ sessionId: "session-1", latestSequence: 9 })];
		cacheConversationPages(cache, "session-1", pages, changed);
		expect(writes).toBe(2);
		expect(inner.get("session-1")?.[0]).toBe(changed[0]);
	});

	it("evicts the least recently used session when bounded", () => {
		const cache = createConversationPageCache(2);
		cache.set("session-1", [page({ sessionId: "session-1" })]);
		cache.set("session-2", [page({ sessionId: "session-2" })]);
		cache.get("session-1");
		cache.set("session-3", [page({ sessionId: "session-3" })]);

		expect(cache.get("session-1")?.[0]?.sessionId).toBe("session-1");
		expect(cache.get("session-2")).toBeUndefined();
		expect(cache.get("session-3")?.[0]?.sessionId).toBe("session-3");
	});

	it("evicts retained pages by memory weight before the entry limit", () => {
		const cache = createConversationPageCache(3, 10, (value) => value.sessionId === "small" ? 4 : 7);
		cache.set("large", [page({ sessionId: "large" })]);
		cache.set("small", [page({ sessionId: "small" })]);

		expect(cache.get("large")).toBeUndefined();
		expect(cache.get("small")?.[0]?.sessionId).toBe("small");
	});

	it("does not retain a single page larger than the memory budget", () => {
		const cache = createConversationPageCache(3, 5, () => 6);
		cache.set("oversized", [page({ sessionId: "oversized" })]);

		expect(cache.get("oversized")).toBeUndefined();
	});
});

describe("streaming text changes", () => {
	const user = { kind: "message" as const, id: "m1", sequence: 1, revision: 1, role: "user" as const, origin: "human" as const, text: "Fix it", streaming: false, createdAt: "2026-01-01" };
	const reply = { kind: "message" as const, id: "m2", sequence: 2, revision: 3, role: "assistant" as const, origin: "provider" as const, text: "On it", streaming: true, createdAt: "2026-01-01" };
	const turn = { id: "t", state: "running" as const, requestedAt: "2026-01-01" };
	const before = page({ latestSequence: 2, items: [user, reply], turns: [turn] });
	const grown = { ...reply, revision: 4, text: "On it, reading" };

	it("names the replies when their text is all that grew", () => {
		const next = page({ latestSequence: 3, items: [user, grown], turns: [turn] });
		expect(streamingTextChanges(before, next)).toEqual([grown]);
	});

	it("is null for anything more than that", () => {
		const finished = { ...grown, streaming: false };
		expect(streamingTextChanges(before, page({ latestSequence: 2, items: [user, finished], turns: [turn] }))).toBeNull();
		expect(streamingTextChanges(before, page({ latestSequence: 2, items: [user, grown, { ...user, id: "m3", sequence: 3 }], turns: [turn] }))).toBeNull();
		expect(streamingTextChanges(before, page({ latestSequence: 2, items: [user, grown], turns: [{ ...turn, state: "completed" }] }))).toBeNull();
		expect(streamingTextChanges(before, page({ latestSequence: 2, items: [user, grown], turns: [turn], controller: { state: "busy" } }))).toBeNull();
		expect(streamingTextChanges(before, page({ latestSequence: 2, items: [user, { ...grown, senderLabel: "Codex" }], turns: [turn] }))).toBeNull();
		// A blank streaming placeholder gaining its first visible text mounts the reply row.
		const blank = page({ latestSequence: 2, items: [user, { ...reply, text: "   " }], turns: [turn] });
		expect(streamingTextChanges(blank, page({ latestSequence: 2, items: [user, grown], turns: [turn] }))).toBeNull();
		// So does an ellipsis or a tag an orchestrator's chat hides, once words follow it. Other chats show both, so blank text gaining one counts too.
		for (const [was, now] of [["...", "...\n\nUse"], ["…\n\n[n", "…\n\n[now] Use"], ["[now] ", "[now] Use"], ["", "..."], ["", "[di"]]) {
			const waiting = page({ latestSequence: 2, items: [user, { ...reply, text: was }], turns: [turn] });
			expect(streamingTextChanges(waiting, page({ latestSequence: 2, items: [user, { ...grown, text: now }], turns: [turn] }))).toBeNull();
		}
		// Nothing changed at all is not a streaming change either.
		expect(streamingTextChanges(before, before)).toBeNull();
	});
});

describe("page weight", () => {
	it("weighs a row again only once it is a new object", () => {
		const reply = { kind: "message" as const, id: "m", sequence: 1, revision: 1, role: "assistant" as const, origin: "provider" as const, text: "short", streaming: true, createdAt: "2026-01-01" };
		const before = page({ items: [reply] });
		const weight = estimatePageBytes(before);
		expect(estimatePageBytes(page({ items: [reply] }))).toBe(weight);
		const grown = page({ items: [{ ...reply, revision: 2, text: "short, and then a good deal longer" }] });
		expect(estimatePageBytes(grown) - weight).toBe(("short, and then a good deal longer".length - "short".length) * 2);
	});
});
