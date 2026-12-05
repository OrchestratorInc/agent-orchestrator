// @vitest-environment node
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import { tmpdir } from "node:os";
import * as pathModule from "node:path";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	archiveExtraction,
	createWorkDirectory,
	npmInvocation,
	patchClaudeContextUsage,
	patchClaudeContextWindowProbe,
	patchClaudeFoldedPromptSettlement,
	patchClaudeHibernationCheck,
	patchClaudeIdleCompaction,
	patchClaudeBackgroundTasks,
	patchClaudeCompactionStatus,
	patchClaudeRetryDetails,
	patchClaudeStaleIdleDebt,
	patchClaudeSteerSettlement,
	pruneNodeDistribution,
	runtimeSourceFiles,
} from "./build-acp-runtime-helpers.mjs";

const temporaryDirectories = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("createWorkDirectory", () => {
	it("places extraction on the output filesystem", () => {
		const outputRoot = temporaryDirectory();
		const workDirectory = createWorkDirectory(outputRoot);

		expect(dirname(workDirectory)).toBe(outputRoot);
		expect(existsSync(workDirectory)).toBe(true);
	});
});

describe("runtimeSourceFiles", () => {
	it("packages and fingerprints the ACP runtime manifest", () => {
		expect(runtimeSourceFiles()).toEqual([
			"package.json",
			"package-lock.json",
		]);
	});
});

describe("npmInvocation", () => {
	it("runs the parent npm CLI through Node on Windows", () => {
		expect(
			npmInvocation(["ci", "--omit=dev"], {
				platform: "win32",
				execPath: "C:\\node\\node.exe",
				npmExecPath: "C:\\node\\node_modules\\npm\\bin\\npm-cli.js",
				commandInterpreter: "C:\\Windows\\System32\\cmd.exe",
			}),
		).toEqual({
			command: "C:\\node\\node.exe",
			args: ["C:\\node\\node_modules\\npm\\bin\\npm-cli.js", "ci", "--omit=dev"],
		});
	});

	it("falls back to cmd.exe for a directly invoked Windows build script", () => {
		expect(
			npmInvocation(["ci"], {
				platform: "win32",
				npmExecPath: null,
				commandInterpreter: "C:\\Windows\\System32\\cmd.exe",
			}),
		).toEqual({
			command: "C:\\Windows\\System32\\cmd.exe",
			args: ["/d", "/s", "/c", "npm.cmd", "ci"],
		});
	});

	it("invokes npm directly on Unix when no parent npm CLI is available", () => {
		expect(npmInvocation(["ci"], { platform: "linux", npmExecPath: null })).toEqual({
			command: "npm",
			args: ["ci"],
		});
	});
});

describe("patchClaudeRetryDetails", () => {
	it("keeps Claude's retry delay in the published session failure", () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, `
                            case "api_retry": {
                                const title = "retrying";
                                await publishSessionFailure(message.error_status === null
                                    ? "transport_lost"
                                    : providerFailureCategory(message.error), {
                                    title,
                                    severity: "warning",
                                });
                                break;
                            }
                            case "model_refusal_fallback": {
`);

		expect(patchClaudeRetryDetails(adapterPath)).toBe(true);
		expect(patchClaudeRetryDetails(adapterPath)).toBe(false);
		const patched = readFileSync(adapterPath, "utf8");
		expect(patched).toContain("message.retry_delay_ms / 1000");
		expect(patched).toContain("Trying again in ${retryDelay}.");
		expect(patched).toContain("details: retryDetails");
	});
});

describe("patchClaudeBackgroundTasks", () => {
	function harness() {
		const path = join(temporaryDirectory(), "tasks.js");
		writeFileSync(path, `function dispatch(session, message) { switch(message.subtype ?? message.type) {
			case "task_started": break; case "task_updated": break;
			case "task_notification": break; case "background_tasks_changed": break;
			case "user":
			case "assistant": { break; }
		} }
		connection.onRequest(GOAL_CONTROL_METHOD, { parse: parseGoalRequest }, (ctx) => agent.goal(ctx.params));`);
		expect(patchClaudeBackgroundTasks(path)).toBe(true);
		expect(patchClaudeBackgroundTasks(path)).toBe(false);
		const handlers = new Map();
		const connection = { onRequest(method, _parser, handler) { handlers.set(method, handler); return connection; } };
		const session = {};
		const dispatch = new Function("connection", "agent", "GOAL_CONTROL_METHOD", "parseGoalRequest", "RequestError", `${readFileSync(path, "utf8")}\nreturn dispatch;`)(
			connection, { sessions: { native: session } }, "goal", p => p,
			{ invalidParams: () => new Error("invalid session"), methodNotFound: () => new Error("unavailable"), internalError: (data, message) => Object.assign(new Error(message), { code: -32603, data }) },
		);
		return { emit: message => dispatch(session, message), read: () => handlers.get("_ao/session/background_tasks")({ params: { sessionId: "native" } }), session, handlers };
	}

	it("reports an unacknowledged live stop and keeps retry available", async () => {
		vi.useFakeTimers();
		try {
			const h = harness();
			h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "server", task_type: "local_bash" }] });
			const failure = new Error("transport failed");
			h.session.query = { stopTask: vi.fn(async () => { throw failure; }) };
			const stop = () => h.handlers.get("_ao/session/stop_background_task")({ params: { sessionId: "native", taskId: "server" } });
			for (let attempt = 0; attempt < 2; attempt++) {
				const outcome = stop().catch(error => error);
				await vi.advanceTimersByTimeAsync(1000);
				expect(await outcome).toMatchObject({ code: -32603, message: "Stop not acknowledged; try again.", data: { retryable: true } });
				expect(h.read().tasks).toMatchObject([{ id: "server", state: "running", stoppable: true }]);
			}
			expect(h.session.query.stopTask).toHaveBeenCalledTimes(2);
			h.session.query.stopTask = async () => { h.session.queryClosed = true; throw failure; };
			await expect(stop()).rejects.toBe(failure);
		} finally { vi.useRealTimers(); }
	});

	it("acknowledges an SDK-accepted stop without inventing completion", async () => {
		const h = harness();
		h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "server", task_type: "local_bash" }] });
		h.session.query = { stopTask: async () => {} };
		await expect(h.handlers.get("_ao/session/stop_background_task")({ params: { sessionId: "native", taskId: "server" } })).resolves.toEqual({});
		expect(h.read().tasks[0]).toMatchObject({ state: "running", stoppable: true });
		h.emit({ subtype: "task_notification", task_id: "server", status: "stopped" });
		expect(h.read().tasks[0]).toMatchObject({ state: "stopped", stoppable: false });
	});

	it("reconciles a rejected stop when the next snapshot removes the task", async () => {
		vi.useFakeTimers();
		try {
			const h = harness();
			h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "server", task_type: "local_bash" }] });
			h.session.query = { stopTask: async () => {
				setTimeout(() => h.emit({ subtype: "background_tasks_changed", tasks: [] }), 250);
				throw new Error("already ended");
			} };
			const outcome = h.handlers.get("_ao/session/stop_background_task")({ params: { sessionId: "native", taskId: "server" } }).catch(error => error);
			await vi.advanceTimersByTimeAsync(250);
			expect(await outcome).toEqual(expect.objectContaining({ message: "invalid session" }));
			expect(h.read().tasks).toEqual([]);
		} finally { vi.useRealTimers(); }
	});

	it("maps a terminal notification before rejection to not-running", async () => {
		const h = harness();
		h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "server", task_type: "local_bash" }] });
		h.session.query = { stopTask: async () => {
			h.emit({ subtype: "task_notification", task_id: "server", status: "completed" });
			throw new Error("already ended");
		} };
		await expect(h.handlers.get("_ao/session/stop_background_task")({ params: { sessionId: "native", taskId: "server" } })).rejects.toThrow("invalid session");
	});

	it.each([0, 50, 250, 999, 1000, 1001, 10000])("reports the native outcome or a visible error for a notification delayed %s ms", async (delay) => {
		vi.useFakeTimers();
		try {
			const h = harness();
			h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "server", task_type: "local_bash" }] });
			h.session.query = { stopTask: async () => {
				setTimeout(() => h.emit({ subtype: "task_notification", task_id: "server", status: "stopped" }), delay);
				throw new Error("already ended");
			} };
			const outcome = h.handlers.get("_ao/session/stop_background_task")({ params: { sessionId: "native", taskId: "server" } }).catch(error => error);
			await vi.advanceTimersByTimeAsync(1000);
			if (delay <= 1000) {
				expect(await outcome).toEqual(expect.objectContaining({ message: "invalid session" }));
			} else {
				expect(await outcome).toMatchObject({ code: -32603, message: "Stop not acknowledged; try again.", data: { retryable: true } });
				expect(h.read().tasks[0]).toMatchObject({ state: "running", stoppable: true });
			}
			await vi.advanceTimersByTimeAsync(delay);
			expect(h.read().tasks[0]).toMatchObject({ state: "stopped", stoppable: false });
		} finally { vi.useRealTimers(); }
	});

	it("counts only the complete native background set, not foreground starts", () => {
		const h = harness();
		expect(h.read).toThrow("unavailable");
		h.emit({ subtype: "task_started", task_id: "foreground", task_type: "local_bash" });
		h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "server", task_type: "local_bash", description: "Dev server" }] });
		expect(h.read().tasks).toMatchObject([{ id: "server", kind: "shell", description: "Dev server", state: "running" }]);
		h.emit({ subtype: "task_notification", task_id: "foreground", status: "completed" });
		expect(h.read().tasks).toHaveLength(1);
		// A missed completion bookend cannot wedge the count.
		h.emit({ subtype: "background_tasks_changed", tasks: [] });
		expect(h.read()).toEqual({ tasks: [] });
	});

	it("keeps completion once, expires history, and rejects an older run", () => {
		vi.useFakeTimers();
		try {
			const h = harness();
			h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "a", run_id: "new", task_type: "local_agent", description: "Review" }] });
			h.emit({ subtype: "task_notification", task_id: "a", run_id: "old", status: "completed" });
			expect(h.read().tasks[0].state).toBe("running");
			vi.advanceTimersByTime(8 * 60_000);
			h.emit({ subtype: "background_tasks_changed", tasks: [] });
			h.emit({ subtype: "task_updated", task_id: "a", run_id: "new", patch: { status: "completed" } });
			h.emit({ subtype: "task_notification", task_id: "a", run_id: "new", status: "completed" });
			expect(h.read().tasks).toHaveLength(1);
			expect(h.read().tasks[0]).toMatchObject({ kind: "agent", state: "completed" });
			vi.advanceTimersByTime(30_000);
			expect(h.read().tasks).toEqual([]);
		} finally { vi.useRealTimers(); }
	});

	it("handles level-before-edge ordering, ambient work, unknown types, and disconnected sessions", () => {
		const h = harness();
		h.emit({ subtype: "task_started", task_id: "ambient", skip_transcript: true });
		h.emit({ subtype: "background_tasks_changed", tasks: [
			{ task_id: "ambient", task_type: "local_bash" },
			{ task_id: "a", task_type: "new_native_type", description: "Unknown kind" },
		] });
		expect(h.read().tasks).toMatchObject([{ id: "a", kind: "other" }]);
		h.emit({ subtype: "background_tasks_changed", tasks: [] });
		h.emit({ subtype: "task_notification", task_id: "a", status: "failed" });
		expect(h.read().tasks).toMatchObject([{ id: "a", state: "failed" }]);
		h.session.queryClosed = true;
		expect(h.read).toThrow("invalid session");
		expect(() => h.handlers.get("_ao/session/background_tasks")({ params: { sessionId: "__proto__" } })).toThrow("invalid session");
	});

	it("retains ambient classification while native membership survives idle time", () => {
		vi.useFakeTimers();
		try {
			const h = harness();
			h.emit({ subtype: "task_started", task_id: "ambient", ambient: true });
			h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "ambient", task_type: "local_bash" }] });
			// The history cap must not evict a current native task's classification.
			for (let i = 0; i < 512; i++) h.emit({ subtype: "task_started", task_id: `foreground-${i}` });
			vi.advanceTimersByTime(31_000);
			expect(h.read().tasks).toEqual([]);
			h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "ambient", task_type: "local_bash" }] });
			expect(h.read().tasks).toEqual([]);
			expect(h.session.aoBackgroundKnown.get("ambient").ambient).toBe(true);
			h.emit({ subtype: "background_tasks_changed", tasks: [] });
			vi.advanceTimersByTime(31_000);
			h.read();
			expect(h.session.aoBackgroundKnown.has("ambient")).toBe(false);
		} finally { vi.useRealTimers(); }
	});

	it("keeps the established run when a native snapshot omits it", () => {
		const h = harness();
		h.emit({ subtype: "task_started", task_id: "a", run_id: "new" });
		h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "a", task_type: "local_agent" }] });
		h.emit({ subtype: "task_notification", task_id: "a", run_id: "old", status: "completed" });
		expect(h.read().tasks).toMatchObject([{ id: "a", runId: "new", state: "running" }]);
		h.emit({ subtype: "task_notification", task_id: "a", run_id: "new", status: "completed" });
		expect(h.read().tasks).toMatchObject([{ id: "a", state: "completed" }]);
	});

	it("reports start times and lets only live background tasks stop", async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date("2026-11-13T10:00:00Z"));
			const h = harness();
			const stopped = [];
			h.session.query = { stopTask: async (id) => { stopped.push(id); } };
			h.emit({ subtype: "task_started", task_id: "server", task_type: "local_bash" });
			vi.advanceTimersByTime(4_000);
			h.emit({ subtype: "background_tasks_changed", tasks: [
				{ task_id: "server", task_type: "local_bash", description: "Dev server" },
				{ task_id: "lint", task_type: "local_bash", description: "Lint" },
			] });
			const [server, lint] = h.read().tasks;
			// The run's own start, not the later snapshot that made it background.
			expect(server).toMatchObject({ id: "server", startedAt: "2026-11-13T10:00:00.000Z", stoppable: true });
			expect(lint).toMatchObject({ id: "lint", startedAt: "2026-11-13T10:00:04.000Z", stoppable: true });
			h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "server", task_type: "local_bash", description: "Dev server" }] });
			h.emit({ subtype: "task_notification", task_id: "lint", status: "failed" });
			expect(h.read().tasks.find((task) => task.id === "lint")).toMatchObject({ state: "failed", stoppable: false, startedAt: "2026-11-13T10:00:04.000Z" });

			const stop = (taskId, sessionId = "native") => h.handlers.get("_ao/session/stop_background_task")({ params: { sessionId, taskId } });
			await expect(stop("server")).resolves.toEqual({});
			expect(stopped).toEqual(["server"]);
			// Settled, foreground and unknown work can never be stopped from here.
			h.emit({ subtype: "task_started", task_id: "foreground", task_type: "local_bash" });
			for (const id of ["lint", "foreground", "missing", 7]) await expect(stop(id)).rejects.toThrow("invalid session");
			await expect(stop("server", "__proto__")).rejects.toThrow("invalid session");
			expect(stopped).toEqual(["server"]);
		} finally { vi.useRealTimers(); }
	});
});

