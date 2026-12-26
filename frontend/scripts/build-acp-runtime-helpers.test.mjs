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
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	archiveExtraction,
	createWorkDirectory,
	npmInvocation,
	patchClaudeContextWindow,
	patchClaudeHibernationCheck,
	patchClaudeHistoryReplay,
	patchClaudePlaceholderTurn,
	patchClaudeSteering,
	patchClaudeDenyReason,
	patchClaudePermissionFallback,
	patchClaudeMcpServers,
	patchClaudeBackgroundTasks,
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
			"claude-host.mjs",
			"sandbox-launcher.mjs",
			"sandbox-policy.mjs",
		]);
	});
});

describe("Claude Agent SDK pin", () => {
	it("matches the version the ACP adapter pins, so the runtime ships one copy", () => {
		const { packages } = JSON.parse(readFileSync(join(import.meta.dirname, "../acp-runtime/package-lock.json"), "utf8"));
		const sdk = "@anthropic-ai/claude-agent-sdk";
		expect(packages[""].dependencies[sdk]).toBe(packages["node_modules/@agentclientprotocol/claude-agent-acp"].dependencies[sdk]);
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

describe("patchClaudeBackgroundTasks", () => {
	function harness() {
		const path = join(temporaryDirectory(), "tasks.js");
		writeFileSync(path, `function dispatch(session, message) { switch(message.subtype ?? message.type) {
			case "task_started": break; case "task_updated": break;
			case "task_notification": break; case "background_tasks_changed": break;
			case "user":
			case "assistant": { break; }
		} }
		function closeQueryStream(session) { session.queryClosed = true; }
		connection.onRequest(GOAL_CONTROL_METHOD, { parse: parseGoalRequest }, (ctx) => agent.goal(ctx.params));`);
		expect(patchClaudeBackgroundTasks(path)).toBe(true);
		expect(patchClaudeBackgroundTasks(path)).toBe(false);
		const handlers = new Map();
		const connection = { onRequest(method, _parser, handler) { handlers.set(method, handler); return connection; } };
		const session = {};
		const notifications = [];
		const client = { async extNotification(method, params) { notifications.push({ method, params }); } };
		const { dispatch, closeQueryStream } = new Function("connection", "agent", "GOAL_CONTROL_METHOD", "parseGoalRequest", "RequestError", `${readFileSync(path, "utf8")}\nreturn { dispatch, closeQueryStream };`)(
			connection, { client, sessions: { native: session } }, "goal", p => p,
			{ invalidParams: () => new Error("invalid session"), methodNotFound: () => new Error("unavailable"), internalError: (data, message) => Object.assign(new Error(message), { code: -32603, data }) },
		);
		return { emit: message => dispatch(session, message), read: (watch = false) => handlers.get("_ao/session/background_tasks")({ params: { sessionId: "native", watch } }), close: () => closeQueryStream(session), session, handlers, notifications };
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

	it("notifies a watching client about membership and completion without sending task contents", () => {
		const h = harness();
		expect(h.read(true)).toEqual({ watching: true, ready: false });
		const method = "_ao/session/background_tasks_changed";
		h.emit({ subtype: "task_started", task_id: "foreground" });
		expect(h.notifications).toEqual([]);
		h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "job", task_type: "local_bash" }] });
		h.emit({ subtype: "task_updated", task_id: "job", patch: { status: "failed" } });
		h.emit({ subtype: "task_notification", task_id: "job", status: "failed" });
		expect(h.notifications).toEqual(Array(2).fill({ method, params: { sessionId: "native" } }));
		expect(h.read().tasks).toMatchObject([{ id: "job", state: "failed" }]);
	});

	it("notifies a watching client when Claude's process is gone, so its tasks stop being listed", () => {
		const h = harness();
		h.read(true);
		h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "server", task_type: "local_bash" }] });
		h.notifications.length = 0;
		h.close();
		expect(h.notifications).toEqual([{ method: "_ao/session/background_tasks_changed", params: { sessionId: "native" } }]);
		expect(() => h.read(true)).toThrow("invalid session");
	});

	it("counts only the complete native background set, not foreground starts", () => {
		const h = harness();
		expect(h.read()).toEqual({ watching: false, ready: false });
		h.emit({ subtype: "task_started", task_id: "foreground", task_type: "local_bash" });
		h.emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "server", task_type: "local_bash", description: "Dev server" }] });
		expect(h.read().tasks).toMatchObject([{ id: "server", kind: "shell", description: "Dev server", state: "running" }]);
		h.emit({ subtype: "task_notification", task_id: "foreground", status: "completed" });
		expect(h.read().tasks).toHaveLength(1);
		// A missed completion bookend cannot wedge the count.
		h.emit({ subtype: "background_tasks_changed", tasks: [] });
		expect(h.read()).toEqual({ watching: false, tasks: [] });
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
		function closeQueryStream(session) { session.queryClosed = true; }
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

