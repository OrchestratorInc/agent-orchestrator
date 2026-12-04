import { shellTaskLabel } from "../../../shared/background-tasks/shell-task-label";
import type { BackgroundTask, BackgroundTaskOutput, BackgroundTaskReading } from "./api";

/**
 * The phone's background tasks: a chip over the chat composer, the session's
 * task list and one task's output, and a line on the Workers row. Pure, so the rules are unit-tested without React Native.
 * Mirrors frontend/src/renderer/components/BackgroundTasks.tsx.
 */

export const isLive = (task: BackgroundTask) => task.state === "running" || task.state === "paused";

/** Background tasks belong to a machine's own live chats: Cloud and Terminal UI sessions have none to show. */
export function supportsBackgroundTasks(session: { mode?: string; isTerminated?: boolean; isTerminal?: boolean }, cloud: boolean): boolean {
	return !cloud && session.mode === "chat" && !session.isTerminated && !session.isTerminal;
}

/** One run of a task: a rerun that fails again is a new failure. */
export const failedTaskKey = (task: BackgroundTask) => `${task.id}\n${task.runId ?? ""}`;

const plural = (count: number, one: string, other: string) => (count === 1 ? one : other.replace("{n}", String(count)));

/** "2 shells still running" for the Workers row; null when nothing runs. */
export function taskSummary(tasks: readonly BackgroundTask[]): string | null {
	const live = tasks.filter((task) => task.state === "running");
	if (!live.length) return null;
	if (live.every((task) => task.kind === "shell")) return plural(live.length, "1 shell still running", "{n} shells still running");
	if (live.every((task) => task.kind === "agent")) return plural(live.length, "1 background agent running", "{n} background agents running");
	return plural(live.length, "1 background task running", "{n} background tasks running");
}

export const runningCount = (count: number) => `${count} running`;
export const failedCount = (count: number) => `${count} failed`;

type TaskName = { name: string; dir?: string };

/** A shell task by what it does ("Dev server on port 3000"), not the command line its provider ran. */
function taskName(task: BackgroundTask): TaskName {
	const description = task.description?.trim();
	if (!description) return { name: task.kind === "shell" ? "Shell" : "Background task" };
	if (task.kind !== "shell") return { name: description };
	const label = shellTaskLabel(description);
	const named = (name: string) => ({ name, dir: label.dir });
	switch (label.kind) {
		case "devServer": return named(label.port ? `Dev server on port ${label.port}` : "Dev server");
		case "tests": return named("Tests");
		case "build": return named("Build");
		case "lint": return named("Lint");
		case "install": return named("Dependency install");
		case "command": return named(label.text);
	}
}

/** One task's name on its own, as the task screen shows it. */
export function backgroundTaskName(task: BackgroundTask): string {
	return taskName(task).name;
}

/** How a row was told apart from a like one: by its folder, or by its command. */
export type TaskNameSuffixes = Map<string, "dir" | "command">;

const rowKey = (task: BackgroundTask) => `${task.id}:${task.runId ?? ""}`;

/**
 * Each task's name, told apart from the others: two "Dev server" rows become
 * "Dev server · frontend" and "Dev server · backend", or their commands when
 * no folder separates them. A row keeps the name it was given in `suffixes`
 * for as long as it shows, so stopping one server doesn't rename the other.
 */
export function backgroundTaskNames(tasks: readonly BackgroundTask[], suffixes: TaskNameSuffixes = new Map()): Map<BackgroundTask, string> {
	const named = tasks.map((task) => ({ task, ...taskName(task) }));
	const count = (key: string, keys: string[]) => keys.filter((other) => other === key).length;
	const names = named.map(({ name }) => name);
	const withDirs = named.map(({ name, dir }) => (dir ? `${name} · ${dir}` : name));
	const shown = new Set(tasks.map(rowKey));
	for (const key of [...suffixes.keys()]) if (!shown.has(key)) suffixes.delete(key);
	return new Map(named.map(({ task, name, dir }, i) => {
		const key = rowKey(task);
		let suffix = suffixes.get(key);
		if (!suffix && count(name, names) > 1) suffix = dir && count(withDirs[i], withDirs) < 2 ? "dir" : "command";
		if (!suffix) return [task, name];
		suffixes.set(key, suffix);
		if (suffix === "dir" && dir) return [task, withDirs[i]];
		return [task, task.description?.trim() || name];
	}));
}