describe("patchClaudeBackgroundTasks output", () => {
	function harness() {
		const path = join(temporaryDirectory(), "tasks.js");
		writeFileSync(path, `function dispatch(session, message) { switch(message.subtype ?? message.type) {
			case "task_started": break; case "task_updated": break;
			case "task_notification": break; case "background_tasks_changed": break;
			case "user":
			case "assistant": { break; }
		} }
		connection.onRequest(GOAL_CONTROL_METHOD, { parse: parseGoalRequest }, (ctx) => agent.goal(ctx.params));`);
		patchClaudeBackgroundTasks(path);
		const handlers = new Map();
		const connection = { onRequest(method, _parser, handler) { handlers.set(method, handler); return connection; } };
		const session = { toolUseCache: {} };
		const dispatch = new Function("connection", "agent", "GOAL_CONTROL_METHOD", "parseGoalRequest", "RequestError", `${readFileSync(path, "utf8")}\nreturn dispatch;`)(
			connection, { sessions: { native: session } }, "goal", p => p,
			{ invalidParams: (_data, message) => new Error(message ?? "invalid session"), methodNotFound: () => new Error("unavailable") },
		);
		const emit = message => dispatch(session, message);
		const output = (taskId, params = {}) => handlers.get("_ao/session/background_task_output")({ params: { sessionId: "native", taskId, ...params } });
		const read = () => handlers.get("_ao/session/background_tasks")({ params: { sessionId: "native" } });
		return { emit, output, read, session };
	}

	/** What Claude Code sends when a Bash call goes to the background (2.1.323). */
	function launch(h, { taskId, toolUseId, command, file, text }) {
		h.session.toolUseCache[toolUseId] = { name: "Bash", input: { command, run_in_background: true } };
		h.emit({
			type: "user",
			tool_use_result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: taskId },
			message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: text ?? `Command running in background with ID: ${taskId}. Output is being written to: ${file}.` }] },
		});
		delete h.session.toolUseCache[toolUseId];
	}

	it("reports a background shell's command and reads the tail of its output file", async () => {
		const h = harness();
		const dir = join(temporaryDirectory(), "session", "tasks");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "server.output");
		writeFileSync(file, "> vite\n  Local: http://localhost:3000/\n");
		h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "server", task_type: "local_bash", description: "Start the dev server" }] });
		launch(h, { taskId: "server", toolUseId: "toolu_1", command: "npm run dev", file });
		expect(h.read().tasks).toMatchObject([{ id: "server", description: "Start the dev server", command: "npm run dev" }]);
		await expect(h.output("server")).resolves.toEqual({ output: "> vite\n  Local: http://localhost:3000/\n", truncated: false });

		// Past the byte cap, the read starts on the next whole line.
		writeFileSync(file, `${"x".repeat(1500)}\nlast line\n`);
		await expect(h.output("server", { maxBytes: 1024 })).resolves.toEqual({ output: "last line\n", truncated: true });

		// With no complete line after the cut, the read keeps the bounded tail.
		writeFileSync(file, `${"x".repeat(1500)}end\n`);
		await expect(h.output("server", { maxBytes: 1024 })).resolves.toEqual({ output: `${"x".repeat(1020)}end\n`, truncated: true });
	});

	/** What Claude Code sends when a Monitor starts (2.1.330): a task id, and no file. */
	function monitor(h, { taskId, toolUseId, command, name = "Monitor" }) {
		h.session.toolUseCache[toolUseId] = { name, input: { description: "Watch CI", command, timeout_ms: 600000, persistent: false } };
		h.emit({
			type: "user",
			tool_use_result: { taskId, timeoutMs: 600000, persistent: false },
			message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: `Monitor started (task ${taskId}, expires in 600s unless the source ends first).` }] },
		});
		delete h.session.toolUseCache[toolUseId];
	}

	it("reports a Monitor's command and reads its output from the session's tasks folder", async () => {
		const h = harness();
		const dir = join(temporaryDirectory(), "session", "tasks");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "server.output"), "ready\n");
		h.emit({ subtype: "background_tasks_changed", tasks: [
			{ task_id: "server", task_type: "local_bash", description: "Start the dev server" },
			{ task_id: "ci", task_type: "local_bash", description: "CI on PR #9027" },
		] });
		// The shell's launch names the folder the Monitor writes to.
		launch(h, { taskId: "server", toolUseId: "toolu_s", command: "npm run dev", file: join(dir, "server.output") });
		monitor(h, { taskId: "ci", toolUseId: "toolu_m", command: "gh pr checks 9027 --watch" });
		expect(h.read().tasks).toMatchObject([
			{ id: "server", command: "npm run dev" },
			{ id: "ci", description: "CI on PR #9027", command: "gh pr checks 9027 --watch" },
		]);
		writeFileSync(join(dir, "ci.output"), "check 1: macos pending\n");
		await expect(h.output("ci")).resolves.toEqual({ output: "check 1: macos pending\n", truncated: false });
	});

	it("reads a Monitor's output once its end notice names the file", async () => {
		const h = harness();
		const dir = join(temporaryDirectory(), "tasks");
		mkdirSync(dir, { recursive: true });
		h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "ci", task_type: "local_bash", description: "CI on PR #9027" }] });
		monitor(h, { taskId: "ci", toolUseId: "toolu_m", command: "gh pr checks 9027 --watch" });
		// No file named yet for this session: the command shows, the output can't.
		expect(h.read().tasks).toMatchObject([{ id: "ci", command: "gh pr checks 9027 --watch" }]);
		await expect(h.output("ci")).rejects.toThrow("no output file");

		writeFileSync(join(dir, "ci.output"), "check 1: passed\n\n[exited with code 0]\n");
		h.emit({ subtype: "background_tasks_changed", tasks: [] });
		h.emit({ subtype: "task_notification", task_id: "ci", status: "completed", output_file: join(dir, "ci.output"), summary: "stream ended" });
		await expect(h.output("ci")).resolves.toEqual({ output: "check 1: passed\n\n[exited with code 0]\n", truncated: false });
		expect(h.read().tasks).toMatchObject([{ id: "ci", state: "completed", command: "gh pr checks 9027 --watch" }]);

		// The notice named the folder, so a later Monitor reads while it runs.
		h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "logs", task_type: "local_bash", description: "Tail the log" }] });
		monitor(h, { taskId: "logs", toolUseId: "toolu_l", command: "tail -f app.log" });
		writeFileSync(join(dir, "logs.output"), "GET / 200\n");
		await expect(h.output("logs")).resolves.toEqual({ output: "GET / 200\n", truncated: false });
	});

	it("keeps the file of a Monitor that ended before its launch result", async () => {
		const h = harness();
		const dir = join(temporaryDirectory(), "tasks");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "wait.output"), "main fix landed\n");
		h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "wait", task_type: "local_bash", description: "Wait for the fix" }] });
		h.emit({ subtype: "background_tasks_changed", tasks: [] });
		h.emit({ subtype: "task_notification", task_id: "wait", status: "completed", output_file: join(dir, "wait.output"), summary: "stream ended" });
		monitor(h, { taskId: "wait", toolUseId: "toolu_w", command: "until true; do sleep 30; done" });
		expect(h.read().tasks).toMatchObject([{ id: "wait", state: "completed", command: "until true; do sleep 30; done" }]);
		await expect(h.output("wait")).resolves.toEqual({ output: "main fix landed\n", truncated: false });
	});

	it("never reads a file a notice names for another task, or for another tool's task", async () => {
		const h = harness();
		const dir = join(temporaryDirectory(), "tasks");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "other.output"), "not this task\n");
		h.emit({ subtype: "background_tasks_changed", tasks: [
			{ task_id: "ci", task_type: "local_bash", description: "CI" },
			{ task_id: "agent", task_type: "local_agent", description: "Research" },
		] });
		monitor(h, { taskId: "ci", toolUseId: "toolu_m", command: "gh pr checks 9027 --watch" });
		h.emit({ subtype: "task_notification", task_id: "ci", status: "completed", output_file: join(dir, "other.output"), summary: "" });
		await expect(h.output("ci")).rejects.toThrow("no output file");
		// An agent's notice keeps no file, and a non-Monitor taskId is no launch.
		h.emit({ subtype: "task_notification", task_id: "agent", status: "completed", output_file: join(dir, "agent.output"), summary: "" });
		monitor(h, { taskId: "stopper", toolUseId: "toolu_x", command: "kill 1", name: "TaskStop" });
		for (const id of ["agent", "stopper"]) await expect(h.output(id)).rejects.toThrow("no output file");
		expect(h.session.aoBackgroundTaskDir).toBeUndefined();
	});

	it("reads only the file Claude Code named for that task", async () => {
		const h = harness();
		const file = join(temporaryDirectory(), "watch.output");
		writeFileSync(file, "tick\n");
		launch(h, { taskId: "watch", toolUseId: "toolu_2", command: "npm test -- --watch", file });
		await expect(h.output("watch", { path: "/etc/hosts" })).resolves.toEqual({ output: "tick\n", truncated: false });
		// Unknown tasks and a result that named a different file have no output.
		launch(h, { taskId: "other", toolUseId: "toolu_3", command: "make", file: join(temporaryDirectory(), "unrelated.txt") });
		for (const id of ["missing", "other", 7]) await expect(h.output(id)).rejects.toThrow("no output file");
		rmSync(file);
		await expect(h.output("watch")).rejects.toThrow("is gone");
		h.session.queryClosed = true;
		await expect(h.output("watch")).rejects.toThrow("Live Claude session unavailable");
	});

	it("keeps an output path that contains spaces", async () => {
		const h = harness();
		const dir = join(temporaryDirectory(), "Jane Doe", "tasks");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "spaced.output");
		writeFileSync(file, "tick\n");
		launch(h, { taskId: "spaced", toolUseId: "toolu_4", command: "npm run dev", file });
		await expect(h.output("spaced")).resolves.toEqual({ output: "tick\n", truncated: false });
		for (const [taskId, path] of [
			["win", "C:\\Users\\Jane Doe\\AppData\\Local\\Temp\\claude\\tasks\\win.output"],
			["unc", "\\\\server\\share\\Jane Doe\\unc.output"],
		]) {
			launch(h, { taskId, toolUseId: `toolu_${taskId}`, command: "make", file: path });
			expect(h.session.aoBackgroundLaunches.get(taskId).outputPath).toBe(path);
		}
		// A network share is never read.
		await expect(h.output("unc")).rejects.toThrow("is gone");
	});

	it("takes the path nearest the file name, ending at its first mention", () => {
		const h = harness();
		for (const [taskId, text, path] of [
			["near", "Output (see /docs) at /tmp/t/near.output", "/tmp/t/near.output"],
			["first", "Output is being written to: /tmp/x/first.output. Use /tmp/y/first.output", "/tmp/x/first.output"],
		]) {
			launch(h, { taskId, toolUseId: `toolu_${taskId}`, command: "make", text });
			expect(h.session.aoBackgroundLaunches.get(taskId).outputPath).toBe(path);
		}
	});

	it.skipIf(process.platform === "win32")("refuses a symlink or a FIFO in place of the output file", async () => {
		const h = harness();
		const dir = temporaryDirectory();
		const target = join(dir, "secret.txt");
		writeFileSync(target, "not task output\n");
		const link = join(dir, "link.output");
		symlinkSync(target, link);
		launch(h, { taskId: "link", toolUseId: "toolu_5", command: "make", file: link });
		await expect(h.output("link")).rejects.toThrow("is gone");
		const fifo = join(dir, "fifo.output");
		execFileSync("mkfifo", [fifo]);
		launch(h, { taskId: "fifo", toolUseId: "toolu_6", command: "make", file: fifo });
		await expect(h.output("fifo")).rejects.toThrow("is gone");
	});
});

