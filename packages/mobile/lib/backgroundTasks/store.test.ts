import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";
import type { BackgroundTask, BackgroundTaskReading } from "./api";

const api = vi.hoisted(() => ({
	getBackgroundTasks: vi.fn(),
	stopBackgroundTask: vi.fn(),
	getBackgroundTaskOutput: vi.fn(),
}));
vi.mock("./api", () => api);

import {
	FAST_POLL_MS,
	SLOW_POLL_MS,
	STOP_ERROR_MS,
	STOP_SETTLE_MS,
	acknowledgeFailedTask,
	outputKey,
	readOutput,
	readSessionTasks,
	readTaskOutput,
	resetBackgroundTasks,
	sessionTasksKey,
	stopSessionTask,
	subscribeSessionTasks,
	watchSessionTasks,
} from "./store";

const config = { host: "studio.local" } as unknown as ServerConfig;
const key = sessionTasksKey("machine", "s1");
const task = (overrides: Partial<BackgroundTask> = {}): BackgroundTask => ({ id: "t1", kind: "shell", description: "npm test", state: "running", stoppable: true, ...overrides });
const reading = (tasks: BackgroundTask[], availability: BackgroundTaskReading["availability"] = "ready"): BackgroundTaskReading => ({ sessionId: "s1", availability, tasks });
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
	vi.useFakeTimers();
	api.getBackgroundTasks.mockReset().mockResolvedValue(reading([task()]));
	api.stopBackgroundTask.mockReset().mockResolvedValue(undefined);
	api.getBackgroundTaskOutput.mockReset();
});

afterEach(() => {
	resetBackgroundTasks();
	vi.useRealTimers();
});

describe("watchSessionTasks", () => {
	it("reads at once, then every 5 s, and stops when nothing watches", async () => {
		const release = watchSessionTasks(key, config, "s1", false);
		await settle();
		expect(api.getBackgroundTasks).toHaveBeenCalledTimes(1);
		expect(readSessionTasks(key).entries.map((entry) => entry.task.id)).toEqual(["t1"]);
		await vi.advanceTimersByTimeAsync(SLOW_POLL_MS);
		expect(api.getBackgroundTasks).toHaveBeenCalledTimes(2);
		release();
		await vi.advanceTimersByTimeAsync(SLOW_POLL_MS * 3);
		expect(api.getBackgroundTasks).toHaveBeenCalledTimes(2);
	});

	it("shares one poll between the strip and the task screen, fast while the screen watches", async () => {
		const strip = watchSessionTasks(key, config, "s1", false);
		await settle();
		const screen = watchSessionTasks(key, config, "s1", true);
		await settle();
		const afterJoin = api.getBackgroundTasks.mock.calls.length;
		await vi.advanceTimersByTimeAsync(FAST_POLL_MS);
		expect(api.getBackgroundTasks).toHaveBeenCalledTimes(afterJoin + 1);
		screen();
		await vi.advanceTimersByTimeAsync(FAST_POLL_MS);
		// Back to the strip's pace.
		expect(api.getBackgroundTasks).toHaveBeenCalledTimes(afterJoin + 1);
		await vi.advanceTimersByTimeAsync(SLOW_POLL_MS);
		expect(api.getBackgroundTasks).toHaveBeenCalledTimes(afterJoin + 2);
		strip();
	});

	it("keeps the rows and marks them stale when a read fails", async () => {
		const release = watchSessionTasks(key, config, "s1", false);
		await settle();
		api.getBackgroundTasks.mockRejectedValueOnce(new Error("offline"));
		await vi.advanceTimersByTimeAsync(SLOW_POLL_MS);
		expect(readSessionTasks(key)).toMatchObject({ stale: true, reading: reading([task()]) });
		await vi.advanceTimersByTimeAsync(SLOW_POLL_MS);
		expect(readSessionTasks(key).stale).toBe(false);
		release();
	});

	it("notifies only when the state changed", async () => {
		const listener = vi.fn();
		const unsubscribe = subscribeSessionTasks(key, listener);
		const release = watchSessionTasks(key, config, "s1", false);
		await settle();
		const calls = listener.mock.calls.length;
		await vi.advanceTimersByTimeAsync(SLOW_POLL_MS);
		expect(listener).toHaveBeenCalledTimes(calls);
		release();
		unsubscribe();
	});

	it("ends a live task when the agent stops reporting", async () => {
		const release = watchSessionTasks(key, config, "s1", false);
		await settle();
		api.getBackgroundTasks.mockResolvedValue(reading([], "unavailable"));
		await vi.advanceTimersByTimeAsync(SLOW_POLL_MS);
		expect(readSessionTasks(key).entries).toEqual([{ task: task(), ended: true }]);
		release();
	});
});

