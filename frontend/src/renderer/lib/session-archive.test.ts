import { beforeEach, describe, expect, it, vi } from "vitest";
import type { components } from "../../api/schema";
import {
	ARCHIVE_MAX_AGE_MS,
	archiveSummaryKey,
	markSessionArchiveStale,
	mergeLiveAndArchivedSessions,
	readSessionArchive,
	resetSessionArchive,
	responseSource,
	sessionArchiveNeedsRead,
} from "./session-archive";

type SessionView = components["schemas"]["ControllersSessionView"];

function session(id: string, projectId: string | undefined, createdAt: string, isTerminated = false): SessionView {
	return { id, projectId, createdAt, updatedAt: createdAt, isTerminated } as SessionView;
}

const summary = { total: 2, byProject: { a: 1, b: 1 } };

beforeEach(() => {
	resetSessionArchive();
});

describe("archiveSummaryKey", () => {
	it("is stable across project order and ignores empty projects", () => {
		expect(archiveSummaryKey({ total: 2, byProject: { b: 1, a: 1, c: 0 } })).toBe(archiveSummaryKey(summary));
		expect(archiveSummaryKey({ total: 2, byProject: { a: 2 } })).not.toBe(archiveSummaryKey(summary));
		expect(archiveSummaryKey(undefined)).toBeUndefined();
	});
});

describe("readSessionArchive", () => {
	it("reads once while the summary is unchanged", async () => {
		const read = vi.fn(async () => [session("x", "a", "2026-01-01T00:00:00Z", true)]);
		await readSessionArchive(summary, read, 0);
		await readSessionArchive({ total: 2, byProject: { b: 1, a: 1 } }, read, 1_000);
		expect(read).toHaveBeenCalledTimes(1);
	});

	it("reads again when the summary changes, after the max age, or with no summary", async () => {
		const read = vi.fn(async () => []);
		await readSessionArchive(summary, read, 0);
		await readSessionArchive({ total: 3, byProject: { a: 2, b: 1 } }, read, 1);
		expect(read).toHaveBeenCalledTimes(2);
		expect(sessionArchiveNeedsRead({ total: 3, byProject: { a: 2, b: 1 } }, ARCHIVE_MAX_AGE_MS)).toBe(false);
		expect(sessionArchiveNeedsRead({ total: 3, byProject: { a: 2, b: 1 } }, ARCHIVE_MAX_AGE_MS + 1)).toBe(true);
		expect(sessionArchiveNeedsRead(undefined, 2)).toBe(true);
	});

	it("is marked stale only by an event naming an archived session", async () => {
		await readSessionArchive(summary, async () => [session("old", "a", "2026-01-01T00:00:00Z", true)], 0);
		markSessionArchiveStale(["live"]);
		expect(sessionArchiveNeedsRead(summary, 1)).toBe(false);
		markSessionArchiveStale(["live", "old"]);
		expect(sessionArchiveNeedsRead(summary, 1)).toBe(true);
	});

	it("is marked stale by an event it cannot attribute", async () => {
		await readSessionArchive(summary, async () => [], 0);
		markSessionArchiveStale();
		expect(sessionArchiveNeedsRead(summary, 1)).toBe(true);
	});

	it("stays stale when it changed while a read was in flight", async () => {
		await readSessionArchive(summary, async () => [session("old", "a", "2026-01-01T00:00:00Z", true)], 0);
		markSessionArchiveStale(["old"]);
		let release!: () => void;
		const pending = readSessionArchive(summary, () => new Promise((resolve) => { release = () => resolve([session("old", "a", "2026-01-01T00:00:00Z", true)]); }), 1);
		markSessionArchiveStale(["old"]);
		release();
		await pending;
		expect(sessionArchiveNeedsRead(summary, 2)).toBe(true);
	});

	it("shares one read between concurrent callers", async () => {
		const read = vi.fn(async () => []);
		await Promise.all([readSessionArchive(summary, read, 0), readSessionArchive(summary, read, 0)]);
		expect(read).toHaveBeenCalledTimes(1);
	});

	it("keeps the last good archive when a read fails, and retries next time", async () => {
		const kept = [session("old", "a", "2026-01-01T00:00:00Z", true)];
		await readSessionArchive(summary, async () => kept, 0);
		markSessionArchiveStale();
		await expect(readSessionArchive(summary, async () => { throw new Error("boom"); }, 1)).resolves.toBe(kept);
		expect(sessionArchiveNeedsRead(summary, 2)).toBe(true);
	});

	it("lists no archived sessions when a first read fails, and reads again next time", async () => {
		await expect(readSessionArchive(summary, async () => { throw new Error("boom"); }, 0)).resolves.toEqual([]);
		expect(sessionArchiveNeedsRead(summary, 1)).toBe(true);
	});

	it("keeps an event that arrives during the first read", async () => {
		let release!: () => void;
		const pending = readSessionArchive(summary, () => new Promise((resolve) => { release = () => resolve([session("old", "a", "2026-01-01T00:00:00Z", true)]); }), 0);
		markSessionArchiveStale(["old"]);
		release();
		await pending;
		expect(sessionArchiveNeedsRead(summary, 1)).toBe(true);
	});

	it("keeps an event about a session the last cache did not hold while a re-read is in flight", async () => {
		await readSessionArchive(summary, async () => [session("old", "a", "2026-01-01T00:00:00Z", true)], 0);
		markSessionArchiveStale(["old"]);
		let release!: () => void;
		const newlyArchived = [session("old", "a", "2026-01-01T00:00:00Z", true), session("just-ended", "a", "2026-02-01T00:00:00Z", true)];
		const pending = readSessionArchive(summary, () => new Promise((resolve) => { release = () => resolve(newlyArchived); }), 1);
		markSessionArchiveStale(["just-ended"]);
		release();
		await pending;
		expect(sessionArchiveNeedsRead(summary, 2)).toBe(true);
	});

	it("does not let an older read that finishes late replace a newer one", async () => {
		const older = [session("old", "a", "2026-01-01T00:00:00Z", true)];
		const newer = [{ ...older[0]!, displayName: "renamed" }];
		let releaseOlder!: () => void;
		const first = readSessionArchive(summary, () => new Promise((resolve) => { releaseOlder = () => resolve(older); }), 0);
		markSessionArchiveStale(["old"]);
		const second = await readSessionArchive(summary, async () => newer, 1);
		releaseOlder();
		await expect(first).resolves.toBe(newer);
		expect(second).toBe(newer);
		// Later reads keep the newer archive while it is current.
		await expect(readSessionArchive(summary, async () => older, 2)).resolves.toBe(newer);
	});

	it("does not hand an older read another daemon's newer archive", async () => {
		const fromA = [session("a-old", "a", "2026-01-01T00:00:00Z", true)];
		const fromB = [session("b-old", "a", "2026-01-01T00:00:00Z", true)];
		let releaseA!: () => void;
		const first = readSessionArchive(summary, () => new Promise((resolve) => { releaseA = () => resolve(fromA); }), 0, "http://127.0.0.1:3001");
		await readSessionArchive(summary, async () => fromB, 1, "http://127.0.0.1:4001");
		releaseA();
		await expect(first).resolves.toBe(fromA);
		// The newer read stays the stored archive.
		expect(sessionArchiveNeedsRead(summary, 2, "http://127.0.0.1:4001")).toBe(false);
	});

	it("never reuses or falls back to another daemon's archive", async () => {
		const kept = [session("old", "a", "2026-01-01T00:00:00Z", true)];
		await readSessionArchive(summary, async () => kept, 0, "http://127.0.0.1:3001");
		expect(sessionArchiveNeedsRead(summary, 1, "http://127.0.0.1:3001")).toBe(false);
		expect(sessionArchiveNeedsRead(summary, 1, "http://127.0.0.1:4001")).toBe(true);
		await expect(readSessionArchive(summary, async () => { throw new Error("boom"); }, 1, "http://127.0.0.1:4001")).resolves.toEqual([]);
	});
});