describe("patchClaudeHibernationCheck", () => {
	const anchors = [
		"// session.liveBackgroundTasks.set(message.task_id",
		"// session.lastSessionState = message.state;",
		"agent.endTask = (session, message) => { session.liveBackgroundTasks.delete(message.task_id); };",
		"// session.liveBackgroundTasks.delete(message.task_id);",
		"connection.onRequest(GOAL_CONTROL_METHOD, { parse: parseGoalRequest }, (ctx) => agent.goal(ctx.params));",
	];

	it("keeps live native tasks awake and allows sleep after they settle", () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, anchors.join("\n"));
		expect(patchClaudeHibernationCheck(adapterPath)).toBe(true);
		expect(patchClaudeHibernationCheck(adapterPath)).toBe(false);
		const handlers = new Map();
		const connection = { onRequest: (method, parser, handler) => {
			expect(typeof parser.parse).toBe("function");
			expect(typeof handler).toBe("function");
			handlers.set(method, (ctx) => handler({ params: parser.parse(ctx.params) }));
			return connection;
		} };
		const tasks = new Map();
		const agent = { sessions: { native: { liveBackgroundTasks: tasks } } };
		new Function("connection", "agent", "GOAL_CONTROL_METHOD", "parseGoalRequest", "RequestError", readFileSync(adapterPath, "utf8"))(
			connection, agent, "goal", params => params, { invalidParams: () => new Error("invalid session") },
		);
		const check = handlers.get("_ao/session/can_hibernate");
		const ctx = { params: { sessionId: "native" } };
		expect(check(ctx)).toEqual({ canHibernate: true });
		tasks.set("server", { isSubagent: false });
		expect(check(ctx)).toEqual({ canHibernate: false });
		tasks.delete("server");
		expect(check(ctx)).toEqual({ canHibernate: true });
		tasks.set("ended", { isSubagent: true, endedPerLevel: "ended" });
		expect(check(ctx)).toEqual({ canHibernate: true });
		// A finished task's notification starts a cycle AO has no turn for.
		agent.sessions.native.lastSessionState = "running";
		expect(check(ctx)).toEqual({ canHibernate: false });
		agent.sessions.native.lastSessionState = "requires_action";
		expect(check(ctx)).toEqual({ canHibernate: false });
		agent.sessions.native.lastSessionState = "idle";
		expect(check(ctx)).toEqual({ canHibernate: true });
		agent.sessions.native.aoIdleCompaction = { holdsHibernation: () => true };
		expect(check(ctx)).toEqual({ canHibernate: false });
		delete agent.sessions.native.aoIdleCompaction;
		// The notification cycle is reported as running a moment after the task leaves.
		tasks.set("shell", { isSubagent: false });
		agent.endTask(agent.sessions.native, { task_id: "shell" });
		expect(check(ctx)).toEqual({ canHibernate: false });
		agent.sessions.native.aoTaskEndedAt -= 10000;
		expect(check(ctx)).toEqual({ canHibernate: true });
		for (const sessionId of [undefined, "missing", "__proto__"]) {
			expect(() => check({ params: { sessionId } })).toThrow("invalid session");
		}
		agent.sessions.native.queryClosed = true;
		expect(() => check(ctx)).toThrow("invalid session");
	});

	it("fails packaging if the pinned native task registry changes", () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		for (const missing of anchors.keys()) {
			writeFileSync(adapterPath, anchors.filter((_, i) => i !== missing).join("\n"));
			expect(() => patchClaudeHibernationCheck(adapterPath)).toThrow("native-task hibernation check");
		}
	});
});

