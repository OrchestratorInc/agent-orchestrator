import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import type { BackgroundTask, BackgroundTaskReading } from "../hooks/useBackgroundTasks";
import { BackgroundTasksBadge, ComposerBackgroundTasks, SessionBackgroundTasks, formatElapsed, resetStopsInFlightForTest } from "./BackgroundTasks";
import { CloudBackgroundTasks } from "./chat/CloudBackgroundTasks";
import type { CloudCpClient } from "../lib/cloud-cp/client";
import { CloudCpError } from "../lib/cloud-cp/errors";
import type { CloudCpBackgroundTask, CloudCpSessionLive } from "../lib/cloud-cp/types";
import { failedTaskKey, useUiStore } from "../stores/ui-store";

const { queryMock, mutateMock } = vi.hoisted(() => ({ queryMock: vi.fn(), mutateMock: vi.fn() }));
vi.mock("../hooks/useBackgroundTasks", () => ({
	finishedTaskShownMs: 30_000,
	useBackgroundTasks: queryMock,
	useStopBackgroundTask: () => ({ mutateAsync: mutateMock }),
}));

const session = { id: "s", title: "Settings", mode: "chat", provider: "claude-code", status: "idle" } as WorkspaceSession;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const shell = (id: string, description: string, extra: Partial<BackgroundTask> = {}): BackgroundTask => ({
	id, kind: "shell", state: "running", description, startedAt: ago(12 * 60_000), stoppable: true, ...extra,
});
const readingOf = (tasks: BackgroundTask[], availability: BackgroundTaskReading["availability"] = "ready"): BackgroundTaskReading => ({
	sessionId: "s", controllerGeneration: "g", availability, tasks,
});
const reading = readingOf([shell("shell", "Dev server")]);

beforeEach(() => {
	vi.clearAllMocks();
	resetStopsInFlightForTest();
	mutateMock.mockResolvedValue(undefined);
	queryMock.mockReturnValue({ data: reading, isError: false });
});

