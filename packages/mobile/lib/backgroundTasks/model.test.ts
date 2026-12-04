import { describe, expect, it } from "vitest";
import type { BackgroundTask, BackgroundTaskOutput } from "./api";
import {
	FINISHED_TASKS_KEPT,
	OutputUnavailableError,
	backgroundTaskNames,
	composerBackgroundTasks,
	composerTaskChip,
	elapsed,
	entryStateLabel,
	failedTaskKey,
	formatElapsed,
	mergeOutput,
	newestTasksFirst,
	supportsBackgroundTasks,
	syncTaskEntries,
	taskChipLabel,
	taskSummary,
	tickInterval,
	type TaskEntry,
} from "./model";

const task = (overrides: Partial<BackgroundTask> = {}): BackgroundTask => ({
	id: "t1",
	kind: "shell",
	description: "npm run dev",
	state: "running",
	...overrides,
});

const output = (overrides: Partial<BackgroundTaskOutput> = {}): BackgroundTaskOutput => ({
	sessionId: "s1",
	taskId: "t1",
	availability: "ready",
	output: "line one\n",
	...overrides,
});

describe("supportsBackgroundTasks", () => {
	it("is a machine's own live chat only", () => {
		expect(supportsBackgroundTasks({ mode: "chat" }, false)).toBe(true);
		expect(supportsBackgroundTasks({ mode: "chat" }, true)).toBe(false);
		expect(supportsBackgroundTasks({ mode: "tui" }, false)).toBe(false);
		expect(supportsBackgroundTasks({ mode: "chat", isTerminated: true }, false)).toBe(false);
		expect(supportsBackgroundTasks({ mode: "chat", isTerminal: true }, false)).toBe(false);
	});
});

describe("taskSummary", () => {
	it("names running work by its kind, as the desktop board does", () => {
		expect(taskSummary([])).toBeNull();
		expect(taskSummary([task({ state: "completed" })])).toBeNull();
		expect(taskSummary([task()])).toBe("1 shell still running");
		expect(taskSummary([task(), task({ id: "t2" })])).toBe("2 shells still running");
		expect(taskSummary([task({ kind: "agent" })])).toBe("1 background agent running");
		expect(taskSummary([task(), task({ id: "t2", kind: "agent" })])).toBe("2 background tasks running");
	});

	it("leaves paused work out", () => {
		expect(taskSummary([task({ state: "paused" })])).toBeNull();
	});
});

describe("backgroundTaskNames", () => {
	it("names a shell by what it does", () => {
		const dev = task({ description: "PORT=3000 npm run dev > /tmp/dev.log 2>&1" });
		expect(backgroundTaskNames([dev]).get(dev)).toBe("Dev server on port 3000");
	});

	it("falls back when there is no description", () => {
		const shell = task({ description: "" });
		const other = task({ id: "t2", kind: "other", description: " " });
		const names = backgroundTaskNames([shell, other]);
		expect(names.get(shell)).toBe("Shell");
		expect(names.get(other)).toBe("Background task");
	});

	it("tells like tasks apart by folder, and keeps the name while the row shows", () => {
		const front = task({ id: "a", description: "cd frontend && npm run dev" });
		const back = task({ id: "b", description: "cd backend && npm run dev" });
		const suffixes = new Map();
		const names = backgroundTaskNames([front, back], suffixes);
		expect(names.get(front)).toBe("Dev server · frontend");
		expect(names.get(back)).toBe("Dev server · backend");
		// The other one stopped: this one keeps the name it was shown with.
		expect(backgroundTaskNames([front], suffixes).get(front)).toBe("Dev server · frontend");
	});
});

describe("composerBackgroundTasks", () => {
	const reading = (tasks: BackgroundTask[]) => ({ sessionId: "s1", availability: "ready" as const, tasks });

	it("shows live shells and unseen failures, failures first, and no subagents", () => {
		const running = task({ id: "run" });
		const failed = task({ id: "fail", state: "failed" });
		const done = task({ id: "done", state: "completed" });
		const agent = task({ id: "agent", kind: "agent" });
		expect(composerBackgroundTasks(reading([running, failed, done, agent]))).toEqual([failed, running]);
	});

	it("drops a failure once its screen showed it, but not a rerun's", () => {
		const failed = task({ id: "fail", state: "failed", runId: "1" });
		expect(composerBackgroundTasks(reading([failed]), [failedTaskKey(failed)])).toEqual([]);
		const rerun = { ...failed, runId: "2" };
		expect(composerBackgroundTasks(reading([rerun]), [failedTaskKey(failed)])).toEqual([rerun]);
	});

	it("shows nothing without a reading, or when the agent can't report", () => {
		expect(composerBackgroundTasks(undefined)).toEqual([]);
		expect(composerBackgroundTasks({ sessionId: "s1", availability: "unavailable", tasks: [task()] })).toEqual([]);
	});
});

describe("composerTaskChip", () => {
	const reading = (tasks: BackgroundTask[]) => ({ sessionId: "s1", availability: "ready" as const, tasks });

	it("counts running and unseen failed tasks, and names the one task to open", () => {
		expect(composerTaskChip(reading([task()]), [], false)).toEqual({ running: 1, failed: 0, only: "t1" });
		const chip = composerTaskChip(reading([task(), task({ id: "t2", state: "failed" })]), [], false);
		expect(chip).toEqual({ running: 1, failed: 1 });
		expect(taskChipLabel(chip!)).toBe("1 running, 1 failed");
	});

	it("shows nothing with no work, or while the last read failed", () => {
		expect(composerTaskChip(reading([task({ state: "completed" })]), [], false)).toBeUndefined();
		expect(composerTaskChip(reading([task()]), [], true)).toBeUndefined();
		expect(composerTaskChip(undefined, [], false)).toBeUndefined();
	});
});