describe("patchClaudeIdleCompaction", () => {
	// The places claude-agent-acp 0.70 is hooked, as compiled.
	const anchors = [
		"export class ClaudeAcpAgent {",
		"                _meta: {\n                    claudeCode: {\n                        promptQueueing: true,",
		"            fileChangeAuditSupport,\n        };\n        return {\n            sessionId,\n            modes,\n            configOptions,\n        };",
		"const isLocalOnlyCommand = firstText.startsWith",
		'    async steer(params) {\n        const sessionId = params.sessionId;\n        const session = this.sessions[sessionId];\n        if (!session) {\n            throw new Error("Session not found");\n        }',
		"    async cancel(params) {\n        const session = this.sessions[params.sessionId];\n        if (!session) {\n            return;\n        }",
		"session.queryClosed = true;",
		"await this.sessions[params.sessionId].query.setModel(resolvedValue);",
		"lastAssistantModel = model;",
		"lastAssistantTotalUsage = totalTokens(lastAssistantUsage);",
		'case "rate_limit_event": {',
		"await this.maybeUpdateSessionTitle(params.sessionId, session);",
	];
	// The shape of Claude Code 2.1's compiled rule; every build renames these.
	const minifiedRule = [
		'var Re=0.7;function izr({status:e,utilization:n,surpassedThreshold:r}){return e!=="allowed"&&!(e==="allowed_warning"&&r===void 0&&n!==void 0&&n<Re)}',
		";var yP=F.str();",
		"var Ays=200000,d4n=1e5,Pys=0.9,xys=60000,Evt=0;",
		"function FVn(){return Math.max(d4n,s.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS??Ays)}",
		'function Lps(e,n){if(rne()!==yP)return"not_one_hour";if(!AY().warm||n>xys)return"lapsed";return null}',
		"class X{#t(){let g=AY();return g.lastActivityAt+(g.expiresAt-g.lastActivityAt)*Pys}}",
	].join("");
	const rule = { defaultMinTokens: 200_000, minTokensFloor: 100_000, cacheTtlMs: 3_600_000, fireAt: 0.9, lapseMs: 60_000, warningUtilizationBelow: 0.7 };
	const hour = 3_600_000;
	const usage = (tokens, ttl = "1h") => ({
		input_tokens: 10, output_tokens: 5, cache_read_input_tokens: tokens, cache_creation_input_tokens: 100,
		cache_creation: { ephemeral_1h_input_tokens: ttl === "1h" ? 100 : 0, ephemeral_5m_input_tokens: ttl === "5m" ? 100 : 0 },
	});

	function injected() {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, anchors.join("\n"));
		expect(patchClaudeIdleCompaction(adapterPath)).toBe(true);
		expect(patchClaudeIdleCompaction(adapterPath)).toBe(false);
		const patched = readFileSync(adapterPath, "utf8");
		return new Function("fs", "os", "path", `${patched.slice(0, patched.indexOf("export class ClaudeAcpAgent {"))}
return { AoIdleCompaction, aoReadIdleRule, aoEffectiveSettings, aoEnvInt };`)(fsPromises, os, pathModule);
	}

	function compaction({ settings = {}, env = {}, busy = false, installed = rule } = {}) {
		const { AoIdleCompaction } = injected();
		const host = {
			busy, compacts: 0, env, rule: async () => installed, settings: async () => settings,
			isBusy: () => host.busy, log: () => {}, compact: async () => { host.compacts++; },
		};
		return { idle: new AoIdleCompaction(host), host };
	}

	async function fireAfter(idle, ms) {
		await vi.advanceTimersByTimeAsync(ms);
		await idle.firing;
	}

	afterEach(() => vi.useRealTimers());

	it("compacts at the installed rule's share of the cache TTL and holds hibernation until then", async () => {
		vi.useFakeTimers();
		const { idle, host } = compaction();
		idle.noteRequest(usage(250_000), "msg-1");
		vi.advanceTimersByTime(10 * 60_000);
		// The same response's next block does not move the request.
		idle.noteRequest(usage(250_000), "msg-1");
		await idle.onIdle();
		expect(idle.holdsHibernation()).toBe(true);
		await fireAfter(idle, 44 * 60_000 - 1);
		expect(host.compacts).toBe(0);
		await fireAfter(idle, 1);
		expect(host.compacts).toBe(1);
		expect(idle.holdsHibernation()).toBe(false);
		// Once per request.
		await idle.onIdle();
		await fireAfter(idle, hour);
		expect(host.compacts).toBe(1);
	});

	it("takes every number from the installed rule and the user's settings", async () => {
		vi.useFakeTimers();
		const { idle, host } = compaction({ installed: { ...rule, fireAt: 0.5, minTokensFloor: 50_000 }, settings: { env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: "6e4" } } });
		idle.noteRequest(usage(70_000), "msg-1");
		await idle.onIdle();
		await fireAfter(idle, 30 * 60_000);
		expect(host.compacts).toBe(1);
	});

	it("is not armed unless Claude Code would compact", async () => {
		for (const [name, options, setup] of [
			["no readable rule", { installed: null }],
			["five minute cache", {}, (idle) => idle.noteRequest(usage(250_000, "5m"), "m")],
			["small context", {}, (idle) => idle.noteRequest(usage(199_000), "m")],
			["no request", {}, () => {}],
			["near the usage limit", {}, (idle) => { idle.noteRequest(usage(250_000), "m"); idle.noteRateLimit({ status: "allowed_warning", utilization: 0.8 }); }],
			["past a warning threshold", {}, (idle) => { idle.noteRequest(usage(250_000), "m"); idle.noteRateLimit({ status: "allowed_warning", utilization: 0.4, surpassedThreshold: 0.4 }); }],
			["idleCompaction off", { settings: { idleCompaction: false } }],
			["autoCompactEnabled off", { settings: { autoCompactEnabled: false } }],
			["DISABLE_COMPACT", { env: { DISABLE_COMPACT: " Yes " } }],
			["DISABLE_AUTO_COMPACT in settings", { settings: { env: { DISABLE_AUTO_COMPACT: "1" } } }],
			["raised threshold", { env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: "300000" } }],
			["busy", { busy: true }],
		]) {
			const { idle } = compaction(options);
			(setup ?? ((idle) => idle.noteRequest(usage(250_000), "m")))(idle);
			await idle.onIdle();
			expect(idle.holdsHibernation(), name).toBe(false);
		}
		for (const [name, options, tokens] of [
			["settings env wins", { settings: { env: { DISABLE_COMPACT: "0" } }, env: { DISABLE_COMPACT: "1" } }, 250_000],
			["threshold floor", { env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: "5000" } }, 150_000],
		]) {
			const { idle } = compaction(options);
			idle.noteRequest(usage(tokens), "m");
			idle.noteRateLimit({ status: "allowed_warning", utilization: 0.5 });
			await idle.onIdle();
			expect(idle.holdsHibernation(), name).toBe(true);
		}
	});

	it("re-checks at the deadline and drops the timer when work starts", async () => {
		vi.useFakeTimers();
		const fire = async (change) => {
			const { idle, host } = compaction();
			idle.noteRequest(usage(250_000), "msg-1");
			await idle.onIdle();
			change(idle, host);
			await fireAfter(idle, hour);
			return host.compacts;
		};
		expect(await fire(() => {})).toBe(1);
		expect(await fire((idle) => idle.disarm("prompt"))).toBe(0);
		expect(await fire((idle) => idle.reset())).toBe(0);
		expect(await fire((idle) => idle.dispose())).toBe(0);
		expect(await fire((_, host) => { host.busy = true; })).toBe(0);
		expect(await fire((idle) => idle.noteRateLimit({ status: "rejected" }))).toBe(0);
		expect(await fire((_, host) => { host.settings = async () => ({ idleCompaction: false }); })).toBe(0);
		// The machine slept past the deadline: the cache has likely expired.
		expect(await fire(() => vi.setSystemTime(Date.now() + 56 * 60_000))).toBe(0);
		// A newer request disarms; the next idle arms for it.
		const { idle, host } = compaction();
		idle.noteRequest(usage(250_000), "msg-1");
		await idle.onIdle();
		await vi.advanceTimersByTimeAsync(30 * 60_000);
		idle.noteRequest(usage(250_000), "msg-2");
		expect(idle.holdsHibernation()).toBe(false);
		await idle.onIdle();
		await fireAfter(idle, 54 * 60_000 - 1);
		expect(host.compacts).toBe(0);
		await fireAfter(idle, 1);
		expect(host.compacts).toBe(1);
	});

	it("holds hibernation while checking and compacting", async () => {
		vi.useFakeTimers();
		const { idle, host } = compaction();
		let answer;
		host.settings = () => new Promise((resolve) => { answer = resolve; });
		idle.noteRequest(usage(250_000), "msg-1");
		const checked = idle.onIdle();
		await vi.advanceTimersByTimeAsync(0);
		expect(idle.holdsHibernation()).toBe(true);
		answer({});
		await checked;
		host.settings = async () => ({});
		let finish;
		host.compact = () => new Promise((resolve) => { finish = resolve; });
		await vi.advanceTimersByTimeAsync(hour);
		expect(idle.holdsHibernation()).toBe(true);
		finish();
		await idle.firing;
		expect(idle.holdsHibernation()).toBe(false);
	});

	it("reads the rule from the executable, once per build, and never guesses one", async () => {
		const { aoReadIdleRule } = injected();
		const directory = temporaryDirectory();
		const executable = join(directory, "claude");
		writeFileSync(executable, ["\0header\0", minifiedRule, "var yP=3600000,Q=1;"].join("\n"));
		expect(await aoReadIdleRule(executable)).toEqual(rule);
		expect(await aoReadIdleRule(undefined)).toBeUndefined();
		for (const [name, parts] of [
			["no rule", ["var a=1;"]],
			["ambiguous imported constant", [minifiedRule, "var yP=3600000;", "var yP=300000;"]],
			["unresolved constant", [minifiedRule.replace("Pys=0.9,", ""), "var yP=3600000;"]],
		]) {
			const path = join(directory, name.replaceAll(" ", "-"));
			writeFileSync(path, parts.join("\n"));
			expect(await aoReadIdleRule(path), name).toBeUndefined();
		}
	});

	it("asks Claude for its settings and falls back to the adapter's read", async () => {
		const { aoEffectiveSettings } = injected();
		const config = temporaryDirectory();
		const env = { CLAUDE_CONFIG_DIR: config };
		const session = (getSettings, fallback = {}) => ({ query: { getSettings }, settingsManager: { getSettings: () => fallback } });
		expect(await aoEffectiveSettings(session(async () => ({ effective: { idleCompaction: false } })), env)).toEqual({ idleCompaction: false });
		expect(await aoEffectiveSettings(session(async () => { throw new Error("unsupported"); }, { idleCompaction: true }), env)).toEqual({ idleCompaction: true });
		// autoCompactEnabled left unset reads the global config.
		writeFileSync(join(config, ".claude.json"), JSON.stringify({ autoCompactEnabled: false }));
		expect((await aoEffectiveSettings(session(async () => ({ effective: {} })), env)).autoCompactEnabled).toBe(false);
		expect((await aoEffectiveSettings(session(async () => ({ effective: { autoCompactEnabled: true } })), env)).autoCompactEnabled).toBe(true);
	});

	it("parses CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS as Claude Code does", () => {
		const { aoEnvInt } = injected();
		expect(["200000", "2e5", "150_000", "1,000,000", "1,500_000", "0", "150k", "2.5e-1", ""].map(aoEnvInt))
			.toEqual([200_000, 200_000, 150_000, 1_000_000, undefined, undefined, undefined, undefined, undefined]);
	});

	it("fails packaging without modifying a changed adapter", () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		for (const missing of anchors.keys()) {
			const source = anchors.filter((_, i) => i !== missing).join("\n");
			writeFileSync(adapterPath, source);
			expect(() => patchClaudeIdleCompaction(adapterPath)).toThrow("idle compaction patch");
			expect(readFileSync(adapterPath, "utf8")).toBe(source);
		}
	});
});

