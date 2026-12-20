import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setEventsConnectionState } from "../lib/events-connection";
import { useBackgroundTaskOutput, useBackgroundTasks, useReleaseTaskOutputs, useStopBackgroundTask } from "./useBackgroundTasks";

const { getMock, postMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn() }));
vi.mock("../lib/api-client", () => ({ apiClient: { GET: getMock, POST: postMock } }));

describe("background task queries", () => {
	beforeEach(() => vi.clearAllMocks());
	it("does not inspect a remote, terminated, or otherwise disabled session", () => {
		function Disabled() { useBackgroundTasks("s", false); return null; }
		const client = new QueryClient();
		const view = render(<QueryClientProvider client={client}><Disabled /></QueryClientProvider>);
		expect(getMock).not.toHaveBeenCalled();
		view.unmount();
		client.clear();
	});

	it("never presents a shell task's description as its command", async () => {
		getMock.mockResolvedValue({ data: { sessionId: "s", availability: "ready", controllerGeneration: "g", tasks: [
			{ id: "claude", kind: "shell", description: "Start the dev server", state: "running" },
			{ id: "codex", kind: "shell", description: "npm run dev", command: "npm run dev", state: "running" },
		] } });
		function Commands() {
			const { data } = useBackgroundTasks("s", true);
			return <span>{data ? data.tasks.map((task) => `${task.id}:${task.command ?? "none"}`).join(",") : "loading"}</span>;
		}
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(<QueryClientProvider client={client}><Commands /></QueryClientProvider>);
		expect(await screen.findByText("claude:none,codex:npm run dev")).toBeVisible();
		view.unmount();
		client.clear();
	});

	it("reads a chat that reports task changes once a minute and when a finished task leaves the list", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		setEventsConnectionState("connected");
		const reading = { sessionId: "s", availability: "partial", tasks: [] };
		getMock.mockResolvedValue({ data: { ...reading, watching: true } });
		function Consumer() {
			const query = useBackgroundTasks("s", true, true);
			return <span>{query.data?.watching ? "watching" : "polling"}</span>;
		}
		const client = new QueryClient();
		const view = render(<QueryClientProvider client={client}><Consumer /></QueryClientProvider>);
		try {
			await waitFor(() => expect(screen.getByText("watching")).toBeVisible());
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			expect(getMock).toHaveBeenCalledTimes(11);
			getMock.mockResolvedValue({ data: { ...reading, availability: "ready", watching: true, tasks: [
				{ id: "t", kind: "shell", state: "completed", endedAt: new Date(Date.now() - 10_000).toISOString() },
			] } });
			await act(() => client.invalidateQueries({ queryKey: ["background-tasks", "s"] }));
			getMock.mockClear();
			getMock.mockResolvedValue({ data: { ...reading, watching: true } });
			await vi.advanceTimersByTimeAsync(19_000);
			expect(getMock).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(2_000);
			expect(getMock).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(getMock).toHaveBeenCalledTimes(2);

			act(() => setEventsConnectionState("disconnected"));
			getMock.mockClear();
			await vi.advanceTimersByTimeAsync(59_000);
			expect(getMock).toHaveBeenCalledTimes(29);
			// A provider without change notices is still read on a timer.
			getMock.mockResolvedValue({ data: reading });
			await vi.advanceTimersByTimeAsync(2_000);
			act(() => setEventsConnectionState("connected"));
			getMock.mockClear();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(getMock).toHaveBeenCalledTimes(30);
			// So is a chat with no readable provider, between changes to its session.
			getMock.mockResolvedValue({ data: { ...reading, availability: "unavailable" } });
			await vi.advanceTimersByTimeAsync(2_000);
			getMock.mockClear();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(getMock).toHaveBeenCalledTimes(1);
		} finally {
			view.unmount();
			client.clear();
			setEventsConnectionState("idle");
			vi.useRealTimers();
		}
	});

	it("counts the minute from the daemon's last sample, not from a read its copy answered", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		setEventsConnectionState("connected");
		// Like the daemon: answers from one sample for 45 s and drops a task 30 s after it ended.
		const ended = Date.now();
		let sampled = ended;
		getMock.mockImplementation(async () => {
			if (Date.now() - sampled >= 45_000) sampled = Date.now();
			const done = { id: "done", kind: "shell", state: "completed", endedAt: new Date(ended).toISOString() };
			return { data: {
				sessionId: "s", availability: "ready", watching: true, observedAt: new Date(sampled).toISOString(),
				tasks: [{ id: "dev", kind: "shell", state: "running" }, ...(Date.now() - ended < 30_000 ? [done] : [])],
			} };
		});
		function Consumer() {
			return <span>{useBackgroundTasks("s", true).data ? "read" : "loading"}</span>;
		}
		const client = new QueryClient();
		const view = render(<QueryClientProvider client={client}><Consumer /></QueryClientProvider>);
		try {
			await waitFor(() => expect(screen.getByText("read")).toBeVisible());
			await vi.advanceTimersByTimeAsync(31_000);
			expect(getMock).toHaveBeenCalledTimes(2);
			expect(sampled).toBe(ended);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(getMock).toHaveBeenCalledTimes(3);
			expect(sampled).toBeGreaterThan(ended);
		} finally {
			view.unmount();
			client.clear();
			setEventsConnectionState("idle");
			vi.useRealTimers();
		}
	});

	it("does not redraw its readers when a new sample reports the same tasks", async () => {
		let sample = 0;
		getMock.mockImplementation(async () => ({ data: {
			sessionId: "s", availability: "ready", controllerGeneration: "g", watching: true,
			observedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, ++sample)).toISOString(),
			tasks: [{ id: "dev", kind: "shell", state: "running" }],
		} }));
		const readings: unknown[] = [];
		function Consumer() {
			const { data } = useBackgroundTasks("s", true);
			readings.push(data);
			return <span>{data ? data.tasks.map((task) => task.id).join(",") : "loading"}</span>;
		}
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(<QueryClientProvider client={client}><Consumer /></QueryClientProvider>);
		try {
			expect(await screen.findByText("dev")).toBeVisible();
			const rendersAfterFirstRead = readings.length;
			const first = readings.at(-1);
			await act(() => client.refetchQueries({ queryKey: ["background-tasks", "s"] }));
			await act(() => client.refetchQueries({ queryKey: ["background-tasks", "s"] }));
			// Query notifies its readers on a timer after the fetch settles.
			await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
			expect(getMock).toHaveBeenCalledTimes(3);
			expect(readings.length).toBe(rendersAfterFirstRead);
			expect(readings.at(-1)).toBe(first);
			// The cache keeps the sample time the next read is scheduled from.
			expect(client.getQueryData<{ observedAt?: string }>(["background-tasks", "s"])?.observedAt).toBe(new Date(Date.UTC(2026, 0, 1, 0, 0, 3)).toISOString());
		} finally {
			view.unmount();
			client.clear();
		}
	});

	it("rechecks a host that has no background task endpoint once a minute", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		getMock.mockResolvedValue({ error: { message: "not found" }, response: { status: 404 } });
		function Consumer() {
			const query = useBackgroundTasks("s", true);
			return <span>{query.isError ? "unavailable" : "loading"}</span>;
		}
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(<QueryClientProvider client={client}><Consumer /></QueryClientProvider>);
		await waitFor(() => expect(screen.getByText("unavailable")).toBeVisible());
		await vi.advanceTimersByTimeAsync(20_000);
		expect(getMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(40_000);
		expect(getMock).toHaveBeenCalledTimes(2);
		view.unmount();
		client.clear();
		vi.useRealTimers();
	});

	it.each([
		[{ status: "ok" }],
		[{ sessionId: "s", availability: "ready", tasks: null }],
		[{ sessionId: "s", availability: "ready", tasks: [null] }],
		[{ sessionId: "s", availability: "ready", tasks: ["bad"] }],
	])("treats a malformed response as a query error without breaking Chat", async (data) => {
		getMock.mockResolvedValue({ data });
		function Consumer() {
			const query = useBackgroundTasks("s", true);
			return <span>{query.isError ? "unavailable" : "loading"}</span>;
		}
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(<QueryClientProvider client={client}><Consumer /></QueryClientProvider>);
		await waitFor(() => expect(screen.getByText("unavailable")).toBeVisible());
		expect(getMock).toHaveBeenCalledTimes(1);
		view.unmount();
		client.clear();
	});
});