describe("mergeLiveAndArchivedSessions", () => {
	it("keeps project then creation order, as the unfiltered list had it", () => {
		const live = [session("a-2", "a", "2026-02-01T00:00:00Z"), session("b-1", "b", "2026-01-15T00:00:00Z")];
		const archived = [
			session("standalone-1", undefined, "2026-01-01T00:00:00Z", true),
			session("a-1", "a", "2026-01-01T00:00:00Z", true),
			session("a-3", "a", "2026-03-01T00:00:00.5Z", true),
			session("b-2", "b", "2026-02-01T00:00:00Z", true),
		];
		expect(mergeLiveAndArchivedSessions(live, archived).map((s) => s.id)).toEqual(["standalone-1", "a-1", "a-2", "a-3", "b-1", "b-2"]);
	});

	it("takes a session in both lists from the live one", () => {
		const live = [session("a-1", "a", "2026-01-01T00:00:00Z")];
		const archived = [session("a-1", "a", "2026-01-01T00:00:00Z", true)];
		const merged = mergeLiveAndArchivedSessions(live, archived);
		expect(merged).toHaveLength(1);
		expect(merged[0]?.isTerminated).toBe(false);
	});
});

describe("responseSource", () => {
	it("names the daemon by origin", () => {
		expect(responseSource({ url: "http://127.0.0.1:3001/api/v1/sessions?active=true" } as Response)).toBe("http://127.0.0.1:3001");
		expect(responseSource(undefined)).toBe("");
		expect(responseSource({ url: "" } as Response)).toBe("");
	});
});