describe("stopSessionTask", () => {
	it("holds Stop until the task leaves the live set, and reads again at once", async () => {
		const release = watchSessionTasks(key, config, "s1", false);
		await settle();
		api.getBackgroundTasks.mockResolvedValue(reading([task({ state: "stopped" })]));
		stopSessionTask(key, "t1");
		expect(readSessionTasks(key).stopping.has("t1")).toBe(true);
		// A second tap while it is in flight sends nothing.
		stopSessionTask(key, "t1");
		await settle();
		expect(api.stopBackgroundTask).toHaveBeenCalledTimes(1);
		expect(api.stopBackgroundTask).toHaveBeenCalledWith(config, "s1", "t1");
		expect(readSessionTasks(key).stopping.has("t1")).toBe(false);
		expect(readSessionTasks(key).entries[0].task.state).toBe("stopped");
		release();
	});

	it("gives the button back after a while when the task keeps running", async () => {
		const release = watchSessionTasks(key, config, "s1", false);
		await settle();
		stopSessionTask(key, "t1");
		await settle();
		expect(readSessionTasks(key).stopping.has("t1")).toBe(true);
		await vi.advanceTimersByTimeAsync(STOP_SETTLE_MS);
		expect(readSessionTasks(key).stopping.has("t1")).toBe(false);
		release();
	});

	it("says a failed stop briefly", async () => {
		const release = watchSessionTasks(key, config, "s1", false);
		await settle();
		api.stopBackgroundTask.mockRejectedValueOnce(new Error("500"));
		stopSessionTask(key, "t1");
		await settle();
		expect(readSessionTasks(key)).toMatchObject({ stopFailed: "t1" });
		expect(readSessionTasks(key).stopping.has("t1")).toBe(false);
		await vi.advanceTimersByTimeAsync(STOP_ERROR_MS);
		expect(readSessionTasks(key).stopFailed).toBeUndefined();
		release();
	});
});

describe("acknowledgeFailedTask", () => {
	it("records a failed run once", () => {
		const failed = task({ state: "failed", runId: "r1" });
		acknowledgeFailedTask(key, failed);
		acknowledgeFailedTask(key, failed);
		expect(readSessionTasks(key).seenFailures).toEqual(["t1\nr1"]);
	});
});

describe("readTaskOutput", () => {
	it("lets only the newest read write, whichever settles last", async () => {
		let resolveOld!: (value: unknown) => void;
		api.getBackgroundTaskOutput
			.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
			.mockResolvedValueOnce({ sessionId: "s1", taskId: "t1", availability: "ready", output: "A\nB\n" });
		const old = readTaskOutput(config, key, "s1", task(), false);
		await readTaskOutput(config, key, "s1", task(), true);
		resolveOld({ sessionId: "s1", taskId: "t1", availability: "ready", output: "A\n" });
		await old;
		expect(readOutput(outputKey(key, "t1"))).toMatchObject({ error: false, output: { output: "A\nB\n" } });
	});

	it("keeps what was read when a later read fails", async () => {
		api.getBackgroundTaskOutput.mockResolvedValueOnce({ sessionId: "s1", taskId: "t1", availability: "ready", output: "hello\n" });
		await readTaskOutput(config, key, "s1", task(), false);
		api.getBackgroundTaskOutput.mockRejectedValueOnce(new Error("offline"));
		await readTaskOutput(config, key, "s1", task(), false);
		expect(readOutput(outputKey(key, "t1"))).toMatchObject({ error: true, output: { output: "hello\n" } });
	});
});