describe("patchClaudeMcpServers", () => {
	const marker = "connection.onRequest(GOAL_CONTROL_METHOD, { parse: parseGoalRequest }, (ctx) => agent.goal(ctx.params));";

	it("returns Claude's sign-in page and reports the servers once it connects", async () => {
		vi.useFakeTimers();
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, marker);
		expect(patchClaudeMcpServers(adapterPath)).toBe(true);
		expect(patchClaudeMcpServers(adapterPath)).toBe(false);
		const handlers = new Map();
		const connection = { onRequest: (method, parser, handler) => {
			handlers.set(method, (ctx) => handler({ params: parser.parse(ctx.params) }));
			return connection;
		} };
		let status = "needs-auth";
		const query = {
			mcpAuthenticate: vi.fn(async (server) => ({ requiresUserAction: true, authUrl: `https://auth.example/${server}` })),
			mcpServerStatus: vi.fn(async () => [{ name: "tracker", status, scope: "user" }]),
		};
		const notifications = [];
		const agent = {
			sessions: { native: { query } },
			client: { extNotification: async (method, params) => { notifications.push({ method, params }); } },
		};
		new Function("connection", "agent", "GOAL_CONTROL_METHOD", "parseGoalRequest", "RequestError", readFileSync(adapterPath, "utf8"))(
			connection, agent, "goal", params => params, { invalidParams: (_, message) => new Error(message) },
		);
		const signIn = handlers.get("_ao/session/mcp_sign_in");
		const servers = (...mcp_servers) => ({ method: "_ao/session/mcp_servers", params: { sessionId: "native", mcp_servers } });
		const pending = servers({ name: "tracker", status: "pending" });
		const timedOut = servers({ name: "tracker", status: "needs-auth", error: "The sign-in timed out. Start again.", failureReason: "signInFailed" });
		await expect(signIn({ params: { sessionId: "native", server: "tracker" } })).resolves.toEqual({ authorizationUrl: "https://auth.example/tracker" });
		await vi.advanceTimersByTimeAsync(1000);
		expect(notifications).toEqual([pending]);
		status = "connected";
		await vi.advanceTimersByTimeAsync(1000);
		expect(notifications).toEqual([pending, servers({ name: "tracker", status: "connected" })]);
		query.mcpAuthenticate.mockResolvedValueOnce({ requiresUserAction: false });
		await expect(signIn({ params: { sessionId: "native", server: "tracker" } })).resolves.toEqual({ authorizationUrl: "" });
		expect(notifications).toHaveLength(3);
		expect(notifications.at(-1)).toEqual(servers({ name: "tracker", status: "connected" }));
		status = "needs-auth";
		for (let attempt = 0; attempt < 2; attempt++) {
			await signIn({ params: { sessionId: "native", server: "tracker" } });
			await vi.advanceTimersByTimeAsync(600000);
			expect(notifications.slice(-2)).toEqual([pending, timedOut]);
		}
		expect(notifications).toHaveLength(7);
		await signIn({ params: { sessionId: "native", server: "tracker" } });
		query.mcpServerStatus.mockRejectedValueOnce(new Error("query ended"));
		await vi.advanceTimersByTimeAsync(1000);
		expect(notifications.slice(-2)).toEqual([pending,
			servers({ name: "tracker", status: "needs-auth", error: "Could not check the sign-in. Start again.", failureReason: "signInFailed" })]);
		for (const sessionId of [undefined, "missing", "__proto__"]) {
			await expect(signIn({ params: { sessionId, server: "tracker" } })).rejects.toThrow("Live Claude session unavailable.");
		}
		await expect(signIn({ params: { sessionId: "native" } })).rejects.toThrow("Name the server");
		vi.useRealTimers();
	});

	it("reports each server's address when asked", async () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, marker);
		patchClaudeMcpServers(adapterPath);
		const handlers = new Map();
		const connection = { onRequest: (method, parser, handler) => {
			handlers.set(method, (ctx) => handler({ params: parser.parse(ctx.params) }));
			return connection;
		} };
		const query = { mcpServerStatus: vi.fn(async () => [{ name: "tracker", status: "connected", config: { type: "http", url: "https://mcp.tracker.example/mcp" } }]) };
		const notifications = [];
		const agent = {
			sessions: { native: { query } },
			client: { extNotification: async (method, params) => { notifications.push({ method, params }); } },
		};
		new Function("connection", "agent", "GOAL_CONTROL_METHOD", "parseGoalRequest", "RequestError", readFileSync(adapterPath, "utf8"))(
			connection, agent, "goal", params => params, { invalidParams: (_, message) => new Error(message) },
		);
		const status = handlers.get("_ao/session/mcp_status");
		await expect(status({ params: { sessionId: "native" } })).resolves.toEqual({});
		expect(notifications).toEqual([{ method: "_ao/session/mcp_servers", params: { sessionId: "native", mcp_servers: [{ name: "tracker", status: "connected", url: "https://mcp.tracker.example/mcp" }] } }]);
		await expect(status({ params: { sessionId: "missing" } })).rejects.toThrow("Live Claude session unavailable.");
	});

	it("turns a server off through Claude and reports the servers it now has", async () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, marker);
		patchClaudeMcpServers(adapterPath);
		const handlers = new Map();
		const connection = { onRequest: (method, parser, handler) => {
			handlers.set(method, (ctx) => handler({ params: parser.parse(ctx.params) }));
			return connection;
		} };
		const query = {
			toggleMcpServer: vi.fn(async () => {}),
			mcpServerStatus: vi.fn(async () => [{ name: "tracker", status: "disabled", scope: "user" }]),
		};
		const notifications = [];
		const agent = {
			sessions: { native: { query } },
			client: { extNotification: async (method, params) => { notifications.push({ method, params }); } },
		};
		new Function("connection", "agent", "GOAL_CONTROL_METHOD", "parseGoalRequest", "RequestError", readFileSync(adapterPath, "utf8"))(
			connection, agent, "goal", params => params, { invalidParams: (_, message) => new Error(message) },
		);
		const toggle = handlers.get("_ao/session/mcp_toggle");
		await expect(toggle({ params: { sessionId: "native", server: "tracker", enabled: false } })).resolves.toEqual({});
		expect(query.toggleMcpServer).toHaveBeenCalledWith("tracker", false);
		expect(notifications).toEqual([{ method: "_ao/session/mcp_servers", params: { sessionId: "native", mcp_servers: [{ name: "tracker", status: "disabled" }] } }]);
		query.mcpServerStatus.mockRejectedValueOnce(new Error("status unavailable"));
		await expect(toggle({ params: { sessionId: "native", server: "tracker", enabled: true } })).resolves.toEqual({});
		expect(notifications).toHaveLength(1);
		await expect(toggle({ params: { sessionId: "native", server: "tracker", enabled: "no" } })).rejects.toThrow("Name the server");
		await expect(toggle({ params: { sessionId: "missing", server: "tracker", enabled: true } })).rejects.toThrow("Live Claude session unavailable.");
	});

	it("fails packaging if the pinned extension registration changes", () => {
		const adapterPath = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(adapterPath, "connection.connect(stream);");
		expect(() => patchClaudeMcpServers(adapterPath)).toThrow("MCP server patch");
	});
});