describe("a background task's output", () => {
	beforeEach(() => vi.clearAllMocks());
	function Output({ runId = "r1", over = true }: { runId?: string; over?: boolean }) {
		const query = useBackgroundTaskOutput("s", "dev", runId, { enabled: true, live: false, over });
		const error = query.isError ? ":error" : "";
		return <span>{query.data ? `${query.data.availability}:${query.data.output}:${query.data.lastRead ? "last" : "live"}${error}` : "loading"}</span>;
	}
	const reply = (availability: string, output: string) => ({ data: { sessionId: "s", taskId: "dev", availability, output } });

	it("rechecks a live task's output once a minute on a host without the output route", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		getMock.mockResolvedValue({ error: { message: "not found" }, response: { status: 404 } });
		function Live() {
			const query = useBackgroundTaskOutput("s", "dev", "r1", { enabled: true, live: true, over: false });
			return <span>{query.isError ? "unavailable" : "loading"}</span>;
		}
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(<QueryClientProvider client={client}><Live /></QueryClientProvider>);
		await waitFor(() => expect(screen.getByText("unavailable")).toBeVisible());
		await vi.advanceTimersByTimeAsync(5_000);
		expect(getMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(55_000);
		expect(getMock).toHaveBeenCalledTimes(2);
		view.unmount();
		client.clear();
		vi.useRealTimers();
	});

	it("keeps the last output read when the daemon no longer has it, across remounts", async () => {
		getMock.mockResolvedValueOnce(reply("ready", "ready on :3000"));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(<QueryClientProvider client={client}><Output /></QueryClientProvider>);
		await screen.findByText("ready:ready on :3000:live");
		// The chat ended: the daemon answers unavailable.
		getMock.mockResolvedValue(reply("unavailable", ""));
		await client.refetchQueries();
		await screen.findByText("ready:ready on :3000:last");
		// Never collected, so reopening it minutes later still shows it.
		expect(client.getQueryCache().find({ queryKey: ["background-task-output", "s", "dev", "r1"] })?.gcTime).toBe(Infinity);
		// Reopening the task later still shows it.
		view.unmount();
		const again = render(<QueryClientProvider client={client}><Output /></QueryClientProvider>);
		await client.refetchQueries();
		await screen.findByText("ready:ready on :3000:last");
		again.unmount();
		client.clear();
		// Nothing read before: unavailable stays unavailable.
		const fresh = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={fresh}><Output /></QueryClientProvider>);
		await screen.findByText("unavailable::live");
		fresh.clear();
	});

	it("treats an unavailable read of a running task as a failed poll, and never shows another run's output", async () => {
		getMock.mockResolvedValueOnce(reply("ready", "watching"));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(<QueryClientProvider client={client}><Output over={false} /></QueryClientProvider>);
		await screen.findByText("ready:watching:live");
		getMock.mockResolvedValue(reply("unavailable", ""));
		await client.refetchQueries();
		// Still running: the output read so far stays, not marked last read.
		await screen.findByText("ready:watching:live:error");
		view.unmount();
		// A rerun under the same task id starts with nothing read.
		render(<QueryClientProvider client={client}><Output runId="r2" /></QueryClientProvider>);
		await screen.findByText("unavailable::live");
		client.clear();
	});

	it("never stores a newer run's output under the run it was read for", async () => {
		getMock.mockResolvedValueOnce({ data: { ...reply("ready", "first run ready").data, runId: "r1" } });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(<QueryClientProvider client={client}><Output over={false} /></QueryClientProvider>);
		await screen.findByText("ready:first run ready:live");
		// The provider reused the task ID: the daemon now reads run r2.
		getMock.mockResolvedValue({ data: { ...reply("ready", "second run ready").data, runId: "r2" } });
		await client.refetchQueries();
		await screen.findByText("ready:first run ready:live");
		view.unmount();
		client.clear();
		// Never read before, the earlier run shows none of it.
		const fresh = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={fresh}><Output /></QueryClientProvider>);
		await screen.findByText("unavailable::live");
		fresh.clear();
	});

	it("keeps the log read before when the daemon leaves it out, followed by what the task printed", async () => {
		getMock.mockResolvedValueOnce(reply("ready", "first run ready"));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><Output /></QueryClientProvider>);
		await screen.findByText("ready:first run ready:live");
		// A restart took the log over: the final read holds only the task's own marker.
		getMock.mockResolvedValue({ data: { ...reply("ready", "\n[killed]").data, logOmitted: true } });
		await client.refetchQueries();
		// The matcher collapses the line break to a space.
		await screen.findByText("ready:first run ready [killed]:live");
		// Later reads keep it, without repeating the marker.
		await client.refetchQueries();
		await screen.findByText("ready:first run ready [killed]:live");
		// An empty provider tail keeps the log rather than "No output yet".
		getMock.mockResolvedValue({ data: { ...reply("ready", "").data, logOmitted: true } });
		await client.refetchQueries();
		await screen.findByText("ready:first run ready:live");
		client.clear();
	});
});