/**
 * What the composer chip counts: live work and failures not yet looked at.
 * Subagents are left out, as on the desktop; work that completed or was stopped
 * needs no attention, and a failure leaves once its screen has shown it.
 * Failures lead, so they stay in view above the running rows.
 */
export function composerBackgroundTasks(reading: BackgroundTaskReading | undefined, seenFailures: readonly string[] = []): BackgroundTask[] {
	if (!reading || reading.availability === "unavailable") return [];
	const tasks = reading.tasks.filter((task) => task.kind !== "agent"
		&& (isLive(task) || (task.state === "failed" && !seenFailures.includes(failedTaskKey(task)))));
	return [...tasks.filter((task) => !isLive(task)), ...tasks.filter(isLive)];
}

/**
 * The composer chip: how many tasks run and how many failed unseen, and the
 * task to open when there is just one. Undefined when there is nothing to show,
 * or while the last read failed (it may be out of date).
 */
export type TaskChip = { running: number; failed: number; only?: string };

export function composerTaskChip(reading: BackgroundTaskReading | undefined, seenFailures: readonly string[], stale: boolean): TaskChip | undefined {
	const tasks = composerBackgroundTasks(stale ? undefined : reading, seenFailures);
	if (!tasks.length) return undefined;
	const running = tasks.filter(isLive).length;
	return { running, failed: tasks.length - running, ...(tasks.length === 1 ? { only: tasks[0].id } : {}) };
}

/** "2 running", "1 failed", or "2 running, 1 failed", for the chip's screen-reader label. */
export function taskChipLabel(chip: TaskChip): string {
	return [chip.running ? runningCount(chip.running) : "", chip.failed ? failedCount(chip.failed) : ""].filter(Boolean).join(", ");
}

/** Seconds under a minute, minutes under an hour, then hours: "38s", "12m", "1h 5m". */
export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function elapsed(task: BackgroundTask, now: number): string | null {
	const start = task.startedAt ? Date.parse(task.startedAt) : Number.NaN;
	const end = isLive(task) ? now : task.endedAt ? Date.parse(task.endedAt) : Number.NaN;
	if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
	return formatElapsed(end - start);
}

/** How often elapsed times tick: every second in a running task's first minute, then every ten; never while none runs. */
export function tickInterval(tasks: readonly BackgroundTask[], now: number): number | null {
	const live = tasks.filter((task) => isLive(task) && task.startedAt);
	if (!live.length) return null;
	return live.some((task) => now - Date.parse(task.startedAt!) < 60_000) ? 1_000 : 10_000;
}

/**
 * A task the session's list shows. `task` is its latest reading, kept after it
 * leaves the reading so the list still shows how it ended; `ended` marks a live
 * task that left without a reported outcome.
 */
export type TaskEntry = { task: BackgroundTask; ended?: boolean };

/**
 * How many finished tasks the list keeps. The daemon remembers about this many
 * tasks' commands and output, so an older row would open to nothing; running
 * tasks and the open one always stay.
 */
export const FINISHED_TASKS_KEPT = 32;

const sameTask = (a: BackgroundTask, b: BackgroundTask) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The list after a reading: new tasks join at the end, known ones take their
 * latest reading, and a live one the reading no longer lists has ended. Subagents
 * belong to the chat, not this list. Returns `known` itself when nothing changed.
 */
export function syncTaskEntries(known: readonly TaskEntry[], tasks: readonly BackgroundTask[], open?: string): readonly TaskEntry[] {
	const listed = tasks.filter((task) => task.kind !== "agent");
	const added = listed.filter((task) => !known.some((entry) => entry.task.id === task.id)).map((task) => ({ task }));
	let changed = added.length > 0;
	const next = known.map((entry) => {
		const latest = listed.find((task) => task.id === entry.task.id);
		if (latest) {
			if (!entry.ended && sameTask(latest, entry.task)) return entry;
			changed = true;
			return { task: latest };
		}
		if (entry.ended || !isLive(entry.task)) return entry;
		changed = true;
		return { ...entry, ended: true };
	});
	const merged = changed ? [...next, ...added] : known;
	const pruned = pruneTaskEntries(merged, open, new Set(listed.map((task) => task.id)));
	return pruned.length === known.length && pruned.every((entry, i) => entry === known[i]) ? known : pruned;
}

/**
 * Drops the oldest finished rows past the cap: ended longest ago (no end time
 * counts as oldest), then first seen. A row the reading still lists stays, or
 * the next poll would bring it back as new.
 */
