import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";

const ROOT_BUILD_TOOLS = ["corepack", "corepack.cmd", "npm", "npm.cmd", "npx", "npx.cmd"];
const BIN_BUILD_TOOLS = ["corepack", "npm", "npx"];
const BUILD_ONLY_CONTENT = ["include", "lib", "node_modules", "share", "CHANGELOG.md", "README.md"];

export function runtimeSourceFiles() {
	return ["package.json", "package-lock.json", "claude-host.mjs", "sandbox-launcher.mjs", "sandbox-policy.mjs"];
}

export function patchClaudeSteering(adapterPath) {
	const source = readFileSync(adapterPath, "utf8");
	const priority = "userMessage.priority = steeringPriority((session.openUserInputs?.size ?? 0) > 0, options.interrupt);";
	const turn = "const turnInFlight = (session.turnQueue ?? []).find((turn) => !turn.settled);";
	if (source.split(priority).length !== 2 || !source.includes(turn) || !source.includes("function blocksForeground(session, agentID)") ||
		!source.includes("turn.foregroundToolCallIds") || !source.includes("session.emittedToolCalls.has(")) {
		throw new Error("claude-agent-acp no longer matches Orchestrator's steering patch");
	}
	writeFileSync(adapterPath, source.replace(priority, `const aoInterruptGeneration = params._meta?.["orchestrator.inc/interrupt"] === true &&
            !Array.from(turnInFlight.foregroundToolCallIds ?? []).some(id => session.emittedToolCalls.has(id)) &&
            !Array.from(session.liveBackgroundTasks).some(([id, task]) => !task.endedPerLevel && blocksForeground(session, id));
        userMessage.priority = steeringPriority((session.openUserInputs?.size ?? 0) > 0, options.interrupt || aoInterruptGeneration);`));
}

export function patchClaudeSharedHost(adapterPath) {
	const source = readFileSync(adapterPath, "utf8");
	const env = "...userProvidedOptions?.env,";
	const abort = "const abortController = userProvidedOptions?.abortController || new AbortController();";
	if (![env, abort, "export function v1AgentApp(logger, onAgent) {"].every(marker => source.split(marker).length === 2)) {
		throw new Error("The Claude ACP adapter changed. Check the shared host integration.");
	}
	writeFileSync(adapterPath, source
		.replace(env, env + "\n            ...this.aoTransport?.env,")
		.replace(abort, abort + `
        if (this.aoTransport) {
            const { signal } = this.aoTransport;
            signal.throwIfAborted();
            signal.addEventListener("abort", () => abortController.abort(), { once: true, signal: abortController.signal });
        }`));
}

function aoStartsTurn(message) {
	if (message.type !== "user" || message.parent_tool_use_id || message.isCompactSummary || isReplayHiddenMetaMessage(message) || isTaskNotificationRecord(message)) return false;
	const content = stripLocalCommandMetadata(message.message.content);
	return typeof content === "string" || (Array.isArray(content) && !content.some(block => block.type === "tool_result"));
}

function aoFromLatestPrompt(history) {
	return history.slice(Math.max(history.findLastIndex(aoStartsTurn), 0));
}

async function aoRecentTurn(sessionId, current) {
	const path = await findTranscript(sessionId);
	if (!path) return;
	const { open } = process.getBuiltinModule("node:fs/promises");
	const file = await open(path, "r");
	try {
		const { size } = await file.stat();
		for (const mib of [1, 4, 16, 64]) {
			const limit = mib * 1024 * 1024;
			if (limit >= size) break;
			// Include the preceding byte so a prompt starting exactly at the limit survives the first-line skip.
			const tail = Buffer.alloc(limit + 1);
			const { bytesRead } = await file.read(tail, 0, tail.length, size - tail.length);
			if (bytesRead !== tail.length) break;
			const records = [];
			for (const line of tail.toString("utf8").split("\n").slice(1)) {
				if (!line) continue;
				try {
					const record = JSON.parse(line);
					if (typeof record?.type === "string") records.push(record);
				} catch {
					continue;
				}
			}
			const history = await readHistoryAcrossCompactions(sessionId, current, undefined, undefined, { records });
			if (history.some(aoStartsTurn)) return aoFromLatestPrompt(history);
		}
	} finally {
		await file.close();
	}
}