describe("elapsed", () => {
	it("formats seconds, minutes and hours", () => {
		expect(formatElapsed(38_000)).toBe("38s");
		expect(formatElapsed(12 * 60_000)).toBe("12m");
		expect(formatElapsed(65 * 60_000)).toBe("1h 5m");
		expect(formatElapsed(-5)).toBe("0s");
	});

	it("measures a live task to now and a finished one to its end", () => {
		const start = Date.parse("2026-11-30T10:00:00Z");
		expect(elapsed(task({ startedAt: "2026-11-30T10:00:00Z" }), start + 90_000)).toBe("1m");
		expect(elapsed(task({ state: "completed", startedAt: "2026-11-30T10:00:00Z", endedAt: "2026-11-30T10:00:20Z" }), start + 10 * 60_000)).toBe("20s");
		expect(elapsed(task(), start)).toBeNull();
	});

	it("ticks fast in a task's first minute, slowly after, never with nothing running", () => {
		const start = Date.parse("2026-11-30T10:00:00Z");
		const live = task({ startedAt: "2026-11-30T10:00:00Z" });
		expect(tickInterval([live], start + 10_000)).toBe(1_000);
		expect(tickInterval([live], start + 120_000)).toBe(10_000);
		expect(tickInterval([task({ state: "completed", startedAt: "2026-11-30T10:00:00Z" })], start)).toBeNull();
	});
});

describe("syncTaskEntries", () => {
	it("adds new tasks, updates known ones and keeps the list when nothing changed", () => {
		const first = syncTaskEntries([], [task()]);
		expect(first).toEqual([{ task: task() }]);
		expect(syncTaskEntries(first, [task()])).toBe(first);
		const done = task({ state: "completed" });
		expect(syncTaskEntries(first, [done])).toEqual([{ task: done }]);
	});

	it("marks a live task that left the reading as ended, and keeps a finished one as it was", () => {
		const finished = task({ id: "f", state: "completed" });
		const entries = syncTaskEntries([], [task(), finished]);
		expect(syncTaskEntries(entries, [])).toEqual([{ task: task(), ended: true }, { task: finished }]);
	});

	it("leaves subagents out", () => {
		expect(syncTaskEntries([], [task({ kind: "agent" })])).toEqual([]);
	});

	it("keeps at most the cap of finished tasks, dropping the oldest, never the open one", () => {
		const finished = Array.from({ length: FINISHED_TASKS_KEPT + 2 }, (_, i) => task({
			id: `f${i}`,
			state: "completed",
			endedAt: new Date(Date.UTC(2026, 10, 30, 10, i)).toISOString(),
		}));
		let entries: readonly TaskEntry[] = syncTaskEntries([], finished);
		// They leave the reading; the oldest but one is open on screen.
		entries = syncTaskEntries(entries, [], "f1");
		const ids = entries.map((entry) => entry.task.id);
		expect(ids).toHaveLength(FINISHED_TASKS_KEPT);
		expect(ids).not.toContain("f0");
		expect(ids).not.toContain("f2");
		expect(ids).toContain("f1");
	});
});

describe("newestTasksFirst and entryStateLabel", () => {
	it("orders by start, untimed tasks last, newest seen first", () => {
		const old = { task: task({ id: "old", startedAt: "2026-11-30T09:00:00Z" }) };
		const recent = { task: task({ id: "new", startedAt: "2026-11-30T10:00:00Z" }) };
		const untimedA = { task: task({ id: "a" }) };
		const untimedB = { task: task({ id: "b" }) };
		expect(newestTasksFirst([old, untimedA, recent, untimedB]).map((entry) => entry.task.id)).toEqual(["new", "old", "b", "a"]);
	});

	it("says Ended for a task that left without an outcome", () => {
		expect(entryStateLabel({ task: task(), ended: true })).toBe("Ended");
		expect(entryStateLabel({ task: task({ state: "failed" }) })).toBe("Failed");
	});
});

describe("mergeOutput", () => {
	it("takes a fresh read, and keeps the same object when nothing changed", () => {
		const first = mergeOutput(undefined, output(), { over: false });
		expect(first.output).toBe("line one\n");
		expect(mergeOutput(first, output(), { over: false })).toBe(first);
	});

	it("keeps this run's output when the task ID names a newer run", () => {
		const mine = mergeOutput(undefined, output({ runId: "1" }), { runId: "1", over: false });
		expect(mergeOutput(mine, output({ runId: "2", output: "other run" }), { runId: "1", over: false })).toBe(mine);
		expect(mergeOutput(undefined, output({ runId: "2" }), { runId: "1", over: false }).availability).toBe("unavailable");
	});

	it("keeps the last read once the task is over, and fails the read while it runs", () => {
		const read = mergeOutput(undefined, output(), { over: false });
		const gone = output({ availability: "unavailable", output: "" });
		expect(() => mergeOutput(read, gone, { over: false })).toThrow(OutputUnavailableError);
		const kept = mergeOutput(read, gone, { over: true });
		expect(kept).toMatchObject({ output: "line one\n", lastRead: true });
		expect(mergeOutput(kept, gone, { over: true })).toBe(kept);
	});

	it("keeps a log the daemon left out, followed by what the task printed since", () => {
		const log = mergeOutput(undefined, output({ output: "log line" }), { over: false });
		const next = mergeOutput(log, output({ output: "\nown line\n", logOmitted: true }), { over: false });
		expect(next).toMatchObject({ output: "log line\nown line", keptLog: "log line" });
		expect(mergeOutput(log, output({ output: "", logOmitted: true }), { over: false }).output).toBe("log line");
	});
});