function pruneTaskEntries(entries: readonly TaskEntry[], open: string | undefined, listed: ReadonlySet<string>): readonly TaskEntry[] {
	const finished = entries.filter((entry) => entry.ended || !isLive(entry.task));
	if (finished.length <= FINISHED_TASKS_KEPT) return entries;
	const endedAt = (entry: TaskEntry) => {
		const at = entry.task.endedAt ? Date.parse(entry.task.endedAt) : Number.NaN;
		return Number.isNaN(at) ? -Infinity : at;
	};
	const oldestFirst = finished.filter((entry) => entry.task.id !== open && !listed.has(entry.task.id))
		.sort((left, right) => endedAt(left) - endedAt(right));
	const dropped = new Set(oldestFirst.slice(0, finished.length - FINISHED_TASKS_KEPT).map((entry) => entry.task.id));
	return dropped.size ? entries.filter((entry) => !dropped.has(entry.task.id)) : entries;
}

export const isRunningEntry = (entry: TaskEntry) => !entry.ended && isLive(entry.task);

/** Newest start first; a task with no start time goes after the timed ones, newest seen first. */
export function newestTasksFirst(entries: readonly TaskEntry[]): TaskEntry[] {
	const startOf = (entry: TaskEntry) => (entry.task.startedAt ? Date.parse(entry.task.startedAt) : Number.NaN);
	return entries.map((entry, seen) => ({ entry, seen, start: startOf(entry) }))
		.sort((a, b) => {
			const aTimed = Number.isFinite(a.start);
			const bTimed = Number.isFinite(b.start);
			if (aTimed !== bTimed) return aTimed ? -1 : 1;
			if (aTimed && a.start !== b.start) return b.start - a.start;
			return b.seen - a.seen;
		})
		.map(({ entry }) => entry);
}

/** A word for anything that did not simply run or finish, so state never rests on colour alone. */
export function entryStateLabel(entry: TaskEntry): string {
	if (entry.ended) return "Ended";
	switch (entry.task.state) {
		case "running": return "Running";
		case "paused": return "Paused";
		case "completed": return "Completed";
		case "failed": return "Failed";
		case "stopped": return "Stopped";
	}
}

/**
 * Output as the screen keeps it. `lastRead`: the daemon no longer has it, so it
 * is the last one read. `keptLog`: the log read before the daemon left it out.
 */
export type ShownOutput = BackgroundTaskOutput & { lastRead?: boolean; keptLog?: string };

export class OutputUnavailableError extends Error {
	constructor() {
		super("Background task output unavailable");
		this.name = "OutputUnavailableError";
	}
}

/**
 * The output to show after a read, given what was shown before. A rerun under
 * the same task ID keeps this run's output; once the task is over, output the
 * daemon dropped stays as last read (while it runs, that is a failed read);
 * and a log the daemon left out is kept, followed by what the task printed since.
 */
export function mergeOutput(previous: ShownOutput | undefined, data: BackgroundTaskOutput, { runId, over }: { runId?: string; over: boolean }): ShownOutput {
	if (runId && data.runId && data.runId !== runId) {
		return previous ?? { sessionId: data.sessionId, taskId: data.taskId, availability: "unavailable", output: "" };
	}
	if (data.availability === "unavailable" && previous?.availability === "ready" && previous.output) {
		if (!over) throw new OutputUnavailableError();
		return previous.lastRead ? previous : { ...previous, lastRead: true };
	}
	const log = previous?.availability === "ready" ? previous.keptLog ?? (previous.logOmitted ? "" : previous.output) : "";
	if (data.availability === "ready" && data.logOmitted && log) {
		const own = data.output.replace(/^\n+|\n+$/g, "");
		const output = !own || log.endsWith(own) ? log : `${log}\n${own}`;
		return { ...data, output, keptLog: log, truncated: Boolean(previous?.truncated || data.truncated) };
	}
	// Unchanged output keeps the same object, so an idle task doesn't re-render.
	if (previous && !previous.lastRead && !previous.keptLog && sameOutput(previous, data)) return previous;
	return data;
}

function sameOutput(a: BackgroundTaskOutput, b: BackgroundTaskOutput): boolean {
	return a.availability === b.availability && a.output === b.output && Boolean(a.truncated) === Boolean(b.truncated)
		&& Boolean(a.stale) === Boolean(b.stale) && Boolean(a.logOutsideWorkspace) === Boolean(b.logOutsideWorkspace)
		&& Boolean(a.logOmitted) === Boolean(b.logOmitted) && a.runId === b.runId;
}