async function aoSharedReplay(sessionId, current, logger) {
	if (current.some(aoStartsTurn) || !current[0]?.isCompactSummary) return current;
	const turn = await aoRecentTurn(sessionId, current).catch(error => logger?.error("Could not read the latest Claude turn", error));
	return turn ?? aoFromLatestPrompt(await readHistoryAcrossCompactions(sessionId, current, logger));
}

export function patchClaudeHistoryReplay(adapterPath) {
	const source = readFileSync(adapterPath, "utf8");
	const read = "await readHistoryAcrossCompactions(sessionId, current, this.logger)";
	const replay = `: ${read};`;
	const filters = ["isReplayHiddenMetaMessage, ", "stripLocalCommandMetadata, }", "function isTaskNotificationRecord(message) {"];
	if ([replay, ...filters].some(marker => source.split(marker).length !== 2)) {
		throw new Error("claude-agent-acp no longer matches Orchestrator's history replay patch");
	}
	const limited = source.replace(replay, `: !this.aoTransport ? ${read} : await aoSharedReplay(sessionId, current, this.logger);`);
	const helpers = [aoStartsTurn, aoFromLatestPrompt, aoRecentTurn, aoSharedReplay].map(String).join("\n");
	writeFileSync(adapterPath, `import { findTranscript } from "../resumed-session.js";\n${helpers}\n${limited}`);
}

export function patchClaudePlaceholderTurn(adapterPath) {
	const source = readFileSync(adapterPath, "utf8");
	const tasks = readFileSync(join(dirname(adapterPath), "..", "async-tasks.js"), "utf8");
	const result = "const endsOwnCycle = isAutonomousResult || noTurnOwnsCycle();";
	const idle = 'if (message.state === "idle") {';
	const output = "this.startAutonomousCycle(params.sessionId, session, message);";
	if ([result, idle, output].some(marker => source.split(marker).length !== 2) ||
		["    autonomousTurn;", "async autonomousTurnEnded(state) {"].some(marker => tasks.split(marker).length !== 2)) {
		throw new Error("claude-agent-acp no longer matches Orchestrator's placeholder turn patch");
	}
	writeFileSync(adapterPath, source
		.replace(result, `${result}
                        session.aoPlaceholderTurn = endsOwnCycle && !(message.num_turns > 0 || message.is_error) ? asyncTasks.autonomousTurn : undefined;`)
		.replace(idle, `${idle}
                                    if (session.aoPlaceholderTurn && session.aoPlaceholderTurn === asyncTasks.autonomousTurn) await asyncTasks.autonomousTurnEnded("completed");
                                    session.aoPlaceholderTurn = undefined;`)
		.replace(output, `if ((message.type === "assistant" || message.type === "stream_event") && message.parent_tool_use_id === null) session.aoPlaceholderTurn = undefined;
                ${output}`));
}

export function createWorkDirectory(outputRoot) {
	// Windows runners commonly keep the checkout on D: and the OS temp directory
	// on C:. Keep extraction beside its destination so the final rename remains
	// an atomic, same-filesystem operation on every platform.
	return mkdtempSync(join(outputRoot, ".node-download-"));
}

export function npmInvocation(
	args,
	{
		platform = process.platform,
		execPath = process.execPath,
		npmExecPath = process.env.npm_execpath,
		commandInterpreter = process.env.ComSpec,
	} = {},
) {
	// npm exposes the JavaScript entry point of the npm instance running this
	// package script. Invoking it with Node avoids the npm.cmd shell boundary on
	// Windows and keeps the nested install on the same npm version as the build.
	if (npmExecPath) {
		return { command: execPath, args: [npmExecPath, ...args] };
	}
	if (platform === "win32") {
		return {
			command: commandInterpreter || "cmd.exe",
			args: ["/d", "/s", "/c", "npm.cmd", ...args],
		};
	}
	return { command: "npm", args };
}