describe("board badge", () => {
	it("is plain text: the count shows, nothing opens", () => {
		const tasks = [...reading.tasks, { id: "agent", kind: "agent" as const, state: "running" as const, description: "Review" }, { id: "done", kind: "agent" as const, state: "completed" as const, description: "Done" }];
		render(<BackgroundTasksBadge session={session} reading={readingOf(tasks)} />);
		expect(screen.getByText("2 background tasks running")).toBeVisible();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("labels cached data stale and hides unsupported, empty, remote and terminated readings", () => {
		const { rerender, container } = render(<BackgroundTasksBadge session={session} reading={reading} stale />);
		expect(screen.getByText("1 shell still running · stale")).toBeVisible();
		for (const [next, data] of [
			[session, readingOf(reading.tasks, "unavailable")],
			[session, readingOf([])],
			[{ ...session, hostId: "another-host" }, reading],
			[{ ...session, isTerminated: true }, reading],
		] as const) {
			rerender(<BackgroundTasksBadge session={next} reading={data} />);
			expect(container).toBeEmptyDOMElement();
		}
	});
});

describe("composer tab", () => {
	it("shows one task on one line with its time and a stop square", async () => {
		render(<SessionBackgroundTasks session={session} />);
		const tab = screen.getByRole("region", { name: "Background tasks" });
		expect(within(tab).getByText("Dev server")).toBeVisible();
		expect(within(tab).getByText("12m")).toBeVisible();
		// A dev server is meant to keep running: no spinner or dot, but screen readers hear its state.
		const row = within(tab).getByText("Dev server").closest("li")!;
		expect(within(row).queryByRole("img")).toBeNull();
		expect(row).toHaveTextContent("Running");
		await userEvent.click(within(tab).getByRole("button", { name: "Stop Dev server" }));
		expect(mutateMock).toHaveBeenCalledWith("shell");
		// One request at a time: the square waits for the task to leave.
		expect(within(tab).getByRole("button", { name: "Stop Dev server" })).toBeDisabled();
	});

	it("names a raw shell command by what it does", async () => {
		queryMock.mockReturnValue({ data: readingOf([shell("dev", "PORT=3000 npm run dev > /tmp/dev.log 2>&1")]) });
		render(<SessionBackgroundTasks session={session} />);
		const tab = screen.getByRole("region", { name: "Background tasks" });
		expect(within(tab).getByText("Dev server on port 3000")).toBeVisible();
		expect(tab).not.toHaveTextContent("/tmp/dev.log");
		expect(within(tab).getByRole("button", { name: "Stop Dev server on port 3000" })).toBeVisible();
		// The label is the summary; the tooltip keeps the command.
		expect(within(tab).getByText("Dev server on port 3000")).toHaveAttribute("title", "PORT=3000 npm run dev > /tmp/dev.log 2>&1");
	});

	it("tells like tasks apart by folder, then by command", async () => {
		render(<ComposerBackgroundTasks sessionId="s" reading={readingOf([
			shell("web", "cd frontend && npm run dev"),
			shell("api", "cd backend && npm run dev"),
			shell("a", "npm run test -- a"),
			shell("b", "npm run test -- b"),
		])} />);
		await userEvent.click(screen.getByRole("button", { name: /4 running/ }));
		await userEvent.click(screen.getByRole("button", { name: "Stop Dev server · backend" }));
		expect(mutateMock).toHaveBeenCalledWith("api");
		expect(screen.getByRole("button", { name: "Stop Dev server · frontend" })).toBeVisible();
		expect(screen.getByRole("button", { name: "Stop npm run test -- a" })).toBeVisible();
	});

	it("keeps a row's folder once it has shown, after its twin stops", async () => {
		const web = shell("web", "cd frontend && npm run dev");
		const api = shell("api", "cd backend && npm run dev");
		const tests = shell("t", "npm run test");
		const view = render(<ComposerBackgroundTasks sessionId="s" reading={readingOf([web, api, tests])} />);
		await userEvent.click(screen.getByRole("button", { name: /3 running/ }));
		expect(screen.getByText("Dev server · frontend")).toBeVisible();
		view.rerender(<ComposerBackgroundTasks sessionId="s" reading={readingOf([web, tests])} />);
		expect(screen.getByText("Dev server · frontend")).toBeVisible();
		// A new run of the same task starts plain.
		view.rerender(<ComposerBackgroundTasks sessionId="s" reading={readingOf([{ ...web, runId: "2" }, tests])} />);
		expect(screen.getByText("Dev server")).toBeVisible();
	});

	it("tells screen readers a live row is paused", () => {
		queryMock.mockReturnValue({ data: readingOf([shell("p", "npm run dev", { state: "paused" })]) });
		render(<SessionBackgroundTasks session={session} />);
		const row = screen.getByText("Dev server").closest("li")!;
		expect(row).toHaveTextContent("Paused");
		expect(row).not.toHaveTextContent("Running");
	});

	it("shows nothing but the kind for a blank description", () => {
		queryMock.mockReturnValue({ data: readingOf([shell("blank", "   ")]) });
		render(<SessionBackgroundTasks session={session} />);
		expect(screen.getByRole("button", { name: "Stop Shell" })).toBeVisible();
	});

	it("names a failed task without saying it is still going", () => {
		queryMock.mockReturnValue({ data: readingOf([shell("t", "npm run test", { state: "failed", endedAt: ago(1_000) })]) });
		render(<SessionBackgroundTasks session={session} />);
		const row = screen.getByText("Tests").closest("li")!;
		expect(within(row).getByRole("img", { name: "Failed" })).toBeVisible();
		expect(row).not.toHaveTextContent("Running");
	});

	it("offers no stop where the provider cannot stop the task", () => {
		queryMock.mockReturnValue({ data: readingOf([shell("shell", "Dev server", { stoppable: false })]) });
		render(<SessionBackgroundTasks session={session} />);
		expect(screen.getByText("Dev server")).toBeVisible();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("leaves agents to Subagents and finished work out", () => {
		queryMock.mockReturnValue({ data: readingOf([
			{ id: "agent", kind: "agent", state: "running", description: "Audit the catalogs" },
			shell("done", "Install", { state: "completed", endedAt: ago(1_000) }),
			shell("stopped", "Old server", { state: "stopped", endedAt: ago(1_000) }),
		]) });
		const { container } = render(<SessionBackgroundTasks session={session} />);
		expect(container).toBeEmptyDOMElement();
	});

	it("renders nothing for unsupported readings or sessions", () => {
		queryMock.mockReturnValue({ data: readingOf(reading.tasks, "unavailable") });
		const { container, rerender } = render(<SessionBackgroundTasks session={session} />);
		expect(container).toBeEmptyDOMElement();
		queryMock.mockReturnValue({ data: reading });
		rerender(<SessionBackgroundTasks session={{ ...session, cloud: { orgId: "org" } as WorkspaceSession["cloud"] }} />);
		expect(container).toBeEmptyDOMElement();
	});

	it("reads a remote chat's tasks from its own host", () => {
		render(<SessionBackgroundTasks session={session} hostId="another-host" />);
		expect(queryMock).toHaveBeenLastCalledWith(session.id, true, false, "another-host");
		expect(screen.getByText("Dev server")).toBeVisible();
	});

	it("folds several tasks into a count and opens them as rows", async () => {
		const tasks = [
			shell("lint", "Run the Go linter", { state: "failed", startedAt: ago(5 * 60_000), endedAt: ago(3 * 60_000) }),
			shell("dev", "Start the renderer dev server"),
			shell("watch", "Watch the composer tests", { startedAt: ago(9 * 60_000) }),
		];
		render(<ComposerBackgroundTasks sessionId="s" reading={readingOf(tasks)} />);
		const toggle = screen.getByRole("button", { name: /2 running/ });
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		expect(screen.getByText("1 failed")).toBeVisible();
		// Closed, no task names and no stop: stop belongs to a single task.
		expect(screen.queryByText("Start the renderer dev server")).toBeNull();
		expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull();

		await userEvent.click(toggle);
		expect(toggle).toHaveAttribute("aria-expanded", "true");
		const rows = within(screen.getByRole("list")).getAllByRole("listitem");
		// Failures stay above the five-row cap, without a stop.
		expect(rows.map((row) => row.textContent)).toEqual(["Run the Go linter2m", "Start the renderer dev serverRunning12m", "Watch the composer testsRunning9m"]);
		// The red dot ends the row, in the stop square's place, after the time.
		expect(rows[0].lastElementChild).toContainElement(within(rows[0]).getByRole("img", { name: "Failed" }));
		expect(within(rows[0]).queryByRole("button")).toBeNull();
		await userEvent.click(within(rows[2]).getByRole("button", { name: "Stop Watch the composer tests" }));
		expect(mutateMock).toHaveBeenCalledWith("watch");
	});

	it("closes the list when work drops to one line and stays closed when it grows again", async () => {
		const two = readingOf([shell("a", "Dev server"), shell("b", "Watcher")]);
		const { rerender } = render(<ComposerBackgroundTasks sessionId="s" reading={two} />);
		await userEvent.click(screen.getByRole("button", { name: /2 running/ }));
		expect(screen.getByRole("list")).toBeVisible();
		rerender(<ComposerBackgroundTasks sessionId="s" reading={readingOf([shell("a", "Dev server")])} />);
		expect(screen.queryByRole("list")).toBeNull();
		rerender(<ComposerBackgroundTasks sessionId="s" reading={two} />);
		expect(screen.getByRole("button", { name: /2 running/ })).toHaveAttribute("aria-expanded", "false");
	});

	it("says when a stop fails and gives the square back", async () => {
		mutateMock.mockRejectedValueOnce(new Error("stop failed"));
		render(<ComposerBackgroundTasks sessionId="s" reading={reading} />);
		await userEvent.click(screen.getByRole("button", { name: "Stop Dev server" }));
		expect(screen.getByRole("status")).toHaveTextContent("Couldn't stop");
		expect(screen.getByRole("button", { name: "Stop Dev server" })).toBeEnabled();
	});

	it("handles an earlier stop failure after another task is stopped", async () => {
		let rejectFirst!: (error: Error) => void;
		let resolveSecond!: () => void;
		mutateMock.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectFirst = reject; }))
			.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSecond = resolve; }));
		render(<ComposerBackgroundTasks sessionId="s" reading={readingOf([shell("a", "Server"), shell("b", "Watcher")])} />);
		await userEvent.click(screen.getByRole("button", { name: /2 running/ }));
		await userEvent.click(screen.getByRole("button", { name: "Stop Server" }));
		await userEvent.click(screen.getByRole("button", { name: "Stop Watcher" }));
		await act(async () => { resolveSecond(); rejectFirst(new Error("first failed")); });
		expect(screen.getByRole("status")).toHaveTextContent("Couldn't stop");
		expect(screen.getByRole("button", { name: "Stop Server" })).toBeEnabled();
		expect(screen.getByRole("button", { name: "Stop Watcher" })).toBeDisabled();
	});

	it("disables every control for a task while one of them stops it, even after that control leaves", async () => {
		let rejectStop!: (error: Error) => void;
		mutateMock.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectStop = reject; }));
		const detail = render(<ComposerBackgroundTasks sessionId="s" reading={reading} />);
		const composer = render(<ComposerBackgroundTasks sessionId="s" reading={reading} />);
		await userEvent.click(within(detail.container).getByRole("button", { name: "Stop Dev server" }));
		const composerStop = () => within(composer.container).getByRole("button", { name: "Stop Dev server" });
		expect(composerStop()).toBeDisabled();
		// Leaving the task's detail mid-request keeps the stop in flight.
		detail.unmount();
		expect(composerStop()).toBeDisabled();
		await userEvent.click(composerStop());
		expect(mutateMock).toHaveBeenCalledTimes(1);
		// The pending request still settles its own stop.
		await act(async () => { rejectStop(new Error("stop failed")); });
		expect(composerStop()).toBeEnabled();
	});

	it("leaves out a failure once its tab has shown it, until the task fails again", () => {
		const failed = shell("build", "npm run build", { state: "failed", runId: "r1", endedAt: ago(1_000) });
		const seen = [failedTaskKey(failed)];
		const { rerender } = render(<ComposerBackgroundTasks sessionId="s" reading={readingOf([shell("shell", "Dev server"), failed])} seenFailures={seen} />);
		expect(screen.getByText("Dev server")).toBeVisible();
		expect(screen.queryByText("Building")).toBeNull();
		expect(screen.queryByText(/failed/)).toBeNull();
		rerender(<ComposerBackgroundTasks sessionId="s" reading={readingOf([shell("shell", "Dev server"), { ...failed, runId: "r2" }])} seenFailures={seen} />);
		expect(screen.getByRole("button", { name: /1 running.*1 failed/ })).toBeVisible();
	});

	it("reads the failures already shown from the session's side panel", () => {
		const failed = shell("build", "npm run build", { state: "failed", endedAt: ago(1_000) });
		queryMock.mockReturnValue({ data: readingOf([failed]), isError: false });
		useUiStore.setState({ inspectorSessions: { s: { isOpen: true, view: "task", seenFailedTasks: [failedTaskKey(failed)] } } });
		try {
			const { container } = render(<SessionBackgroundTasks session={session} />);
			expect(container).toBeEmptyDOMElement();
		} finally { useUiStore.setState({ inspectorSessions: {} }); }
	});

	it("gives the square back when the task outlives its stop", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			render(<ComposerBackgroundTasks sessionId="s" reading={reading} />);
			await userEvent.click(screen.getByRole("button", { name: "Stop Dev server" }));
			expect(screen.getByRole("button", { name: "Stop Dev server" })).toBeDisabled();
			act(() => { vi.advanceTimersByTime(10_000); });
			expect(screen.getByRole("button", { name: "Stop Dev server" })).toBeEnabled();
		} finally { vi.useRealTimers(); }
	});
});

