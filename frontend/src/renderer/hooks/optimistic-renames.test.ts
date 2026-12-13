// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	beginOptimisticRename,
	hasOptimisticRenames,
	isOptimisticRenameTracked,
	optimisticRenamesVersion,
	queueRenameWrite,
	RENAME_WRITE_WAIT_MS,
	renamedTitle,
	renameReadStarted,
	resetOptimisticRenamesForTest,
	settleOptimisticRename,
	subscribeOptimisticRenames,
} from "./optimistic-renames";

const KEY = "session:local:s-1";

beforeEach(() => resetOptimisticRenamesForTest());

describe("optimistic renames", () => {
	it("tells subscribers synchronously, so lists redraw with the editor closing", () => {
		const seen: number[] = [];
		const unsubscribe = subscribeOptimisticRenames(() => seen.push(optimisticRenamesVersion()));
		beginOptimisticRename(KEY, "New", "Old");
		expect(seen).toHaveLength(1);
		expect(renamedTitle(KEY)).toBe("New");
		unsubscribe();
	});

	it("shows the new title over any read while the rename is in flight", () => {
		const before = renameReadStarted();
		beginOptimisticRename(KEY, "New", "Old");
		const during = renameReadStarted();
		expect(renamedTitle(KEY, before)).toBe("New");
		expect(renamedTitle(KEY, during)).toBe("New");
	});

	it("keeps an acknowledged title over reads begun before the acknowledgement only", () => {
		const token = beginOptimisticRename(KEY, "New", "Old");
		const staleRead = renameReadStarted();
		expect(settleOptimisticRename(KEY, token, true)).toEqual({ title: "New", latest: true });
		const freshRead = renameReadStarted();

		expect(renamedTitle(KEY)).toBeUndefined();
		expect(renamedTitle(KEY, staleRead)).toBe("New");
		// A read begun after the acknowledgement is the server's answer, even a different name.
		expect(renamedTitle(KEY, freshRead)).toBeUndefined();
	});

	it("never lets an older rename's answer replace a newer title", () => {
		const first = beginOptimisticRename(KEY, "First", "Old");
		const second = beginOptimisticRename(KEY, "Second", "Old");

		expect(settleOptimisticRename(KEY, first, true)).toEqual({ title: "Second", latest: false });
		expect(renamedTitle(KEY)).toBe("Second");
		expect(settleOptimisticRename(KEY, second, true)).toEqual({ title: "Second", latest: true });
	});

	it("ignores an older answer that lands after the newer one", () => {
		const first = beginOptimisticRename(KEY, "First", "Old");
		const second = beginOptimisticRename(KEY, "Second", "Old");
		const staleRead = renameReadStarted();

		expect(settleOptimisticRename(KEY, second, true)?.latest).toBe(true);
		expect(settleOptimisticRename(KEY, first, true)).toBeUndefined();
		expect(renamedTitle(KEY, staleRead)).toBe("Second");
	});

	it("rolls a failure back to the title from before when nothing else is in flight", () => {
		const read = renameReadStarted();
		const token = beginOptimisticRename(KEY, "New", "Old");

		expect(settleOptimisticRename(KEY, token, false)).toEqual({ title: "Old", latest: true });
		expect(isOptimisticRenameTracked(KEY)).toBe(false);
		expect(renamedTitle(KEY, read)).toBeUndefined();
	});

	it("rolls a failure back to the rename still in flight before it", () => {
		const first = beginOptimisticRename(KEY, "First", "Old");
		const second = beginOptimisticRename(KEY, "Second", "Old");

		expect(settleOptimisticRename(KEY, second, false)).toEqual({ title: "First", latest: true });
		expect(renamedTitle(KEY)).toBe("First");
		expect(settleOptimisticRename(KEY, first, true)).toEqual({ title: "First", latest: true });
	});

	it("keeps the newer title when a superseded rename fails", () => {
		const first = beginOptimisticRename(KEY, "First", "Old");
		beginOptimisticRename(KEY, "Second", "Old");

		expect(settleOptimisticRename(KEY, first, false)).toEqual({ title: "Second", latest: false });
		expect(renamedTitle(KEY)).toBe("Second");
	});

	it("rolls a failure back to the last acknowledged title", () => {
		const first = beginOptimisticRename(KEY, "First", "Old");
		const staleRead = renameReadStarted();
		settleOptimisticRename(KEY, first, true);
		const second = beginOptimisticRename(KEY, "Second", "First");
		const laterRead = renameReadStarted();

		expect(settleOptimisticRename(KEY, second, false)).toEqual({ title: "First", latest: true });
		// A read begun before the first acknowledgement still shows it; a later one is the server's.
		expect(renamedTitle(KEY, staleRead)).toBe("First");
		expect(renamedTitle(KEY, laterRead)).toBeUndefined();
	});

	it("rolls a failure back to a name given elsewhere since the last acknowledgement", () => {
		settleOptimisticRename(KEY, beginOptimisticRename(KEY, "First", "Old"), true);
		// Renamed to "Elsewhere" from the CLI; a read showed it, then the user renames again.
		const token = beginOptimisticRename(KEY, "Third", "Elsewhere");

		expect(settleOptimisticRename(KEY, token, false)).toEqual({ title: "Elsewhere", latest: true });
	});

	it("records the name the server kept when it differs from the one sent", () => {
		const token = beginOptimisticRename(KEY, "New", "Old");
		const staleRead = renameReadStarted();

		expect(settleOptimisticRename(KEY, token, true, "New (2)")).toEqual({ title: "New (2)", latest: true });
		expect(renamedTitle(KEY, staleRead)).toBe("New (2)");
		// A later failure rolls back to the stored name, not the one sent.
		const next = beginOptimisticRename(KEY, "Newer", "New (2)");
		expect(settleOptimisticRename(KEY, next, false)?.title).toBe("New (2)");
	});

	it("keeps keys apart", () => {
		beginOptimisticRename(KEY, "New", "Old");
		expect(renamedTitle("session:local:s-2")).toBeUndefined();
	});

	it("reports no renames once an acknowledged one is past its retention", () => {
		vi.useFakeTimers();
		try {
			settleOptimisticRename(KEY, beginOptimisticRename(KEY, "New", "Old"), true);
			expect(hasOptimisticRenames()).toBe(true);
			vi.advanceTimersByTime(120_001);
			expect(hasOptimisticRenames()).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("rename writes", () => {
	it("sends one key's writes in order, each after the last has settled either way", async () => {
		const sent: string[] = [];
		let failFirst!: (error: Error) => void;
		const first = queueRenameWrite(KEY, () => {
			sent.push("first");
			return new Promise<void>((_resolve, reject) => { failFirst = reject; });
		});
		const second = queueRenameWrite(KEY, async () => { sent.push("second"); });
		const other = queueRenameWrite("session:local:s-2", async () => { sent.push("other"); });

		// The first runs at once and synchronously; another key does not wait.
		expect(sent).toEqual(["first", "other"]);
		await other;
		expect(sent).toEqual(["first", "other"]);

		failFirst(new Error("boom"));
		await expect(first).rejects.toThrow("boom");
		await second;
		expect(sent).toEqual(["first", "other", "second"]);

		// A failed or finished queue never holds a later write back.
		const write = vi.fn(async () => undefined);
		void queueRenameWrite(KEY, write);
		await vi.waitFor(() => expect(write).toHaveBeenCalled());
	});

	it("stops waiting for a write that has stalled, so a later rename still goes out", async () => {
		vi.useFakeTimers();
		try {
			const sent: string[] = [];
			// The first request never answers (a dropped tunnel, say).
			void queueRenameWrite(KEY, () => {
				sent.push("stalled");
				return new Promise<void>(() => {});
			});
			const retry = queueRenameWrite(KEY, async () => { sent.push("retry"); });

			await vi.advanceTimersByTimeAsync(RENAME_WRITE_WAIT_MS - 1);
			expect(sent).toEqual(["stalled"]);
			await vi.advanceTimersByTimeAsync(1);
			await retry;
			expect(sent).toEqual(["stalled", "retry"]);
		} finally {
			vi.useRealTimers();
		}
	});
});