// A UI projection of Claude's complete background set. The bridge's own
// liveBackgroundTasks also contains foreground calls for permission attribution;
// it must not be used as a background-work counter or changed by this reader.
function aoObserveBackgroundTasks(session, message) {
	const now = Date.now();
	const live = session.aoBackgroundLive ??= new Map();
	const known = session.aoBackgroundKnown ??= new Map();
	const native = session.aoBackgroundNative ??= new Set();
	const recent = session.aoBackgroundRecent ??= new Map();
	for (const [id, task] of known) {
		if (!native.has(id) && now - task.observedAt > 30000) known.delete(id);
	}
	for (const [id, task] of recent) {
		if (now - Date.parse(task.endedAt) >= 30000) recent.delete(id);
	}
	if (message.subtype === "background_tasks_changed") {
		// A removal level can precede its completion event even after a task
		// has run for hours. Retain its label for the following bookend.
		for (const id of native) {
			const record = known.get(id);
			if (record) record.observedAt = now;
		}
		native.clear();
		live.clear();
		for (const task of message.tasks) {
			const previous = known.get(task.task_id);
			const sameRun = !task.run_id || !previous?.runId || task.run_id === previous.runId;
			const record = {
				id: task.task_id, runId: task.run_id ?? (sameRun ? previous?.runId : undefined),
				kind: task.task_type === "local_bash" ? "shell" : task.task_type === "local_agent" ? "agent" : "other",
				description: task.description ?? "", state: "running", observedAt: now, wasBackground: true,
				ambient: task.ambient === true || (sameRun && previous?.ambient === true),
				// The run's own start when its task_started was seen, else the first snapshot.
				startedAt: (sameRun && previous?.startedAt) || new Date(now).toISOString(),
			};
			native.add(record.id);
			known.set(record.id, record);
			if (!record.ambient) live.set(record.id, record);
			recent.delete(record.id);
		}
		session.aoBackgroundReady = true;
		session.aoBackgroundChanged?.();
	} else if (message.subtype === "task_started") {
		// A start may describe foreground work. Only a full background snapshot
		// grants membership; starts can enrich or hide an already known task.
		let record = known.get(message.task_id);
		if (!record || (message.run_id && record.runId && message.run_id !== record.runId)) {
			record = { id: message.task_id, runId: message.run_id, observedAt: now, startedAt: new Date(now).toISOString() };
			known.set(message.task_id, record);
		}
		if (record && (!message.run_id || !record.runId || record.runId === message.run_id)) {
			record.ambient ||= message.ambient === true || message.skip_transcript === true;
			if (record.ambient && live.delete(record.id)) session.aoBackgroundChanged?.();
		}
	} else {
		const record = known.get(message.task_id);
		if (!record?.wasBackground || (message.run_id && record.runId && message.run_id !== record.runId)) return;
		if (message.subtype === "task_notification" && record.kind === "shell") aoNoteBackgroundOutputFile(session, record.id, message.output_file);
		const status = message.subtype === "task_notification" ? message.status : message.patch?.status;
		if (["completed", "failed", "killed", "stopped"].includes(status)) {
			session.aoTaskEndedAt = now;
			live.delete(record.id);
			if (!record.ambient && !recent.has(record.id)) {
				recent.set(record.id, { ...record, state: status === "killed" ? "stopped" : status, endedAt: new Date(now).toISOString() });
				session.aoBackgroundChanged?.();
			}
		}
	}
	// Bound transient history even if a provider emits an unusually large burst.
	for (const id of known.keys()) {
		if (known.size <= 512) break;
		if (!native.has(id)) known.delete(id);
	}
	while (recent.size > 128) recent.delete(recent.keys().next().value);
}