it("formats elapsed time compactly", () => {
	expect([0, 38_000, 12 * 60_000 + 59_000, 65 * 60_000, -5_000].map(formatElapsed)).toEqual(["0s", "38s", "12m", "1h 5m", "0s"]);
});

it.each(["codex", "claude-code", "opencode", "opencode-v2", "droid", "kimi", "kimchi", "pi", "cursor", "omp", "qwen", "unreal-agent", "copilot", "agy", "deepseek-harness", "command-code"])("shows reported background tasks for Chat harness %s", (provider) => {
	queryMock.mockReturnValue({ data: readingOf([shell("shell", "Dev server", { stoppable: false })], "partial") });
	render(<SessionBackgroundTasks session={{ ...session, provider } as WorkspaceSession} />);
	expect(screen.getByRole("region", { name: "Background tasks" })).toHaveTextContent("Dev server");
});

it("hides cached controls after a reading fails", () => {
	const view = render(<SessionBackgroundTasks session={session} />);
	expect(screen.getByRole("button", { name: "Stop Dev server" })).toBeVisible();
	queryMock.mockReturnValue({ data: reading, isError: true });
	view.rerender(<SessionBackgroundTasks session={session} />);
	expect(screen.queryByRole("region", { name: "Background tasks" })).toBeNull();
});
it("shows no spinner on a live task", () => {
	const { container } = render(<ComposerBackgroundTasks sessionId="s" reading={reading} />);
	expect(container.querySelector(".animate-spin")).toBeNull();
});
it("keeps the remaining Stop node and focus when two tasks become one", async () => {
	const a = shell("a", "Server"),
		b = shell("b", "Watcher");
	const view = render(<ComposerBackgroundTasks sessionId="s" reading={readingOf([a, b])} />);
	await userEvent.click(screen.getByRole("button", { name: /2 running/ }));
	const remaining = screen.getByRole("button", { name: "Stop Watcher" });
	remaining.focus();
	view.rerender(<ComposerBackgroundTasks sessionId="s" reading={readingOf([b])} />);
	expect(screen.getByRole("button", { name: "Stop Watcher" })).toBe(remaining);
	expect(remaining).toHaveFocus();
});
it("moves focus to the next task, then the composer when focused tasks disappear", async () => {
	const a = shell("a", "Server"),
		b = shell("b", "Watcher");
	const renderTasks = (tasks: BackgroundTask[]) => (
		<div>
			<ComposerBackgroundTasks sessionId="s" reading={readingOf(tasks)} />
			<form className="cursor-chat-composer"><textarea aria-label="Message" /></form>
		</div>
	);
	const view = render(renderTasks([a, b]));
	await userEvent.click(screen.getByRole("button", { name: /2 running/ }));
	screen.getByRole("button", { name: "Stop Server" }).focus();
	view.rerender(renderTasks([b]));
	expect(screen.getByRole("button", { name: "Stop Watcher" })).toHaveFocus();
	view.rerender(renderTasks([]));
	expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
});
it("does not steal focus from another input when a task disappears", () => {
	const view = render(
		<div>
			<ComposerBackgroundTasks sessionId="s" reading={reading} />
			<input aria-label="Other" />
		</div>,
	);
	screen.getByRole("button", { name: "Stop Dev server" }).focus();
	screen.getByRole("textbox", { name: "Other" }).focus();
	view.rerender(
		<div>
			<ComposerBackgroundTasks sessionId="s" reading={readingOf([])} />
			<input aria-label="Other" />
		</div>,
	);
	expect(screen.getByRole("textbox", { name: "Other" })).toHaveFocus();
});