describe("patchClaudeContextUsage", () => {
	function patchedUsageBlock() {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, `
                            // Send usage_update notification
                            if (lastAssistantTotalUsage !== null) {
                                await sendUpdate({
                                    sessionId: params.sessionId,
                                    update: {
                                        sessionUpdate: "usage_update",
                                        used: lastAssistantTotalUsage,
                                        size: session.contextWindowSize,
                                        cost: {
                                            amount: message.total_cost_usd,
                                            currency: "USD",
                                        },
                                        ...(message.origin && {
                                            _meta: { "_claude/origin": message.origin },
                                        }),
                                    },
                                });
                            }
                            if (session.cancelled) {
`);

		expect(patchClaudeContextUsage(adapterPath)).toBe(true);
		expect(patchClaudeContextUsage(adapterPath)).toBe(false);
		const patched = readFileSync(adapterPath, "utf8");
		const start = patched.indexOf("// AO: publish the SDK's context snapshot");
		const end = patched.indexOf("if (session.cancelled) {", start);
		const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
		return new AsyncFunction("session", "sendUpdate", "state", `
			const params = { sessionId: "s" };
			const message = { total_cost_usd: 1.5 };
			let lastAssistantTotalUsage = 9;
			${patched.slice(start, end)}
			state.read = () => lastAssistantTotalUsage;
		`);
	}

	function claudeSession(getContextUsage) {
		return {
			contextWindowSize: 100,
			contextWindowAuthoritative: false,
			models: { currentModelId: "sonnet" },
			query: { getContextUsage },
		};
	}

	async function publish(run, session, sendUpdate) {
		const updates = [];
		const errors = [];
		const state = {};
		await run.call({ logger: { error: (...args) => errors.push(args) } }, session, async (notification) => {
			updates.push(notification.update);
			await sendUpdate?.();
		}, state);
		await vi.waitFor(() => expect(updates.length + errors.length).toBeGreaterThan(0));
		return { updates, errors, state };
	}

	it("settles the result before the SDK context snapshot arrives", async () => {
		const run = patchedUsageBlock();
		let resolveSnapshot;
		const session = claudeSession(() => new Promise((resolve) => { resolveSnapshot = resolve; }));
		const updates = [];
		const state = {};

		await run.call({ logger: { error: () => {} } }, session, (notification) => {
			updates.push(notification.update);
		}, state);
		expect(updates).toEqual([]);

		resolveSnapshot({ totalTokens: 17, rawMaxTokens: 200 });
		await vi.waitFor(() => expect(updates).toHaveLength(1));
		expect(updates[0]).toMatchObject({ sessionUpdate: "usage_update", used: 17, size: 200, cost: { amount: 1.5 } });
		expect(session.contextWindowAuthoritative).toBe(true);
		expect(state.read()).toBe(17);
	});

	it("falls back to the message usage when the snapshot is unusable", async () => {
		const run = patchedUsageBlock();
		for (const getContextUsage of [
			async () => { throw new Error("unavailable"); },
			async () => ({ totalTokens: 0, rawMaxTokens: 200 }),
		]) {
			const session = claudeSession(getContextUsage);
			const { updates } = await publish(run, session);
			expect(updates.map(({ used, size }) => [used, size])).toEqual([[9, 100]]);
			expect(session.contextWindowAuthoritative).toBe(false);
		}
	});

	it("keeps the window a model switch seeded while the snapshot was pending", async () => {
		const run = patchedUsageBlock();
		const session = claudeSession(async () => {
			session.models.currentModelId = "opus";
			session.contextWindowSize = 1000;
			return { totalTokens: 17, rawMaxTokens: 200 };
		});
		const { updates } = await publish(run, session);
		expect(updates.map(({ used, size }) => [used, size])).toEqual([[17, 1000]]);
		expect(session.contextWindowAuthoritative).toBe(false);
	});

	it("logs a failed usage publish instead of rejecting", async () => {
		const run = patchedUsageBlock();
		const session = claudeSession(async () => ({ totalTokens: 17, rawMaxTokens: 200 }));
		const { errors } = await publish(run, session, async () => { throw new Error("closed"); });
		await vi.waitFor(() => expect(errors).toHaveLength(1));
		expect(errors[0][0]).toBe("Failed to publish Claude context usage:");
	});
});