describe("patchClaudeHibernationCheck", () => {
	const anchors = [
		"// claudeIsWorking(sessionId, session) {",
		"// liveBackgroundTasks: new Map(),",
		"// registered.idleCompaction = new IdleCompaction({",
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
		const agent = { sessions: { native: { liveBackgroundTasks: tasks } }, claudeIsWorking: () => false };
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
		agent.sessions.native.idleCompaction = { isCompacting: true };
		expect(check(ctx)).toEqual({ canHibernate: false });
		agent.sessions.native.idleCompaction.isCompacting = false;
		expect(check(ctx)).toEqual({ canHibernate: true });
		agent.claudeIsWorking = () => true;
		expect(check(ctx)).toEqual({ canHibernate: false });
		agent.claudeIsWorking = () => false;
		agent.sessions.native.adapterCommands = { busy: true };
		expect(check(ctx)).toEqual({ canHibernate: false });
		agent.sessions.native.adapterCommands.busy = false;
		agent.sessions.native.openUserInputs = new Set(["permission"]);
		expect(check(ctx)).toEqual({ canHibernate: false });
		agent.sessions.native.openUserInputs.clear();
		expect(check(ctx)).toEqual({ canHibernate: true });
		agent.sessions.native.aoTaskEndedAt = Date.now();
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

describe("patchClaudeContextWindow", () => {
	const source = `class Agent {
    async refreshSkillFiles(sessionId) {
        const session = this.sessions[sessionId];
                const usage = await session.query.getContextUsage();
        session.skillFiles = usage.skills;
    }
    refreshContextWindowInBackground(sessionId, session) {
        if (session.contextWindowAuthoritative)
            return;
        const { query } = session;
        const modelId = session.models.currentModelId;
        const stillCurrent = () => this.sessions[sessionId] === session &&
            session.query === query &&
            session.models.currentModelId === modelId;
        Promise.resolve()
            .then(() => readContextWindow(query))
            .then((window) => {
            if (!stillCurrent() || session.contextWindowAuthoritative)
                return;
            if (window === undefined)
                return;
            session.contextWindowSize = window;
            session.contextWindowAuthoritative = true;
        }, () => {});
    }
    sizes(session) {
        return [
            { size: session.contextWindowSize, },
            { size: session.contextWindowSize, },
            { size: session.contextWindowSize, },
            { size: session.contextWindowSize, },
        ].map(update => update.size);
    }
}`;
	const settle = () => new Promise(resolve => setImmediate(resolve));

	it("reads skills with the summary detail and reports Claude's compaction window", async () => {
		const path = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(path, source);
		expect(patchClaudeContextWindow(path)).toBe(true);
		expect(patchClaudeContextWindow(path)).toBe(false);
		const readContextWindow = vi.fn();
		const Agent = new Function("readContextWindow", `${readFileSync(path, "utf8")}\nreturn Agent;`)(readContextWindow);
		const agent = new Agent();
		const getContextUsage = vi.fn(async () => ({ skills: ["demo"] }));
		const session = { query: { getContextUsage }, models: { currentModelId: "opus" }, contextWindowSize: 1000000, contextWindowAuthoritative: true };
		agent.sessions = { s: session };

		await agent.refreshSkillFiles("s");
		expect(getContextUsage).toHaveBeenCalledWith({ detail: "summary" });
		expect(session.skillFiles).toEqual(["demo"]);

		readContextWindow.mockResolvedValue(300000);
		agent.refreshContextWindowInBackground("s", session);
		await settle();
		expect(agent.sizes(session)).toEqual([300000, 300000, 300000, 300000]);
		expect(session.contextWindowSize).toBe(1000000);
		session.contextWindowSize = 200000;
		expect(agent.sizes(session)[0]).toBe(200000);

		// A model switch drops the old answer, and an answer for a model left before it lands is ignored.
		session.contextWindowSize = 1000000;
		let answer;
		readContextWindow.mockReturnValue(new Promise(resolve => { answer = resolve; }));
		session.models = { currentModelId: "sonnet" };
		agent.refreshContextWindowInBackground("s", session);
		expect(agent.sizes(session)[0]).toBe(1000000);
		session.models = { currentModelId: "haiku" };
		answer(400000);
		await settle();
		expect(agent.sizes(session)[0]).toBe(1000000);

		readContextWindow.mockRejectedValue(new Error("closed"));
		agent.refreshContextWindowInBackground("s", session);
		await settle();
		expect(agent.sizes(session)[0]).toBe(1000000);

		const fresh = { query: {}, models: { currentModelId: "opus" }, contextWindowSize: 1000000, contextWindowAuthoritative: false };
		agent.sessions.fresh = fresh;
		readContextWindow.mockResolvedValue(200000);
		agent.refreshContextWindowInBackground("fresh", fresh);
		await settle();
		expect([fresh.contextWindowSize, fresh.contextWindowAuthoritative, agent.sizes(fresh)[0]]).toEqual([200000, true, 200000]);
	});

	it("fails packaging when the upstream code changes", () => {
		const path = join(temporaryDirectory(), "acp-agent.js");
		for (const changed of [
			source.replace("getContextUsage();", "getContextUsage({});"),
			source.replace("size: session.contextWindowSize,", "size: session.size,"),
			source.replace("        if (session.contextWindowAuthoritative)\n            return;\n", ""),
			source.replace("if (window === undefined)", "if (!window)"),
		]) {
			writeFileSync(path, changed);
			expect(() => patchClaudeContextWindow(path)).toThrow("context window patch");
			expect(readFileSync(path, "utf8")).toBe(changed);
		}
	});
});

describe("patchClaudeHistoryReplay", () => {
	const source = `import { isReplayHiddenMetaMessage, isSyntheticLoginMessage, stripLocalCommandMetadata, } from "../message-filters.js";
function isTaskNotificationRecord(message) { return message.origin?.kind === "task-notification"; }
async function replay(current, detached) {
        const messages = detached
            ? current
            : await readHistoryAcrossCompactions(sessionId, current, this.logger);
        return messages;
}`;
	const prompt = { type: "user", uuid: "prompt", message: { content: "fix the build" } };
	const toolResult = { type: "user", uuid: "tool", message: { content: [{ type: "tool_result" }] } };
	const notice = { type: "user", uuid: "notice", origin: { kind: "task-notification" }, message: { content: "task done" } };
	const summary = { type: "user", uuid: "summary", isCompactSummary: true, message: { content: "summary" } };
	const answer = { type: "assistant", uuid: "answer", message: { content: [{ type: "text", text: "done" }] } };
	const older = [{ ...prompt, uuid: "older" }, { ...answer, uuid: "older-answer" }];

	it("replays the latest turn on the shared host and every message elsewhere", async () => {
		const path = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(path, source);
		patchClaudeHistoryReplay(path);
		const readFull = vi.fn();
		const replay = new Function("readHistoryAcrossCompactions", "isReplayHiddenMetaMessage", "stripLocalCommandMetadata", "sessionId",
			`${readFileSync(path, "utf8").replace(/^import .*$/m, "")}\nreturn replay;`)(readFull, () => false, content => content, "s");
		const shared = { aoTransport: {} };

		const promptKept = [summary, prompt, toolResult, answer];
		expect(await replay.call(shared, promptKept)).toBe(promptKept);
		expect(readFull).not.toHaveBeenCalled();

		readFull.mockResolvedValue([...older, prompt, toolResult, summary, notice, answer]);
		expect(await replay.call(shared, [summary, notice, answer])).toEqual([prompt, toolResult, summary, notice, answer]);

		readFull.mockResolvedValue([summary, answer]);
		expect(await replay.call(shared, [summary, answer])).toEqual([summary, answer]);

		readFull.mockResolvedValue([...older, ...promptKept]);
		expect(await replay.call({}, promptKept)).toEqual([...older, ...promptKept]);
	});

	it("fails packaging when the upstream replay changes", () => {
		const path = join(temporaryDirectory(), "acp-agent.js");
		for (const changed of [source.replace("await readHistoryAcrossCompactions", "await readHistory"), source.replace("isTaskNotificationRecord", "isTaskNotice"), source + source]) {
			writeFileSync(path, changed);
			expect(() => patchClaudeHistoryReplay(path)).toThrow("history replay patch");
			expect(readFileSync(path, "utf8")).toBe(changed);
		}
	});
});

describe("patchClaudeSteering", () => {
	it("interrupts generation but waits for all foreground tools and open requests", () => {
		const path = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(path, `(params, session, options = {}) => {
			const turnInFlight = (session.turnQueue ?? []).find((turn) => !turn.settled);
			function blocksForeground(session, agentID) {
				return !session.liveBackgroundTasks.get(agentID).backgrounded;
			}
			function recordForegroundToolCall(turn, id) {
				if (session.emittedToolCalls.has(id)) turn.foregroundToolCallIds.add(id);
			}
			for (const id of session.emittedToolCalls) recordForegroundToolCall(turnInFlight, id);
			const steeringPriority = (open, interrupt) => open ? "later" : interrupt ? "now" : "next";
			const userMessage = {};
			userMessage.priority = steeringPriority((session.openUserInputs?.size ?? 0) > 0, options.interrupt);
			return userMessage.priority;
		}`);
		patchClaudeSteering(path);
		const steer = new Function(`return ${readFileSync(path, "utf8")}`)();
		const human = { _meta: { "orchestrator.inc/interrupt": true } };
		const session = {
			turnQueue: [{ foregroundToolCallIds: new Set() }],
			emittedToolCalls: new Set(["question"]), liveBackgroundTasks: new Map(), openUserInputs: new Set(["question"]),
		};
		expect(steer(human, session)).toBe("later");
		session.openUserInputs.clear();
		session.emittedToolCalls.delete("question");
		expect(steer(human, session)).toBe("now");
		expect(steer({}, session)).toBe("next");
		session.emittedToolCalls.add("edit");
		expect(steer(human, session)).toBe("next");
		session.liveBackgroundTasks.set("bash", { backgrounded: false });
		session.emittedToolCalls.delete("edit");
		expect(steer(human, session)).toBe("next");
		expect(steer({}, session, { interrupt: true })).toBe("now");
		session.liveBackgroundTasks.delete("bash");
		expect(steer(human, session)).toBe("now");
	});
});

describe("patchClaudePlaceholderTurn", () => {
	const source = `async function handle(message, session, asyncTasks, params) {
                this.startAutonomousCycle(params.sessionId, session, message);
                if (message.type === "result") {
                        const isAutonomousResult = true;
                        const endsOwnCycle = isAutonomousResult || noTurnOwnsCycle();
                        if (endsOwnCycle && asyncTasks.autonomousTurnOpen && (message.num_turns > 0 || message.is_error)) {
                            await asyncTasks.autonomousTurnEnded("completed");
                        }
                        session.owedTrailingIdles++;
                }
                if (message.type === "system") {
                                if (message.state === "idle") {
                                    if (session.owedTrailingIdles === 0 && asyncTasks.autonomousTurnOpen) await asyncTasks.autonomousTurnEnded("completed");
                                    session.owedTrailingIdles = Math.max(0, session.owedTrailingIdles - 1);
                                }
                }
}`;
	const placeholder = { type: "result", num_turns: 0, is_error: false };
	const reply = { type: "result", num_turns: 1, is_error: false };
	const idle = { type: "system", state: "idle" };
	const output = { type: "assistant", parent_tool_use_id: null };
	const subagentOutput = { type: "assistant", parent_tool_use_id: "agent" };

	function chat(text) {
		const handle = new Function("noTurnOwnsCycle", `${text}\nreturn handle;`)(() => false);
		const ended = [];
		const asyncTasks = {
			autonomousTurn: undefined,
			get autonomousTurnOpen() { return this.autonomousTurn !== undefined; },
			async autonomousTurnEnded(state) { ended.push([this.autonomousTurn, state]); this.autonomousTurn = undefined; },
		};
		const session = { owedTrailingIdles: 0 };
		const agent = { startAutonomousCycle() {} };
		return { asyncTasks, ended, send: async (...messages) => {
			for (const message of messages) await handle.call(agent, message, session, asyncTasks, { sessionId: "s" });
		} };
	}

	const runtime = "    autonomousTurn;\n    async autonomousTurnEnded(state) {}";

	function adapter(text, tasks = runtime) {
		const directory = temporaryDirectory();
		mkdirSync(join(directory, "v1"));
		writeFileSync(join(directory, "async-tasks.js"), tasks);
		const path = join(directory, "v1", "acp-agent.js");
		writeFileSync(path, text);
		return path;
	}

	function patched() {
		const path = adapter(source);
		patchClaudePlaceholderTurn(path);
		return readFileSync(path, "utf8");
	}

	it("ends a turn that Claude Code closes without a reply once it goes idle", async () => {
		const { asyncTasks, ended, send } = chat(patched());
		asyncTasks.autonomousTurn = "notice";
		await send(placeholder, subagentOutput, idle);
		expect(ended).toEqual([["notice", "completed"]]);
	});

	it("keeps the turn open when the placeholder's idle comes after the reply starts", async () => {
		const { asyncTasks, ended, send } = chat(patched());
		asyncTasks.autonomousTurn = "notice";
		await send(placeholder, output, idle);
		expect(ended).toEqual([]);
		await send(reply);
		expect(ended).toEqual([["notice", "completed"]]);
	});

	it("fails packaging when the upstream turn handling changes", () => {
		for (const [text, tasks] of [[source.replace("const endsOwnCycle", "const ownCycle"), runtime], [source, runtime.replace("autonomousTurn;", "currentTurn;")]]) {
			const path = adapter(text, tasks);
			expect(() => patchClaudePlaceholderTurn(path)).toThrow("placeholder turn patch");
			expect(readFileSync(path, "utf8")).toBe(text);
		}
	});
});

describe("patchClaudePermissionFallback", () => {
	const source = `export const AUTO_MODE_FALLBACK = "acceptEdits";
const AUTO_MODE_FALLBACK_REASON = "the selected model does not support Auto mode; using Accept edits instead.";
export function resolveInitialPermissionMode(sources, logger, availability) {
    const { allowBypass } = availability;
    const available = (mode) => buildAvailableModes(availability).some((entry) => entry.id === mode);
    if (sources.explicit !== undefined) {
        return {
            mode: resolvePermissionMode(sources.explicit, logger, allowBypass),
            builtInDefault: false,
        };
    }
    if (sources.resumed !== undefined) {
        let rejected = false;
        const mode = resolvePermissionMode(sources.resumed, { error: () => (rejected = true) }, allowBypass);
        if (!rejected && available(mode)) {
            return { mode, builtInDefault: false };
        }
        logger.error(\`Ignoring permission mode "\${sources.resumed}" of the resumed transcript: \` +
            \`not available in this session.\`);
    }
    if (sources.defaultMode === undefined) {
        return { mode: available("auto") ? "auto" : "default", builtInDefault: true };
    }
    const configuredMode = resolvePermissionMode(sources.defaultMode, logger, allowBypass);
    if (sources.resumed !== undefined && !available(configuredMode)) {
        return { mode: "default", builtInDefault: false };
    }
    return { mode: configuredMode, builtInDefault: false };
}`;

	it("uses configured permission modes without the new Auto fallback", () => {
		const path = join(temporaryDirectory(), "session-mode.js");
		writeFileSync(path, source);
		const adapter = join(dirname(path), "acp-agent.js");
		writeFileSync(adapter, "permissionMode: sourcePermissionMode,");
		patchClaudePermissionFallback(path, adapter);
		expect(readFileSync(adapter, "utf8")).toBe("permissionMode: undefined,");
		const { resolve, fallback, reason } = new Function("resolvePermissionMode", "buildAvailableModes", readFileSync(path, "utf8").replaceAll("export ", "") + "\nreturn { resolve: resolveInitialPermissionMode, fallback: AUTO_MODE_FALLBACK, reason: AUTO_MODE_FALLBACK_REASON };")(
			value => value,
			() => ["default", "auto", "acceptEdits", "plan", "bypassPermissions"].map(id => ({ id })),
		);
		expect(fallback).toBe("default");
		expect(reason).toBe("the selected model does not support Auto mode; using Manual instead.");
		const mode = sources => resolve(sources, console, { allowBypass: true, allowAuto: true }).mode;
		expect(mode({})).toBe("default");
		for (const configured of ["default", "auto", "acceptEdits", "plan", "bypassPermissions"]) {
			expect(mode({ defaultMode: configured })).toBe(configured);
			expect(mode({ resumed: configured })).toBe("default");
			expect(mode({ resumed: "auto", defaultMode: configured })).toBe(configured);
			expect(mode({ explicit: configured, defaultMode: "auto" })).toBe(configured);
		}
		expect(mode({ resumed: "auto", defaultMode: "default" })).toBe("default");
		expect(mode({ explicit: "default", resumed: "auto", defaultMode: "auto" })).toBe("default");
	});

	it("fails packaging when the built-in fallback changes", () => {
		const path = join(temporaryDirectory(), "session-mode.js");
		const adapter = join(dirname(path), "acp-agent.js");
		writeFileSync(adapter, "permissionMode: sourcePermissionMode,");
		for (const changed of ["", source + source, source.replace('available("auto")', 'available("default")'), source.replace('AUTO_MODE_FALLBACK = "acceptEdits"', 'AUTO_MODE_FALLBACK = "default"'), source.replace("using Accept edits instead.", "using Manual instead.")]) {
			writeFileSync(path, changed);
			expect(() => patchClaudePermissionFallback(path, adapter)).toThrow("permission fallback patch");
			expect(readFileSync(path, "utf8")).toBe(changed);
		}
	});
});

describe("patchClaudeDenyReason", () => {
	const source = `async (toolInput, answer) => {
            const request = async () => answer;
            const [toolName, signal, parentToolUseId, sessionId, agentID, previewContent, toolUseID] = ["Bash", { aborted: false }, , , , , "tool-1"];
            const response = await request({
            }, toolName, signal, parentToolUseId, sessionId, agentID, toolInput, previewContent);
            if (signal.aborted)
                throw new Error("Tool use aborted");
            return { behavior: "deny", message: "User refused permission to run tool" };
        }`;

	it("tells the agent why Orchestrator blocked a call, and leaves the user's refusal alone", async () => {
		const path = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(path, source);
		patchClaudeDenyReason(path);
		const ask = new Function(`return ${readFileSync(path, "utf8")}`)();
		expect(await ask({}, { _meta: { "orchestrator.inc/denyReason": "Blocked by Orchestrator" } }))
			.toEqual({ behavior: "deny", message: "Blocked by Orchestrator", toolUseID: "tool-1" });
		expect((await ask({}, {})).message).toBe("User refused permission to run tool");
	});

	it("fails packaging when the adapter changes", () => {
		const path = join(temporaryDirectory(), "acp-agent.js");
		writeFileSync(path, source.replace("Tool use aborted", "Aborted"));
		expect(() => patchClaudeDenyReason(path)).toThrow("deny reason patch");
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

describe("bundled Node runtime pin", () => {
	it("stays aligned across build-acp-runtime.mjs, bootstrap-self-hosted.sh, and frontend.yml", () => {
		const repoRoot = join(import.meta.dirname, "..", "..");
		const runtimeScript = readFileSync(join(import.meta.dirname, "build-acp-runtime.mjs"), "utf8");
		const bootstrapScript = readFileSync(join(repoRoot, "scripts", "bootstrap-self-hosted.sh"), "utf8");
		const frontendWorkflow = readFileSync(join(repoRoot, ".github", "workflows", "frontend.yml"), "utf8");

		const runtimePin = runtimeScript.match(/const NODE_VERSION = "(\d+\.\d+\.\d+)";/)?.[1];
		const bootstrapPin = bootstrapScript.match(/^\s*node_version=(\d+\.\d+\.\d+)$/m)?.[1];
		const workflowPin = frontendWorkflow.match(/bootstrap-self-hosted\.sh\.\r?\n\s*node-version:\s*(\S+)/)?.[1];

		expect(runtimePin).toMatch(/^22\.\d+\.\d+$/);
		expect(bootstrapPin).toBe(runtimePin);
		expect(workflowPin).toBe(runtimePin);
	});
});