it("does not move disclosure focus when a poll refreshes expanded rows", async () => {
	const tasks = [shell("a", "Server"), shell("b", "Watcher")];
	const view = render(<ComposerBackgroundTasks sessionId="s" reading={readingOf(tasks)} />);
	const toggle = screen.getByRole("button", { name: /2 running/ });
	await userEvent.click(toggle);
	expect(toggle).toHaveFocus();
	view.rerender(<ComposerBackgroundTasks sessionId="s" reading={readingOf(tasks.map((task) => ({ ...task })))} />);
	expect(toggle).toHaveFocus();
});

it.each([false, true])("does not restore stale task focus after a transcript click (stopping=%s)", async (stopping) => {
	const renderTasks = (tasks: BackgroundTask[]) => <div>
		<p data-testid="transcript">Select this transcript text</p>
		<ComposerBackgroundTasks sessionId="s" reading={readingOf(tasks)} />
		<form className="cursor-chat-composer"><textarea aria-label="Message" /></form>
	</div>;
	const view = render(renderTasks(reading.tasks));
	const stop = screen.getByRole("button", { name: "Stop Dev server" });
	stop.focus();
	if (stopping) await userEvent.click(stop);
	const transcript = screen.getByTestId("transcript");
	await userEvent.click(transcript);
	// JSDOM retains disabled-button focus until unmount; assert its final
	// focus below, while the ordinary null-target blur is observable now.
	if (!stopping) expect(document.body).toHaveFocus();
	const selection = window.getSelection()!;
	const range = document.createRange();
	range.selectNodeContents(transcript);
	selection.removeAllRanges();
	selection.addRange(range);
	view.rerender(renderTasks([]));
	expect(document.body).toHaveFocus();
	expect(selection.toString()).toBe("Select this transcript text");
});