describe("patchClaudeContextWindowProbe", () => {
	// The pinned adapter's top-level stream branch, as 0.70.0 ships it.
	const streamBranch = `
                switch (message.type) {
                    case "stream_event": {
                        if (message.parent_tool_use_id === null &&
                            (message.event.type === "message_start" || message.event.type === "message_delta")) {
                            if (message.event.type === "message_start") {
                                lastAssistantUsage = snapshotFromUsage(message.event.message.usage);
                                const model = message.event.message.model;
                                if (model && model !== "<synthetic>") {
                                    lastAssistantModel = model;
                                    // Only upgrade from the heuristic default.
                                    if (!session.contextWindowAuthoritative &&
                                        session.contextWindowSize === DEFAULT_CONTEXT_WINDOW) {
                                        const inferred = inferContextWindowFromModel(model);
                                        if (inferred !== null) {
                                            session.contextWindowSize = inferred;
                                        }
                                    }
                                }
                            }
                            else {
                                const usage = message.event.usage;
                                const prev = lastAssistantUsage ?? ZERO_USAGE;
                                lastAssistantUsage = {
                                    input_tokens: usage.input_tokens ?? prev.input_tokens,
                                    output_tokens: usage.output_tokens,
                                    cache_read_input_tokens: usage.cache_read_input_tokens ?? prev.cache_read_input_tokens,
                                    cache_creation_input_tokens: usage.cache_creation_input_tokens ?? prev.cache_creation_input_tokens,
                                };
                            }
                            const nextUsage = totalTokens(lastAssistantUsage);
                            if (nextUsage !== lastAssistantTotalUsage) {
                                lastAssistantTotalUsage = nextUsage;
                                await sendUpdate({
                                    sessionId: params.sessionId,
                                    update: {
                                        sessionUpdate: "usage_update",
                                        used: nextUsage,
                                        size: session.contextWindowSize,
                                    },
                                });
                            }
                        }
                        for (const notification of streamEventToAcpNotifications(message, params.sessionId)) {}
                        break;
                    }
                }
`;

	// One consumer per session, holding its usage counters across messages the
	// way the adapter's runConsumer closure does.
	function patchedConsumer() {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, streamBranch);
		expect(patchClaudeContextWindowProbe(adapterPath)).toBe(true);
		expect(patchClaudeContextWindowProbe(adapterPath)).toBe(false);
		const consumer = new Function("session", "sendUpdate", "logger", `
			const params = { sessionId: "s" };
			const DEFAULT_CONTEXT_WINDOW = 200000;
			const ZERO_USAGE = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
			const inferContextWindowFromModel = (text) => /\\b1m\\b/i.test(text) ? 1000000 : null;
			const snapshotFromUsage = (usage) => ({ ...ZERO_USAGE, ...usage });
			const totalTokens = (usage) => Object.values(usage).reduce((sum, tokens) => sum + tokens, 0);
			const streamEventToAcpNotifications = () => [];
			let lastAssistantUsage = null, lastAssistantModel, lastAssistantTotalUsage = null;
			return {
				logger,
				newTurn() { session.activeTurn = {}; lastAssistantUsage = null; lastAssistantTotalUsage = null; },
				async stream(message) { ${readFileSync(adapterPath, "utf8")} },
			};
		`);
		const updates = [];
		const errors = [];
		const logger = { error: (...args) => errors.push(args) };
		const consume = (session) => consumer(session, async ({ update }) => { updates.push([update.used, update.size]); }, logger);
		return { consume, updates, errors };
	}

	const start = (model, input_tokens) => ({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { model, usage: { input_tokens } } } });
	const delta = (output_tokens) => ({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens } } });

	function freshSession(modelId, getContextUsage) {
		return {
			contextWindowSize: 200000,
			contextWindowAuthoritative: false,
			models: { currentModelId: modelId },
			query: { getContextUsage: vi.fn(getContextUsage) },
		};
	}

	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

	it("publishes a fable session's 1M window with the latest usage, however late the SDK answers", async () => {
		const { consume, updates } = patchedConsumer();
		let answer;
		const session = freshSession("claude-fable-5-1", () => new Promise((resolve) => { answer = resolve; }));
		const turn = consume(session);
		vi.useFakeTimers();
		try {
			await turn.stream(start("claude-fable-5-1", 206000));
			await turn.stream(start("claude-fable-5-1", 207000));
			await turn.stream(delta(500));
			await vi.advanceTimersByTimeAsync(10000);
			answer({ totalTokens: 206000, rawMaxTokens: 1000000 });
		} finally {
			vi.useRealTimers();
		}
		await settle();
		expect(session.query.getContextUsage).toHaveBeenCalledTimes(1);
		expect(updates).toEqual([[206000, 200000], [207000, 200000], [207500, 200000], [207500, 1000000]]);
		expect(session.contextWindowAuthoritative).toBe(true);
	});

	it("leaves a window the adapter already knows", async () => {
		const { consume } = patchedConsumer();
		const known = freshSession("claude-fable-5-1", async () => ({ rawMaxTokens: 1 }));
		known.contextWindowAuthoritative = true;
		const named = freshSession("opus[1m]", async () => ({ rawMaxTokens: 1 }));
		await consume(known).stream(start("claude-fable-5-1", 10));
		await consume(named).stream(start("claude-opus-4-8[1m]", 10));
		expect(named.contextWindowSize).toBe(1000000);
		for (const session of [known, named]) expect(session.query.getContextUsage).not.toHaveBeenCalled();
	});

	it("publishes nothing more when the probe fails, confirms 200k, loses a race, or a new turn starts", async () => {
		const { consume, updates, errors } = patchedConsumer();
		// A result, then a model switch, set the window while the probe ran.
		const racing = (change) => async (session) => { await null; Object.assign(session, change); return { rawMaxTokens: 1000000 }; };
		const cases = [
			[async () => { throw new Error("closed"); }, [200000, false]],
			[async () => ({ rawMaxTokens: 0 }), [200000, false]],
			[async () => ({}), [200000, false]],
			[async () => ({ rawMaxTokens: 200000 }), [200000, true]],
			[racing({ contextWindowSize: 900000, contextWindowAuthoritative: true }), [900000, true]],
			[racing({ contextWindowSize: 150000, models: { currentModelId: "claude-haiku-5-5" } }), [150000, false]],
			[async (_, turn) => { await null; turn.newTurn(); return { rawMaxTokens: 1000000 }; }, [1000000, true]],
		];
		for (const [answer, window] of cases) {
			const session = freshSession("claude-fable-5-1", () => answer(session, turn));
			const turn = consume(session);
			await turn.stream(start("claude-fable-5-1", 10));
			await settle();
			expect([session.contextWindowSize, session.contextWindowAuthoritative]).toEqual(window);
		}
		expect(errors).toHaveLength(1);
		expect(updates).toEqual(cases.map(() => [10, 200000]));
	});

	it("probes again after switching back to a model, whatever became of its earlier probe", async () => {
		for (const earlier of ["discarded", "failed", "pending"]) {
			const { consume, updates } = patchedConsumer();
			const answers = [];
			const session = freshSession("claude-fable-5-1", () => new Promise((resolve, reject) => answers.push({ resolve, reject })));
			const turn = consume(session);
			// The adapter's switch path replaces session.models and reseeds the window from the "1m" heuristic.
			const switchTo = (model) => Object.assign(session, {
				models: { currentModelId: model }, contextWindowSize: model.includes("[1m]") ? 1000000 : 200000,
			});
			await turn.stream(start("claude-fable-5-1", 300));
			switchTo("claude-opus-4-8[1m]");
			await turn.stream(start("claude-opus-4-8[1m]", 300));
			if (earlier === "discarded") answers[0].resolve({ rawMaxTokens: 1000000 });
			if (earlier === "failed") answers[0].reject(new Error("closed"));
			await settle();
			switchTo("claude-fable-5-1");
			await turn.stream(start("claude-fable-5-1", 310));
			expect(answers).toHaveLength(2);
			// Still pending, the first answer may describe the other model.
			answers[0].resolve({ rawMaxTokens: 1 });
			await settle();
			expect(session.contextWindowSize).toBe(200000);
			answers[1].resolve({ rawMaxTokens: 1000000 });
			await settle();
			expect(updates.at(-1)).toEqual([310, 1000000]);
		}
	});

	it("retries a failed probe on a later turn, never while one is pending", async () => {
		const { consume, updates } = patchedConsumer();
		const answers = [];
		const session = freshSession("claude-fable-5-1", () => new Promise((resolve, reject) => answers.push({ resolve, reject })));
		const turn = consume(session);
		await turn.stream(start("claude-fable-5-1", 100));
		turn.newTurn();
		await turn.stream(start("claude-fable-5-1", 200));
		expect(answers).toHaveLength(1);
		answers[0].reject(new Error("closed"));
		await settle();
		// This turn has not asked yet.
		await turn.stream(start("claude-fable-5-1", 210));
		answers[1].resolve({ rawMaxTokens: 0 });
		await settle();
		await turn.stream(start("claude-fable-5-1", 220));
		expect(answers).toHaveLength(2);
		// The turn was cancelled before its result corrected the window.
		turn.newTurn();
		await turn.stream(start("claude-fable-5-1", 230));
		answers[2].resolve({ rawMaxTokens: 1000000 });
		await settle();
		expect(session.query.getContextUsage).toHaveBeenCalledTimes(3);
		expect(updates.at(-1)).toEqual([230, 1000000]);
	});

	it("ignores indentation but fails packaging without modifying a changed adapter", () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, streamBranch.replace(/^ {8}/gm, ""));
		expect(patchClaudeContextWindowProbe(adapterPath)).toBe(true);
		const publish = /lastAssistantTotalUsage = nextUsage;[\s\S]*?\}\);/;
		for (const changed of [
			streamBranch.replace("!session.contextWindowAuthoritative &&", ""),
			streamBranch.replace("message.parent_tool_use_id === null &&", ""),
			streamBranch.replace("if (nextUsage !== lastAssistantTotalUsage)", "if (nextUsage !== lastAssistantTotalUsage && false)"),
			streamBranch.replace(publish, (code) => `/* ${code} */`),
			streamBranch + streamBranch,
			// A brace in a comment must not become the insertion point.
			streamBranch.replace("session.contextWindowSize = inferred;", "$&\n// } end heuristic"),
			// The branch is commented out from outside the compared text.
			streamBranch.replace(/if \(message\.parent_tool_use_id[\s\S]*?(?=break;)/, (code) => `/*\n${code}*/ `),
			streamBranch.replace("if (message.parent_tool_use_id === null &&", "if (message.event &&\n// $&"),
			streamBranch.replace('case "stream_event": {', 'case "assistant": {'),
		]) {
			writeFileSync(adapterPath, changed);
			expect(() => patchClaudeContextWindowProbe(adapterPath)).toThrow("context window patch");
			expect(readFileSync(adapterPath, "utf8")).toBe(changed);
		}
	});
});

describe("patchClaudeFoldedPromptSettlement", () => {
	it("routes a task-notification result that names a pending prompt to the user lane", () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, `
        const findUnsettledTurn = (uuid) => (session.turnQueue ?? []).find((t) => t.promptUuid === uuid && !t.settled);
                    case "result": {
                        const isAutonomousResult = message.origin != null && AUTONOMOUS_RESULT_ORIGINS.has(message.origin.kind);
                        try {
`);

		expect(patchClaudeFoldedPromptSettlement(adapterPath)).toBe(true);
		expect(patchClaudeFoldedPromptSettlement(adapterPath)).toBe(false);
		const patched = readFileSync(adapterPath, "utf8");

		const start = patched.indexOf("// AO: a result naming a pending prompt answers it.");
		const end = patched.indexOf("try {", start);
		const classify = new Function("message", "session", `
			const AUTONOMOUS_RESULT_ORIGINS = new Set(["task-notification", "peer"]);
			const isHeldOpen = (turn) => turn.deferredSettle !== undefined && !turn.settled;
			const findUnsettledTurn = (uuid) => (session.turnQueue ?? []).find((t) => t.promptUuid === uuid && !t.settled);
			${patched.slice(start, end)}
			return isAutonomousResult;
		`);
		const notification = { kind: "task-notification" };
		const session = {
			turnQueue: [
				{ promptUuid: "pending", settled: false },
				{ promptUuid: "settled", settled: true },
				{ promptUuid: "held", settled: false, deferredSettle: { stopReason: "end_turn" } },
			],
		};

		expect(classify({ origin: notification, user_message_uuids: ["pending"] }, session)).toBe(false);
		expect(classify({ origin: notification, user_message_uuid: "pending" }, session)).toBe(false);
		expect(classify({ origin: notification, user_message_uuids: ["settled", "held", "unknown"] }, session)).toBe(true);
		expect(classify({ origin: notification }, session)).toBe(true);
		expect(classify({ origin: { kind: "human" } }, session)).toBe(false);
		expect(classify({}, session)).toBe(false);
	});

	it("fails packaging when the adapter's classification changes", () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, "const isAutonomousResult = isAutonomous(message);\n");

		expect(() => patchClaudeFoldedPromptSettlement(adapterPath)).toThrow(/folded-prompt patch/);
	});
});