// Claude Code names a background shell's live output file only in the text of
// the result that launched it ("Output is being written to: <path>."), and its
// command only in that call's input. A Monitor's result names no file: it
// writes to its task id's file in the same tasks folder, which is named only
// for the session's other tasks or in the Monitor's own end notice. Record each
// launch by task id before the adapter drops the call from its tool-use cache.
function aoObserveBackgroundLaunch(session, message) {
	if (message.type !== "user" || !Array.isArray(message.message?.content)) return;
	const results = message.message.content.filter(block => block?.type === "tool_result");
	const shellId = message.tool_use_result?.backgroundTaskId;
	const monitorId = message.tool_use_result?.taskId;
	let taskId;
	let launch;
	if (typeof shellId === "string" && shellId) {
		taskId = shellId;
		const fileName = `${taskId}.output`;
		for (const block of results) {
			const text = typeof block.content === "string" ? block.content
				: Array.isArray(block.content) ? block.content.map(part => typeof part?.text === "string" ? part.text : "").join("\n") : "";
			const outputPath = aoBackgroundOutputPath(text, fileName);
			if (!outputPath && results.length > 1) continue;
			if (outputPath) aoNoteBackgroundTaskDir(session, outputPath, fileName);
			const command = session.toolUseCache?.[block.tool_use_id]?.input?.command;
			launch = { command: typeof command === "string" ? command : undefined, outputPath };
			break;
		}
	} else if (typeof monitorId === "string" && monitorId) {
		// Other tools report a taskId too; only a Monitor call starts a watched command.
		const calls = results.map(block => session.toolUseCache?.[block.tool_use_id]).filter(call => call?.name === "Monitor");
		if (calls.length !== 1) return;
		const command = calls[0].input?.command;
		taskId = monitorId;
		launch = { command: typeof command === "string" ? command : undefined, monitor: true };
	}
	if (!launch) return;
	const launches = session.aoBackgroundLaunches ??= new Map();
	// A Monitor that ends at once can send its end notice, with its file, first.
	const outputPath = launch.outputPath ?? launches.get(taskId)?.outputPath;
	launches.delete(taskId);
	launches.set(taskId, { ...launch, outputPath });
	while (launches.size > 128) launches.delete(launches.keys().next().value);
	if (session.aoBackgroundLive?.has(taskId) || session.aoBackgroundRecent?.has(taskId)) session.aoBackgroundChanged?.();
}

// Keeps the folder of a file Claude Code named for one of the session's tasks,
// when the path ends with that task's own file name. True when it does.
function aoNoteBackgroundTaskDir(session, path, fileName) {
	if (typeof path !== "string" || !path.endsWith(fileName)) return false;
	const dir = path.slice(0, -fileName.length);
	if (!/[\\/]$/.test(dir)) return false;
	session.aoBackgroundTaskDir = dir;
	return true;
}

// A shell task's end notice names its output file. Keep it for the task (a
// Monitor's launch named none) and its folder for the session's other monitors.
function aoNoteBackgroundOutputFile(session, taskId, path) {
	if (!aoNoteBackgroundTaskDir(session, path, `${taskId}.output`)) return;
	const launches = session.aoBackgroundLaunches ??= new Map();
	const launch = launches.get(taskId);
	if (launch) {
		launch.outputPath ??= path;
		return;
	}
	launches.set(taskId, { outputPath: path });
	while (launches.size > 128) launches.delete(launches.keys().next().value);
}

// The file to read for a task: the one Claude Code named for it, or, for a
// running Monitor, its task id's file in the folder Claude Code named for this
// session's tasks. Never a path from the request.
function aoBackgroundOutputFor(session, taskId) {
	const launch = typeof taskId === "string" ? session.aoBackgroundLaunches?.get(taskId) : undefined;
	if (!launch) return undefined;
	if (launch.outputPath) return launch.outputPath;
	if (launch.monitor && session.aoBackgroundTaskDir && /^[A-Za-z0-9_-]+$/.test(taskId)) return `${session.aoBackgroundTaskDir}${taskId}.output`;
	return undefined;
}