it("returns task focus to the composer rather than queued or elicitation inputs", () => {
	const renderTasks = (tasks: BackgroundTask[]) => <div>
		<div data-testid="queued-dock"><textarea aria-label="Queued message" /></div>
		<div data-testid="elicitation-dock"><input role="textbox" aria-label="Elicitation" /></div>
		<ComposerBackgroundTasks sessionId="s" reading={readingOf(tasks)} />
		<form className="cursor-chat-composer"><textarea aria-label="Message" /></form>
	</div>;
	const view = render(renderTasks(reading.tasks));
	screen.getByRole("button", { name: "Stop Dev server" }).focus();
	view.rerender(renderTasks([]));
	expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
});

it("does not restore task focus after leaving the window", () => {
	const renderTasks = (tasks: BackgroundTask[]) => <div>
		<ComposerBackgroundTasks sessionId="s" reading={readingOf(tasks)} />
		<form className="cursor-chat-composer"><textarea aria-label="Message" /></form>
	</div>;
	const view = render(renderTasks(reading.tasks));
	const stop = screen.getByRole("button", { name: "Stop Dev server" });
	stop.focus();
	stop.blur();
	window.dispatchEvent(new Event("blur"));
	view.rerender(renderTasks([]));
	expect(document.body).toHaveFocus();
});