describe("patchClaudeStaleIdleDebt", () => {
	it("drops unpaid idle debt when Claude starts running again", () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, `
                            case "session_state_changed": {
                                session.lastSessionState = message.state;
                                if (message.state === "idle") {
                                    if (session.owedTrailingIdles > 0) {
                                        session.owedTrailingIdles--;
                                    }
                                }
                                break;
                            }
`);

		expect(patchClaudeStaleIdleDebt(adapterPath)).toBe(true);
		expect(patchClaudeStaleIdleDebt(adapterPath)).toBe(false);
		const patched = readFileSync(adapterPath, "utf8");

		const start = patched.indexOf("// AO: drop idle debt that can no longer be paid.");
		const end = patched.indexOf("break;", start);
		const onState = new Function("message", "session", `${patched.slice(start, end)}`);
		const session = { lastSessionState: "idle", owedTrailingIdles: 2 };

		onState({ state: "idle" }, session);
		expect(session.owedTrailingIdles).toBe(1);
		onState({ state: "running" }, session);
		expect(session.owedTrailingIdles).toBe(0);
		session.owedTrailingIdles = 1;
		onState({ state: "running" }, session);
		expect(session.owedTrailingIdles).toBe(1);
		onState({ state: "idle" }, session);
		expect(session.owedTrailingIdles).toBe(0);
		expect(session.lastSessionState).toBe("idle");
	});

	it("fails packaging when the adapter's state handling changes", () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, 'case "session_state_changed": {\n');

		expect(() => patchClaudeStaleIdleDebt(adapterPath)).toThrow(/idle-debt patch/);
	});
});

describe("patchClaudeCompactionStatus", () => {
	// claude-agent-acp 0.70's status case, as compiled.
	const statusCase = `
                            case "status": {
                                if (message.status === "compacting") {
                                    compactionInProgress = true;
                                    await sendUpdate({
                                        sessionId: message.session_id,
                                        update: {
                                            sessionUpdate: "agent_message_chunk",
                                            content: { type: "text", text: "Compacting..." },
                                        },
                                    });
                                }
                                else if (message.compact_result === "success" && compactionInProgress) {
                                    compactionInProgress = false;
                                    await sendUpdate({
                                        sessionId: message.session_id,
                                        update: {
                                            sessionUpdate: "agent_message_chunk",
                                            content: { type: "text", text: "\\n\\nCompacting completed." },
                                        },
                                    });
                                }
                                else if (message.compact_result === "failed" && compactionInProgress) {
                                    compactionInProgress = false;
                                    const reason = message.compact_error ? \`: \${message.compact_error}\` : ".";
                                    await sendUpdate({
                                        sessionId: message.session_id,
                                        update: {
                                            sessionUpdate: "agent_message_chunk",
                                            content: { type: "text", text: \`\\n\\nCompacting failed\${reason}\` },
                                        },
                                    });
                                }
                                break;
                            }
                            case "compact_boundary": {
                                const usedTokens = await fetchContextUsedTokens(session.query, this.logger);
                                lastAssistantUsage = null;
                                lastAssistantTotalUsage = usedTokens ?? 0;
                                await sendUpdate({
                                    sessionId: message.session_id,
                                    update: {
                                        sessionUpdate: "usage_update",
                                        used: lastAssistantTotalUsage,
                                        size: session.contextWindowSize,
                                    },
                                });
                                break;
                            }
`;

	function boundaryHandler(usedTokens) {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, statusCase);
		patchClaudeCompactionStatus(adapterPath);
		const patched = readFileSync(adapterPath, "utf8");
		const start = patched.indexOf("const usedTokens = await fetchContextUsedTokens");
		const body = patched.slice(start, patched.indexOf("break;", start));
		const sent = [];
		const AsyncFunction = (async () => {}).constructor;
		const run = new AsyncFunction("message", "session", "sendUpdate", "fetchContextUsedTokens", `
			let lastAssistantUsage, lastAssistantTotalUsage;
			${body}
		`);
		const onBoundary = (message) => run(
			{ session_id: "s1", ...message },
			{ query: {}, contextWindowSize: 200000 },
			async (update) => { sent.push(update.update); },
			async () => usedTokens,
		);
		return { onBoundary, sent };
	}

	function statusHandler() {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, statusCase);
		expect(patchClaudeCompactionStatus(adapterPath)).toBe(true);
		expect(patchClaudeCompactionStatus(adapterPath)).toBe(false);
		const patched = readFileSync(adapterPath, "utf8");
		const start = patched.indexOf('if (message.status === "compacting")');
		const body = patched.slice(start, patched.indexOf("break;", start));
		const sent = [];
		const session = { emittedAssistantText: false };
		const AsyncFunction = (async () => {}).constructor;
		const run = new AsyncFunction("message", "session", "sendUpdate", "state", `
			let compactionInProgress = state.inProgress;
			${body}
			state.inProgress = compactionInProgress;
		`);
		const state = { inProgress: false };
		const onStatus = (message) => run({ session_id: "s1", ...message }, session, async (update) => { sent.push(update); }, state);
		return { onStatus, sent, session };
	}

	it("reports a compaction that runs and settles as status, never as reply text", async () => {
		const { onStatus, sent, session } = statusHandler();

		await onStatus({ status: "compacting" });
		await onStatus({ status: "compacting" });
		await onStatus({ status: null, compact_result: "success" });
		// The SDK repeats the terminal status; only the first one is reported.
		await onStatus({ status: null, compact_result: "success" });

		expect(sent.map((update) => update.update)).toEqual([
			{ sessionUpdate: "session_info_update", _meta: { "ao/compaction": { status: "started" } } },
			{ sessionUpdate: "session_info_update", _meta: { "ao/compaction": { status: "started" } } },
			{ sessionUpdate: "session_info_update", _meta: { "ao/compaction": { status: "completed" } } },
		]);
		expect(sent.every((update) => update.sessionId === "s1")).toBe(true);
		expect(session.emittedAssistantText).toBe(true);
	});

	it("carries the SDK's reason when compaction fails", async () => {
		const { onStatus, sent } = statusHandler();

		await onStatus({ status: "compacting" });
		await onStatus({ status: null, compact_result: "failed", compact_error: "Conversation too long" });

		expect(sent.at(-1).update).toEqual({
			sessionUpdate: "session_info_update",
			_meta: { "ao/compaction": { status: "failed", error: { message: "Conversation too long" } } },
		});
	});

	it("reports what the compaction freed at its boundary, before the usage it publishes", async () => {
		const { onBoundary, sent } = boundaryHandler(56805);

		await onBoundary({ compact_metadata: { trigger: "auto", pre_tokens: 73559, post_tokens: 19805 } });

		expect(sent).toEqual([
			{ sessionUpdate: "session_info_update", _meta: { "ao/compaction": { status: "completed", tokensBefore: 110559, tokensAfter: 56805 } } },
			{ sessionUpdate: "usage_update", used: 56805, size: 200000 },
		]);
	});

	it("falls back to the SDK's own scale when the context usage is unknown", async () => {
		const { onBoundary, sent } = boundaryHandler(null);

		await onBoundary({ compact_metadata: { pre_tokens: 73559, post_tokens: 19805 } });

		expect(sent[0]._meta["ao/compaction"]).toEqual({ status: "completed", tokensBefore: 73559, tokensAfter: 19805 });
	});

	it("fails packaging when the adapter's compaction banners change", () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, statusCase.replace("Compacting...", "Compacting…"));

		expect(() => patchClaudeCompactionStatus(adapterPath)).toThrow(/compaction status patch/);
	});
});