describe("releasing pruned task output", () => {
	function Release({ tabs }: { tabs: { task: { id: string; runId?: string } }[] }) {
		useReleaseTaskOutputs("s", tabs);
		return null;
	}

	it("frees the output of runs the side panel no longer lists, and keeps the rest", () => {
		const client = new QueryClient();
		for (const [taskId, runId] of [["kept", "r1"], ["pruned", "r1"], ["kept", "r0"]]) {
			client.setQueryData(["background-task-output", "s", taskId, runId], { output: `${taskId} ${runId}` });
		}
		client.setQueryData(["background-task-output", "other", "pruned", "r1"], { output: "another session" });
		render(<QueryClientProvider client={client}><Release tabs={[{ task: { id: "kept", runId: "r1" } }]} /></QueryClientProvider>);
		expect(client.getQueryData(["background-task-output", "s", "kept", "r1"])).toEqual({ output: "kept r1" });
		expect(client.getQueryData(["background-task-output", "s", "pruned", "r1"])).toBeUndefined();
		expect(client.getQueryData(["background-task-output", "s", "kept", "r0"])).toBeUndefined();
		expect(client.getQueryData(["background-task-output", "other", "pruned", "r1"])).toEqual({ output: "another session" });
		client.clear();
	});
});

describe("stopping a background task", () => {
	beforeEach(() => vi.clearAllMocks());
	it("posts the stop, treats a settled task as done, and rereads only the stopped session", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const outcomes: string[] = [];
		function Stopper({ taskId }: { taskId: string }) {
			const stop = useStopBackgroundTask("s");
			return <button type="button" onClick={() => stop.mutate(taskId, { onSuccess: () => outcomes.push(`ok:${taskId}`), onError: () => outcomes.push(`error:${taskId}`) })}>{taskId}</button>;
		}
		postMock
			.mockResolvedValueOnce({ response: { status: 204 } })
			.mockResolvedValueOnce({ error: { code: "BACKGROUND_TASK_NOT_STOPPABLE" }, response: { status: 409 } })
			.mockResolvedValueOnce({ error: { code: "INTERNAL" }, response: { status: 500 } });
		const view = render(<QueryClientProvider client={client}><Stopper taskId="a" /><Stopper taskId="b" /><Stopper taskId="c" /></QueryClientProvider>);
		for (const id of ["a", "b", "c"]) {
			screen.getByRole("button", { name: id }).click();
			await waitFor(() => expect(outcomes).toHaveLength(["a", "b", "c"].indexOf(id) + 1));
		}
		expect(outcomes).toEqual(["ok:a", "ok:b", "error:c"]);
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/background-tasks/{taskId}/stop", { params: { path: { sessionId: "s", taskId: "a" } } });
		await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(3));
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["background-tasks", "s"] });
		view.unmount();
		client.clear();
	});
});