it("relinquishes task focus on a null-target blur while the control is mounted", () => {
	const renderTasks = (tasks: BackgroundTask[]) => <div>
		<ComposerBackgroundTasks sessionId="s" reading={readingOf(tasks)} />
		<form className="cursor-chat-composer"><textarea aria-label="Message" /></form>
	</div>;
	const view = render(renderTasks(reading.tasks));
	const stop = screen.getByRole("button", { name: "Stop Dev server" });
	stop.focus();
	stop.blur();
	view.rerender(renderTasks([]));
	expect(document.body).toHaveFocus();
});

describe("opening a task in the side panel", () => {
	it("opens a row from its name or time, while the stop square only stops", async () => {
		const onOpenTask = vi.fn();
		const tasks = [shell("dev", "Start the renderer dev server"), shell("lint", "Run the Go linter", { state: "failed", endedAt: ago(60_000) })];
		render(<ComposerBackgroundTasks sessionId="s" reading={readingOf(tasks)} onOpenTask={onOpenTask} />);
		await userEvent.click(screen.getByRole("button", { name: /1 running/ }));
		await userEvent.click(screen.getByRole("button", { name: /^Start the renderer dev server/ }));
		expect(onOpenTask).toHaveBeenLastCalledWith(expect.objectContaining({ id: "dev" }));
		await userEvent.click(screen.getByRole("button", { name: /^Run the Go linter/ }));
		expect(onOpenTask).toHaveBeenLastCalledWith(expect.objectContaining({ id: "lint" }));
		await userEvent.click(screen.getByRole("button", { name: "Stop Start the renderer dev server" }));
		expect(onOpenTask).toHaveBeenCalledTimes(2);
		expect(mutateMock).toHaveBeenCalledWith("dev");
	});

	it("opens a single task from its name, and nothing is clickable without a side panel", async () => {
		const onOpenTask = vi.fn();
		const { rerender } = render(<ComposerBackgroundTasks sessionId="s" reading={reading} onOpenTask={onOpenTask} />);
		await userEvent.click(screen.getByRole("button", { name: /^Dev server/ }));
		expect(onOpenTask).toHaveBeenCalledWith(expect.objectContaining({ id: "shell" }));
		rerender(<ComposerBackgroundTasks sessionId="s" reading={reading} />);
		expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Stop Dev server"]);
	});
});