describe("patchClaudeSteerSettlement", () => {
	// claude-agent-acp 0.70's steer and settle lanes, cut down to the lines the
	// settlement patches anchor on. Each test replays an SDK frame order a real
	// session produces.
	const consumerSource = `
function isSteering(turn) {
    return turn != null && turn.steeredEchoes !== undefined && !turn.settled;
}
const AUTONOMOUS_RESULT_ORIGINS = new Set(["task-notification", "peer"]);
const isHeldOpen = (turn) => turn != null && turn.deferredSettle !== undefined && !turn.settled;
const findUnsettledTurn = (uuid) => session.turnQueue.find((t) => t.promptUuid === uuid && !t.settled);
const ensureActiveTurn = () => { session.activeTurn ??= session.turnQueue.find((turn) => !turn.settled); };
const recordResultForOrphanCommands = () => {};
const settleActive = (outcome) => {
    session.activeTurn.settled = outcome;
    session.activeTurn = undefined;
};
const settleDeferredIfDrained = () => {
    if (isHeldOpen(session.activeTurn)) settleActive(session.activeTurn.deferredSettle);
};
function steer(steeredUuid) {
        const turnInFlight = session.turnQueue.find((turn) => !turn.settled);
        (turnInFlight.steeredEchoes ??= new Set()).add(steeredUuid);
        if (turnInFlight.deferredSettle !== undefined) {
            turnInFlight.steeredSettle = turnInFlight.deferredSettle;
            turnInFlight.deferredSettle = undefined;
        }
}
function onMessage(message) {
        const settleOrDefer = (outcome) => {
            if (isSteering(session.activeTurn)) {
                session.activeTurn.steeredSettle = outcome;
                return;
            }
            settleActive(outcome);
        };
        switch (message.type) {
                    case "result": {
                        const isAutonomousResult = message.origin != null && AUTONOMOUS_RESULT_ORIGINS.has(message.origin.kind);
                        try {
                            if (!isAutonomousResult) {
                                recordResultForOrphanCommands();
                                ensureActiveTurn();
                            }
                            const owesTrailingIdle = isAutonomousResult || !isSteering(session.activeTurn);
                            if (owesTrailingIdle &&
                                (isAutonomousResult || !session.cancelled || !session.activeTurn)) {
                                session.owedTrailingIdles++;
                            }
                            if (!isAutonomousResult && !session.cancelled && session.activeTurn) {
                                settleOrDefer(message.result);
                            }
                        } finally {}
                        break;
                    }
                    case "user": {
                            if ("isReplay" in message && message.isReplay) {
                                if (isSteering(session.activeTurn)) {
                                    session.activeTurn.steeredEchoes.delete(message.uuid);
                                }
                                break;
                            }
                        break;
                    }
                    case "system": {
                        switch (message.subtype) {
                            case "session_state_changed": {
                                session.lastSessionState = message.state;
                                if (message.state === "idle") {
                                    if (isHeldOpen(session.activeTurn)) {
                                        if (session.owedTrailingIdles > 0) {
                                            session.owedTrailingIdles--;
                                        }
                                        settleDeferredIfDrained();
                                    }
                                    else if (session.owedTrailingIdles > 0) {
                                        // Absorb a settled turn's trailing idle. Also covers a
                                        session.owedTrailingIdles--;
                                    }
                                    else if (isSteering(session.activeTurn)) {
                                        // Plain Turn so the fields can be cleared below; isSteering
                                        // narrows steeredEchoes to non-optional.
                                        const steered = session.activeTurn;
                                        if (steered.steeredEchoes?.size === 0 && steered.steeredSettle !== undefined) {
                                            // Via the subagent gate, not settleActive: a steered turn
                                            // can also have spawned background subagents, which own it
                                            // from here (settles now if none is live, holds otherwise).
                                            steered.deferredSettle = steered.steeredSettle;
                                            steered.steeredEchoes = undefined;
                                            steered.steeredSettle = undefined;
                                            settleDeferredIfDrained();
                                        }
                                    }
                                    else if (!session.cancelled && session.activeTurn) {
                                        settleActive("rejected: idle without a result (#825)");
                                    }
                                }
                                break;
                            }
                        }
                        break;
                    }
        }
}
`;

	function steerConsumer({ fold = true } = {}) {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, consumerSource);
		// Same order as scripts/build-acp-runtime.mjs.
		if (fold) patchClaudeFoldedPromptSettlement(adapterPath);
		patchClaudeStaleIdleDebt(adapterPath);
		expect(patchClaudeSteerSettlement(adapterPath)).toBe(true);
		expect(patchClaudeSteerSettlement(adapterPath)).toBe(false);

		const session = { turnQueue: [], owedTrailingIdles: 0, lastSessionState: "idle" };
		const consumer = new Function("session", `${readFileSync(adapterPath, "utf8")}\nreturn { steer, onMessage };`)(session);
		const turn = { promptUuid: "prompt" };
		session.turnQueue.push(turn);
		session.activeTurn = turn;
		return {
			session,
			turn,
			steer: consumer.steer,
			result: (fields) => consumer.onMessage({ type: "result", origin: { kind: "human" }, ...fields }),
			echo: (uuid) => consumer.onMessage({ type: "user", isReplay: true, uuid }),
			state: (state) => consumer.onMessage({ type: "system", subtype: "session_state_changed", state }),
		};
	}

	it("settles at the result that names the steer, which still owes its trailing idle", () => {
		const { session, turn, steer, result, echo, state } = steerConsumer();
		steer("steer");
		result({ result: "interrupted", user_message_uuid: "prompt" });
		echo("steer");
		result({ result: "steered", user_message_uuids: ["steer"] });
		expect(turn.settled).toBe("steered");
		expect(session.owedTrailingIdles).toBe(1);

		// The next prompt's echo can land before that trailing idle.
		const next = { promptUuid: "next" };
		session.turnQueue.push(next);
		session.activeTurn = next;
		state("idle");
		expect(next.settled).toBeUndefined();
		result({ result: "answer", user_message_uuid: "next" });
		expect(next.settled).toBe("answer");
	});

	it("waits for the steered result when an idle lands after the steered echo", () => {
		const { session, turn, steer, result, echo, state } = steerConsumer();
		result({ origin: { kind: "task-notification" }, result: "autonomous" });
		steer("steer");
		result({ result: "interrupted", user_message_uuid: "prompt" });
		echo("steer");
		state("idle"); // the autonomous cycle's lagging trailer
		expect(turn.settled).toBeUndefined();

		result({ result: "steered" });
		state("idle");
		expect(turn.settled).toBe("steered");
		expect(session.owedTrailingIdles).toBe(0);
	});

	it("settles a ready steered turn ahead of idle debt and leaves the debt to the running sweep", () => {
		const { session, turn, steer, result, echo, state } = steerConsumer();
		result({ origin: { kind: "task-notification" }, result: "autonomous" });
		steer("steer");
		result({ result: "interrupted", user_message_uuid: "prompt" });
		echo("steer");
		result({ result: "steered" });
		state("idle"); // Claude Code coalesced the autonomous trailer into this idle
		expect(turn.settled).toBe("steered");
		expect(session.owedTrailingIdles).toBe(1);
		state("running");
		expect(session.owedTrailingIdles).toBe(0);
	});

	it.each([true, false])("lets an autonomous result that names the steer answer it (fold patch: %s)", (fold) => {
		const { session, turn, steer, result, echo } = steerConsumer({ fold });
		steer("steer");
		echo("steer");
		result({ origin: { kind: "task-notification" }, result: "hand-back", user_message_uuids: ["steer"] });
		expect(turn.settled).toBe("hand-back");
		expect(session.owedTrailingIdles).toBe(1);
	});

	it.each([true, false])("settles a queued prompt whose steer an autonomous cycle folded in (fold patch: %s)", (fold) => {
		const { session, turn, steer, result } = steerConsumer({ fold });
		session.activeTurn = undefined; // Claude Code's own cycle is running; the prompt is still queued
		steer("steer");
		result({
			origin: { kind: "task-notification" },
			result: "folded",
			user_message_uuid: "steer",
			user_message_uuids: ["prompt", "steer"],
		});
		expect(turn.settled).toBe("folded");
		expect(session.owedTrailingIdles).toBe(1);
	});

	it("keeps the steer lane while another steer is still outstanding", () => {
		const { turn, steer, result, echo, state } = steerConsumer();
		steer("first");
		steer("second");
		result({ result: "first answer", user_message_uuids: ["first"] });
		expect(turn.settled).toBeUndefined();
		expect([...turn.steeredEchoes]).toEqual(["second"]);
		state("idle");
		expect(turn.settled).toBeUndefined();

		echo("second");
		result({ result: "second answer", user_message_uuids: ["second"] });
		expect(turn.settled).toBe("second answer");
	});

	it("leaves a cancelled turn's steers to cancel()", () => {
		const { session, turn, steer, result } = steerConsumer();
		steer("steer");
		session.cancelled = true;
		result({ origin: { kind: "task-notification" }, result: "cancelled", user_message_uuid: "steer" });
		expect(turn.steeredEchoes).toEqual(new Set(["steer"]));
	});

	it("fails packaging without modifying a changed adapter", () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		const changed = consumerSource.replace("ensureActiveTurn();", "await ensureActiveTurn(message.user_message_uuid);");
		writeFileSync(adapterPath, changed);

		expect(() => patchClaudeSteerSettlement(adapterPath)).toThrow(/steer settlement patch/);
		expect(readFileSync(adapterPath, "utf8")).toBe(changed);
	});
});

describe("pruneNodeDistribution", () => {
	it("removes Unix package-manager links before deleting their targets", () => {
		const nodeRoot = temporaryDirectory();
		const bin = join(nodeRoot, "bin");
		const npmBin = join(nodeRoot, "lib", "node_modules", "npm", "bin");
		mkdirSync(bin, { recursive: true });
		mkdirSync(npmBin, { recursive: true });
		writeFileSync(join(bin, "node"), "node");
		writeFileSync(join(npmBin, "npm-cli.js"), "npm");
		writeFileSync(join(npmBin, "npx-cli.js"), "npx");
		symlinkSync("../lib/node_modules/npm/bin/npm-cli.js", join(bin, "npm"));
		symlinkSync("../lib/node_modules/npm/bin/npx-cli.js", join(bin, "npx"));
		symlinkSync("../lib/node_modules/corepack/dist/corepack.js", join(bin, "corepack"));

		pruneNodeDistribution(nodeRoot);

		expect(readdirSync(bin)).toEqual(["node"]);
		expect(existsSync(join(nodeRoot, "lib"))).toBe(false);
	});

	it("removes package-manager files and modules from a Windows distribution", () => {
		const nodeRoot = temporaryDirectory();
		writeFileSync(join(nodeRoot, "node.exe"), "node");
		writeFileSync(join(nodeRoot, "LICENSE"), "license");
		for (const name of ["corepack", "corepack.cmd", "npm", "npm.cmd", "npx", "npx.cmd"]) {
			writeFileSync(join(nodeRoot, name), name);
		}
		mkdirSync(join(nodeRoot, "node_modules", "npm"), { recursive: true });

		pruneNodeDistribution(nodeRoot);

		expect(readdirSync(nodeRoot).sort()).toEqual(["LICENSE", "node.exe"]);
	});
});

function temporaryDirectory() {
	const directory = mkdtempSync(join(tmpdir(), "ao-acp-runtime-test-"));
	temporaryDirectories.push(directory);
	return directory;
}

describe("archiveExtraction", () => {
	// Extraction must not go through PowerShell's Expand-Archive: it is bound by
	// MAX_PATH, and with LongPathsEnabled=0 a deep checkout pushes Node's bundled
	// npm tree past 260 characters, where it fails while still exiting zero.
	it("uses bsdtar for the Windows zip", () => {
		expect(archiveExtraction("C:\\w\\node.zip", "C:\\w", {
			platform: "win32",
			systemRoot: "C:\\Windows",
		})).toEqual({
			command: "C:\\Windows\\System32\\tar.exe",
			args: ["-xf", "C:\\w\\node.zip", "-C", "C:\\w"],
		});
	});

	it("keeps gzip handling on the other platforms", () => {
		for (const platform of ["darwin", "linux"]) {
			expect(archiveExtraction("/w/node.tar.gz", "/w", { platform })).toEqual({
				command: "tar",
				args: ["-xzf", "/w/node.tar.gz", "-C", "/w"],
			});
		}
	});

	it("never shells out to a command interpreter", () => {
		for (const platform of ["win32", "darwin", "linux"]) {
			const { command } = archiveExtraction("/w/a", "/w", { platform, systemRoot: "C:\\Windows" });
			expect(command).not.toMatch(/powershell|cmd\.exe|\bsh\b/i);
		}
	});
});