// The output file a launch result names, which ends with the task's file name.
// The path may contain spaces (a Windows profile such as "C:\Users\Jane Doe"),
// so it runs from "written to:" to the first file name after it when the
// sentence has that phrase, else from the path root nearest the file name.
function aoBackgroundOutputPath(text, fileName) {
	const root = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;
	const endsAt = (line, from) => {
		for (let end = line.indexOf(fileName, from); end >= 0; end = line.indexOf(fileName, end + 1)) {
			if (end > 0 && (line[end - 1] === "/" || line[end - 1] === "\\")) return end + fileName.length;
		}
		return -1;
	};
	for (const line of text.split(/\r?\n/)) {
		const anchor = /written to:\s*/i.exec(line);
		if (anchor) {
			const start = anchor.index + anchor[0].length;
			const end = endsAt(line, start);
			const path = end < 0 ? "" : line.slice(start, end).replace(/^['"(]/, "");
			if (root.test(path)) return path;
			continue;
		}
		const end = endsAt(line, 0);
		if (end < 0) continue;
		const head = line.slice(0, end);
		const starts = [...head.matchAll(/(?:^|[\s'"(])(?=\/|[A-Za-z]:[\\/]|\\\\)/g)].map(m => m.index + m[0].length);
		for (const start of starts.reverse()) {
			const path = head.slice(start);
			if (root.test(path)) return path;
		}
	}
	return undefined;
}

// The tail of a task's output file, at most maxBytes, starting on a whole line.
// Null when the file is gone or not a regular file. The agent can write that
// directory, so a symlink is not followed and a FIFO never blocks the read.
async function aoReadBackgroundOutput(path, maxBytes) {
	const { lstat, open, realpath } = process.getBuiltinModule("node:fs/promises");
	const { constants } = process.getBuiltinModule("node:fs");
	const { basename, dirname, join } = process.getBuiltinModule("node:path");
	// Never a network share: a forged result line could point the read at one.
	if (/^(?:\\\\|\/\/)/.test(path)) return null;
	let file;
	try {
		if (!(await lstat(path)).isFile()) return null;
		file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	} catch {
		return null;
	}
	try {
		const stats = await file.stat();
		if (!stats.isFile()) return null;
		// Windows has no O_NOFOLLOW, so a link swapped in after the lstat is
		// caught here: the opened name must still be the file itself.
		if (await realpath(path) !== join(await realpath(dirname(path)), basename(path))) return null;
		const start = Math.max(0, stats.size - maxBytes);
		const buffer = Buffer.alloc(stats.size - start);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
		let output = buffer.subarray(0, bytesRead).toString("utf8");
		if (start > 0) {
			// Drop the partial first line only when a complete line follows it.
			const at = output.replace(/[\r\n]+$/, "").indexOf("\n");
			if (at >= 0) output = output.slice(at + 1);
		}
		return { output, truncated: start > 0 };
	} finally {
		await file.close();
	}
}

export function patchClaudeBackgroundTasks(adapterPath) {
	let source = readFileSync(adapterPath, "utf8");
	const method = '"_ao/session/background_tasks"';
	if (source.includes(method)) return false;
	const marker = ".onRequest(GOAL_CONTROL_METHOD, { parse: parseGoalRequest }, (ctx) => agent.goal(ctx.params))";
	const cases = ["task_started", "task_updated", "task_notification", "background_tasks_changed"];
	const messages = /case "user":\s*case "assistant": \{/g;
	const closed = "session.queryClosed = true;";
	if (!source.includes(marker) || source.split(closed).length !== 2 || cases.some(name => source.split(`case "${name}":`).length !== 2) || source.match(messages)?.length !== 1) {
		throw new Error("claude-agent-acp no longer matches AO's background-task projection");
	}
	source = source.replace(messages, match => `${match}\n                        aoObserveBackgroundLaunch(session, message);`);
	// A dead Claude process reports no task event, though its tasks can no longer be read.
	source = source.replace(closed, `${closed}\n        session.aoBackgroundChanged?.();`);
	for (const name of cases) {
		source = source.replace(`case "${name}":`, `case "${name}":\n                                aoObserveBackgroundTasks(session, message);`);
	}
	const registration = `.onRequest(${method}, { parse: params => params }, (ctx) => {
            const id = ctx.params?.sessionId;
            const session = typeof id === "string" && Object.hasOwn(agent.sessions, id) ? agent.sessions[id] : undefined;
            if (!session || session.queryClosed) throw RequestError.invalidParams(undefined, "Live Claude session unavailable.");
            const watching = ctx.params.watch === true;
            if (watching) {
                session.aoBackgroundChanged = () => agent.client.extNotification("_ao/session/background_tasks_changed", { sessionId: id }).catch(() => {});
            }
            // Until a native level arrives, absence of events does not prove empty.
            if (!session.aoBackgroundReady) return { watching, ready: false };
            aoObserveBackgroundTasks(session, { subtype: "prune" });
            const tasks = [...session.aoBackgroundLive.values(), ...session.aoBackgroundRecent.values()];
            return { watching, tasks: tasks.map(({ id, runId, kind, description, state, startedAt, endedAt }) => ({
                id, runId, kind, description, command: session.aoBackgroundLaunches?.get(id)?.command, state, startedAt, endedAt, stoppable: state === "running",
            })) };
        })
        .onRequest("_ao/session/background_task_output", { parse: params => params }, async (ctx) => {
            const id = ctx.params?.sessionId;
            const taskId = ctx.params?.taskId;
            const session = typeof id === "string" && Object.hasOwn(agent.sessions, id) ? agent.sessions[id] : undefined;
            if (!session || session.queryClosed) throw RequestError.invalidParams(undefined, "Live Claude session unavailable.");
            // Only a file Claude Code named for this session's tasks, never a path from the request.
            const path = aoBackgroundOutputFor(session, taskId);
            if (!path) throw RequestError.invalidParams(undefined, "This background task has no output file.");
            const maxBytes = Math.min(Math.max(Number(ctx.params?.maxBytes) || 65536, 1024), 1048576);
            const tail = await aoReadBackgroundOutput(path, maxBytes);
            if (!tail) throw RequestError.invalidParams(undefined, "This background task's output file is gone.");
            return tail;
        })
        .onRequest("_ao/session/stop_background_task", { parse: params => params }, async (ctx) => {
            const id = ctx.params?.sessionId;
            const taskId = ctx.params?.taskId;
            const session = typeof id === "string" && Object.hasOwn(agent.sessions, id) ? agent.sessions[id] : undefined;
            if (!session || session.queryClosed) throw RequestError.invalidParams(undefined, "Live Claude session unavailable.");
            // Only work in the background projection above: never a foreground call.
            if (typeof taskId !== "string" || !session.aoBackgroundLive?.has(taskId)) throw RequestError.invalidParams(undefined, "Background task is not running.");
            // The SDK settles it with a task_notification "stopped", which the projection records.
            try {
                await session.query.stopTask(taskId);
            } catch (error) {
                // A rejection may precede native completion. Reconcile briefly,
                // but never acknowledge a failed stop while the task remains live.
                const settleUntil = Date.now() + 1000;
                while (session.aoBackgroundLive?.has(taskId) && !session.queryClosed && Date.now() < settleUntil) {
                    await new Promise(resolve => setTimeout(resolve, Math.min(25, settleUntil - Date.now())));
                }
                if (!session.aoBackgroundLive?.has(taskId)) throw RequestError.invalidParams(undefined, "Background task is not running.");
                if (session.queryClosed) throw error;
                throw RequestError.internalError({ retryable: true }, "Stop not acknowledged; try again.");
            }
            return {};
        })
        `;
	const helpers = [
		aoObserveBackgroundTasks, aoObserveBackgroundLaunch, aoNoteBackgroundTaskDir, aoNoteBackgroundOutputFile,
		aoBackgroundOutputFor, aoBackgroundOutputPath, aoReadBackgroundOutput,
	].map(String).join("\n");
	writeFileSync(adapterPath, `${helpers}\n${source.replace(marker, registration + marker)}`);
	return true;
}

function aoReportMcpServers(client, sessionId, servers) {
	return client.extNotification("_ao/session/mcp_servers", {
		sessionId,
		mcp_servers: servers.map(({ name, status, error, failureReason, config }) => ({ name, status, error, failureReason, url: config?.url })),
	}).catch(() => {});
}

async function aoWatchMcpSignIn(client, sessionId, session, query, server) {
	const deadline = Date.now() + 600000;
	const report = servers => aoReportMcpServers(client, sessionId, servers);
	const others = statuses => statuses.filter(item => item.name !== server);
	const waiting = statuses => ["needs-auth", "pending"].includes(statuses.find(item => item.name === server)?.status);
	const live = () => !session.queryClosed && session.query === query;
	let statuses;
	try {
		statuses = await query.mcpServerStatus();
	} catch {
		return;
	}
	if (!waiting(statuses)) {
		await report(statuses);
		return;
	}
	await report([...others(statuses), { name: server, status: "pending" }]);
	let error = "The sign-in timed out. Start again.";
	while (Date.now() < deadline && live()) {
		await new Promise(resolve => setTimeout(resolve, 1000));
		try {
			statuses = await query.mcpServerStatus();
		} catch {
			error = "Could not check the sign-in. Start again.";
			break;
		}
		if (waiting(statuses)) continue;
		await report(statuses);
		return;
	}
	if (!live()) return;
	await report([...others(statuses), { name: server, status: "needs-auth", error, failureReason: "signInFailed" }]);
}

export function patchClaudeMcpServers(adapterPath) {
	const source = readFileSync(adapterPath, "utf8");
	const method = '"_ao/session/mcp_sign_in"';
	if (source.includes(method)) return false;
	const marker = ".onRequest(GOAL_CONTROL_METHOD, { parse: parseGoalRequest }, (ctx) => agent.goal(ctx.params))";
	if (!source.includes(marker)) {
		throw new Error("claude-agent-acp no longer matches AO's MCP server patch");
	}
	const registration = `.onRequest(${method}, { parse: params => params }, async (ctx) => {
            const id = ctx.params?.sessionId;
            const server = ctx.params?.server;
            const session = typeof id === "string" && Object.hasOwn(agent.sessions, id) ? agent.sessions[id] : undefined;
            if (!session || session.queryClosed) throw RequestError.invalidParams(undefined, "Live Claude session unavailable.");
            if (typeof server !== "string" || !server) throw RequestError.invalidParams(undefined, "Name the server to sign in to.");
            const query = session.query;
            const login = await query.mcpAuthenticate(server);
            void aoWatchMcpSignIn(agent.client, id, session, query, server);
            if (!login.requiresUserAction || !login.authUrl) return { authorizationUrl: "" };
            return { authorizationUrl: login.authUrl };
        })
        .onRequest("_ao/session/mcp_toggle", { parse: params => params }, async (ctx) => {
            const id = ctx.params?.sessionId;
            const server = ctx.params?.server;
            const enabled = ctx.params?.enabled;
            const session = typeof id === "string" && Object.hasOwn(agent.sessions, id) ? agent.sessions[id] : undefined;
            if (!session || session.queryClosed) throw RequestError.invalidParams(undefined, "Live Claude session unavailable.");
            if (typeof server !== "string" || !server || typeof enabled !== "boolean") throw RequestError.invalidParams(undefined, "Name the server and whether to turn it on.");
            await session.query.toggleMcpServer(server, enabled);
            let statuses;
            try { statuses = await session.query.mcpServerStatus(); } catch { return {}; }
            await aoReportMcpServers(agent.client, id, statuses);
            return {};
        })
        .onRequest("_ao/session/mcp_status", { parse: params => params }, async (ctx) => {
            const id = ctx.params?.sessionId;
            const session = typeof id === "string" && Object.hasOwn(agent.sessions, id) ? agent.sessions[id] : undefined;
            if (!session || session.queryClosed) throw RequestError.invalidParams(undefined, "Live Claude session unavailable.");
            await aoReportMcpServers(agent.client, id, await session.query.mcpServerStatus());
            return {};
        })
        `;
	writeFileSync(adapterPath, `${aoReportMcpServers}\n${aoWatchMcpSignIn}\n${source.replace(marker, registration + marker)}`);
	return true;
}

export function patchClaudeHibernationCheck(adapterPath) {
	const source = readFileSync(adapterPath, "utf8");
	const method = '"_ao/session/can_hibernate"';
	if (source.includes(method)) return false;
	const marker = ".onRequest(GOAL_CONTROL_METHOD, { parse: parseGoalRequest }, (ctx) => agent.goal(ctx.params))";
	const anchors = [marker, "claudeIsWorking(sessionId, session) {", "liveBackgroundTasks: new Map(),", "registered.idleCompaction = new IdleCompaction({"];
	if (anchors.some(anchor => source.split(anchor).length !== 2)) {
		throw new Error("claude-agent-acp no longer matches AO's native-task hibernation check");
	}
	const registration = `.onRequest(${method}, { parse: params => params }, (ctx) => {
            const id = ctx.params?.sessionId;
            const session = typeof id === "string" && Object.hasOwn(agent.sessions, id) ? agent.sessions[id] : undefined;
            if (!session || session.queryClosed || !(session.liveBackgroundTasks instanceof Map)) {
                throw RequestError.invalidParams(undefined, "Live Claude session unavailable.");
            }
            const busy = agent.claudeIsWorking(id, session) || session.idleCompaction?.isCompacting ||
                session.adapterCommands?.busy || (session.openUserInputs?.size ?? 0) > 0;
            const sdkIdle = session.lastSessionState === undefined || session.lastSessionState === "idle";
            const cyclePending = Date.now() - (session.aoTaskEndedAt ?? 0) < 10000;
            return { canHibernate: !busy && sdkIdle && !cyclePending && !Array.from(session.liveBackgroundTasks.values()).some(task => !task.endedPerLevel) };
        })
        `;
	writeFileSync(adapterPath, source.replace(marker, registration + marker));
	return true;
}

export function patchClaudePermissionFallback(modePath, adapterPath) {
	const source = readFileSync(modePath, "utf8");
	const adapter = readFileSync(adapterPath, "utf8");
	const original = 'return { mode: available("auto") ? "auto" : "default", builtInDefault: true };';
	const resolve = "export function resolveInitialPermissionMode(sources, logger, availability) {";
	const fork = "permissionMode: sourcePermissionMode,";
	const fallback = 'export const AUTO_MODE_FALLBACK = "acceptEdits";';
	const reason = "the selected model does not support Auto mode; using Accept edits instead.";
	if ([original, resolve, fallback, reason].some(marker => source.split(marker).length !== 2) || adapter.split(fork).length !== 2) {
		throw new Error("claude-agent-acp no longer matches AO's permission fallback patch");
	}
	writeFileSync(modePath, source
		.replace(resolve, resolve + "\n    sources = { ...sources, resumed: undefined };")
		.replace(original, 'return { mode: "default", builtInDefault: true };')
		.replace(fallback, 'export const AUTO_MODE_FALLBACK = "default";')
		.replace(reason, "the selected model does not support Auto mode; using Manual instead."));
	writeFileSync(adapterPath, adapter.replace(fork, "permissionMode: undefined,"));
}

// AO answers some permission requests itself and says why in the answer's _meta.
// Without this the agent is told that the user refused.
export function patchClaudeDenyReason(adapterPath) {
	const source = readFileSync(adapterPath, "utf8");
	const marker = "}, toolName, signal, parentToolUseId, sessionId, agentID, toolInput, previewContent);";
	const aborted = `${marker}
            if (signal.aborted)
                throw new Error("Tool use aborted");`;
	if (source.split(aborted).length !== 2) {
		throw new Error("claude-agent-acp no longer matches AO's deny reason patch");
	}
	writeFileSync(adapterPath, source.replace(aborted, `${aborted}
            const aoDenyReason = response._meta?.["orchestrator.inc/denyReason"];
            if (typeof aoDenyReason === "string" && aoDenyReason)
                return { behavior: "deny", message: aoDenyReason, toolUseID };`));
}

export function pruneNodeDistribution(nodeRoot) {
	// The Unix archives expose npm/corepack as bin/ symlinks into lib/. Remove
	// the entry points before their targets so packagers never see dangling
	// links. Windows keeps the launchers at the archive root instead.
	for (const name of BIN_BUILD_TOOLS) {
		removeFile(join(nodeRoot, "bin", name));
	}
	for (const name of ROOT_BUILD_TOOLS) {
		removeFile(join(nodeRoot, name));
	}
	for (const name of BUILD_ONLY_CONTENT) {
		rmSync(join(nodeRoot, name), { recursive: true, force: true });
	}
}

function removeFile(path) {
	try {
		// unlink removes a symlink itself even when its target is already absent.
		unlinkSync(path);
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
	}
}

export function archiveExtraction(
	archivePath,
	workDir,
	{ platform = process.platform, systemRoot = process.env.SystemRoot } = {},
) {
	// Windows ships bsdtar as System32\tar.exe and it reads zip. PowerShell's
	// Expand-Archive is the obvious alternative but is bound by MAX_PATH: with
	// LongPathsEnabled=0 and a deep checkout, Node's bundled npm tree exceeds
	// 260 characters and extraction fails without a non-zero exit, so the build
	// only discovers it later, as a missing directory. bsdtar handles the same
	// archive at the same depth.
	if (platform === "win32") {
		if (!systemRoot) throw new Error("SystemRoot is required for Windows archive extraction");
		// Git Bash can put GNU tar ahead of System32 on PATH.
		return { command: win32.join(systemRoot, "System32", "tar.exe"), args: ["-xf", archivePath, "-C", workDir] };
	}
	return { command: "tar", args: ["-xzf", archivePath, "-C", workDir] };
}