it("floats the above-composer stack without taking flow space when docked, with opaque task and band fills", () => {
	const css = readFileSync(resolve(process.cwd(), "src/renderer/styles.css"), "utf8");
	const stackRule = css.match(/\[data-composer-placement="dock"\]\s+\.chat-composer-floating-stack\s*\{([^}]*)\}/)?.[1] ?? "";
	expect(stackRule).toMatch(/position:\s*absolute;/);
	expect(stackRule).toMatch(/bottom:\s*100%;/);
	expect(stackRule).toMatch(/pointer-events:\s*none;/);

	const taskRule = css.match(/\.chat-composer-tasks\s*\{([^}]*)\}/)?.[1] ?? "";
	expect(taskRule).toMatch(/var\(--solid-bg-primary,\s*var\(--color-bg-primary\)\)/);

	const bandRule = css.match(/\.chat-composer-band-tray\s*\{([^}]*)\}/)?.[1] ?? "";
	expect(bandRule).toMatch(/var\(--solid-bg-primary,\s*var\(--color-bg-primary\)\)/);
});

describe("a Cloud chat", () => {
	const stopBackgroundTask = vi.fn();
	const client = { stopBackgroundTask } as unknown as CloudCpClient;
	const cloudTask = (id: string, description: string, extra: Partial<CloudCpBackgroundTask> = {}): CloudCpBackgroundTask => ({
		id, kind: "shell", state: "running", description, startedAt: ago(12 * 60_000), stoppable: true, ...extra,
	});
	const bar = (backgroundTasks?: CloudCpBackgroundTask[]) => (
		<CloudBackgroundTasks client={client} orgId="org" sessionId="s" live={{ type: "session.live", backgroundTasks } as CloudCpSessionLive} />
	);
	beforeEach(() => { stopBackgroundTask.mockResolvedValue({ ok: true }); });

	it("draws what the local chat draws for the same tasks", async () => {
		const tasks = [cloudTask("a", "npm run dev"), cloudTask("b", "Watcher", { state: "failed", endedAt: ago(5_000), stoppable: false })];
		const local = render(<ComposerBackgroundTasks sessionId="s" reading={readingOf(tasks)} />);
		const cloud = render(bar(tasks));
		const markup = (container: HTMLElement) => container.innerHTML.replace(/aria-controls="[^"]*"| id="[^"]*"/g, "");
		expect(markup(cloud.container)).toBe(markup(local.container));
		for (const { container } of [local, cloud]) await userEvent.click(within(container).getByRole("button", { name: /1 running/ }));
		expect(markup(cloud.container)).toBe(markup(local.container));
		expect(within(cloud.container).getAllByRole("listitem")).toHaveLength(2);
	});

	it("shows nothing without tasks or from a server that reports none, and goes when they end", () => {
		const { container, rerender } = render(bar());
		expect(container).toBeEmptyDOMElement();
		rerender(<CloudBackgroundTasks client={client} orgId="org" sessionId="s" />);
		expect(container).toBeEmptyDOMElement();
		rerender(bar([cloudTask("a", "Watcher")]));
		expect(screen.getByText("Watcher")).toBeVisible();
		rerender(bar());
		expect(container).toBeEmptyDOMElement();
	});

	it("lets a failure go after 30 seconds, and keeps it gone when the stream repeats it", () => {
		vi.useFakeTimers();
		try {
			const tasks = () => [cloudTask("a", "Watcher"), cloudTask("b", "Server", { state: "failed", endedAt, stoppable: false })];
			const endedAt = ago(5_000);
			const { container, rerender, unmount } = render(bar(tasks()));
			expect(screen.getByText("1 failed")).toBeVisible();
			act(() => vi.advanceTimersByTime(25_000));
			expect(screen.queryByText("1 failed")).toBeNull();
			expect(screen.getByText("Watcher")).toBeVisible();
			rerender(bar());
			rerender(bar(tasks().slice(1)));
			expect(container).toBeEmptyDOMElement();
			unmount();
			expect(render(bar(tasks().slice(1))).container).toBeEmptyDOMElement();
		} finally { vi.useRealTimers(); }
	});

	it("shows a failure without an end time for 30 seconds from when it first arrived", () => {
		vi.useFakeTimers();
		try {
			const tasks = () => [cloudTask("undated", "Server", { state: "failed", stoppable: false })];
			const { container, unmount } = render(bar(tasks()));
			expect(screen.getByText("Server")).toBeVisible();
			act(() => vi.advanceTimersByTime(30_000));
			expect(container).toBeEmptyDOMElement();
			unmount();
			expect(render(bar(tasks())).container).toBeEmptyDOMElement();
		} finally { vi.useRealTimers(); }
	});

	it("stops through the control plane, never the local daemon", async () => {
		render(bar([cloudTask("a", "Watcher")]));
		await userEvent.click(screen.getByRole("button", { name: "Stop Watcher" }));
		expect(stopBackgroundTask).toHaveBeenCalledExactlyOnceWith("org", "s", "a");
		expect(mutateMock).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Stop Watcher" })).toBeDisabled();
	});

	it("says a stop failed, except for a task that already ended", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		const settle = () => act(() => vi.advanceTimersByTimeAsync(2_000));
		try {
			const conflict = new CloudCpError("not stoppable", { status: 409 });
			stopBackgroundTask.mockRejectedValueOnce(conflict).mockRejectedValueOnce(conflict).mockRejectedValueOnce(new CloudCpError("down", { status: 504 }));
			const { rerender } = render(bar([cloudTask("a", "Watcher"), cloudTask("b", "Server")]));
			await user.click(screen.getByRole("button", { name: /2 running/ }));
			await user.click(screen.getByRole("button", { name: "Stop Watcher" }));
			rerender(bar([cloudTask("b", "Server")]));
			await settle();
			expect(screen.queryByText("Couldn't stop")).toBeNull();
			await user.click(screen.getByRole("button", { name: "Stop Server" }));
			expect(screen.queryByText("Couldn't stop")).toBeNull();
			await settle();
			expect(screen.getByText("Couldn't stop")).toBeVisible();
			expect(screen.getByRole("button", { name: "Stop Server" })).toBeEnabled();
			rerender(bar([cloudTask("c", "Tunnel")]));
			await user.click(screen.getByRole("button", { name: "Stop Tunnel" }));
			expect(screen.getByText("Couldn't stop")).toBeVisible();
		} finally { vi.useRealTimers(); }
	});

	it("offers no stop to someone who may not stop it", () => {
		render(bar([cloudTask("a", "Watcher", { stoppable: false })]));
		expect(screen.getByText("Watcher")).toBeVisible();
		expect(screen.queryByRole("button")).toBeNull();
	});
});
