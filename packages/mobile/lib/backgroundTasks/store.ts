import type { ServerConfig } from "../config";
import { getBackgroundTaskOutput, getBackgroundTasks, stopBackgroundTask, type BackgroundTask, type BackgroundTaskReading } from "./api";
import { failedTaskKey, isLive, mergeOutput, syncTaskEntries, type ShownOutput, type TaskEntry } from "./model";

/**
 * One session's background tasks on the phone, shared by every surface that
 * shows them (the composer strip and the task screens), so they never disagree
 * and never poll twice. Keyed by machine and session: a session ID is only
 * unique on its own machine. In memory only, as on the desktop.
 */
export type SessionTasks = {
	/** The latest reading, kept when a later read fails. */
	reading?: BackgroundTaskReading;
	/** The last read failed: rows stay readable, but Stop and live output wait. */
	stale: boolean;
	/** Every task the session ran, in the order first seen (see syncTaskEntries). */
	entries: readonly TaskEntry[];
	/** Failed runs already shown on their screen (failedTaskKey): the strip leaves them out. */
	seenFailures: readonly string[];
	/** Tasks with a stop in flight. */
	stopping: ReadonlySet<string>;
	/** The task whose last stop failed, shown briefly in place of its time. */
	stopFailed?: string;
};

const EMPTY: SessionTasks = { stale: false, entries: [], seenFailures: [], stopping: new Set() };

/** How often a session is read: every 5 s for the strip, every 2 s while its task screen is open. */
export const SLOW_POLL_MS = 5_000;
export const FAST_POLL_MS = 2_000;
/** A stop whose task never leaves the live set gets its button back after this. */
export const STOP_SETTLE_MS = 10_000;
export const STOP_ERROR_MS = 4_000;

type Loop = {
	read: () => Promise<BackgroundTaskReading>;
	stopFor: (taskId: string) => Promise<void>;
	watchers: Map<number, { fast: boolean }>;
	timer?: ReturnType<typeof setTimeout>;
	inFlight: boolean;
	/** Bumped when the loop stops, so a read that lands afterwards is dropped. */
	generation: number;
};

const states = new Map<string, SessionTasks>();
const loops = new Map<string, Loop>();
const openTasks = new Map<string, string>();
const listeners = new Map<string, Set<() => void>>();
const stopTimers = new Map<string, ReturnType<typeof setTimeout>>();
const errorTimers = new Map<string, ReturnType<typeof setTimeout>>();
let lastWatcher = 0;

export const sessionTasksKey = (machine: string, sessionId: string) => `${machine}\n${sessionId}`;

export function readSessionTasks(key: string): SessionTasks {
	return states.get(key) ?? EMPTY;
}

export function subscribeSessionTasks(key: string, listener: () => void): () => void {
	let set = listeners.get(key);
	if (!set) listeners.set(key, (set = new Set()));
	set.add(listener);
	return () => {
		set.delete(listener);
		if (!set.size) listeners.delete(key);
	};
}

function update(key: string, change: (state: SessionTasks) => SessionTasks) {
	const current = readSessionTasks(key);
	const next = change(current);
	if (next === current) return;
	states.set(key, next);
	for (const listener of [...(listeners.get(key) ?? [])]) listener();
}

function applyReading(key: string, reading: BackgroundTaskReading) {
	update(key, (state) => {
		const tasks = reading.availability === "unavailable" ? [] : reading.tasks;
		const entries = syncTaskEntries(state.entries, tasks, openTasks.get(key));
		// A stopped task left the live set: its stop is done.
		const live = new Set(tasks.filter(isLive).map((task) => task.id));
		const done = [...state.stopping].filter((id) => !live.has(id));
		for (const id of done) {
			clearTimeout(stopTimers.get(`${key}\n${id}`));
			stopTimers.delete(`${key}\n${id}`);
		}
		const stopping = done.length ? new Set([...state.stopping].filter((id) => live.has(id))) : state.stopping;
		const kept = new Set(entries.map((entry) => entry.task.id));
		const seenFailures = state.seenFailures.filter((failure) => kept.has(failure.slice(0, failure.indexOf("\n"))));
		if (entries !== state.entries) releaseOutputs(key, kept);
		const next = {
			...state,
			reading: sameReading(state.reading, reading) ? state.reading : reading,
			stale: false,
			entries,
			stopping,
			seenFailures: seenFailures.length === state.seenFailures.length ? state.seenFailures : seenFailures,
		};
		// An unchanged reading keeps the state itself, so nothing renders again.
		const changed = (Object.keys(next) as (keyof SessionTasks)[]).some((field) => next[field] !== state[field]);
		return changed ? next : state;
	});
}

function sameReading(a: BackgroundTaskReading | undefined, b: BackgroundTaskReading): boolean {
	return !!a && a.availability === b.availability && JSON.stringify(a.tasks) === JSON.stringify(b.tasks);
}

async function tick(key: string, loop: Loop) {
	if (loop.inFlight) return;
	loop.inFlight = true;
	const generation = loop.generation;
	try {
		const reading = await loop.read();
		if (loop.generation === generation) applyReading(key, reading);
	} catch {
		if (loop.generation === generation) update(key, (state) => (state.stale ? state : { ...state, stale: true }));
	} finally {
		loop.inFlight = false;
	}
	if (loop.generation !== generation || !loop.watchers.size) return;
	schedule(key, loop);
}

function schedule(key: string, loop: Loop) {
	clearTimeout(loop.timer);
	const fast = [...loop.watchers.values()].some((watcher) => watcher.fast);
	loop.timer = setTimeout(() => void tick(key, loop), fast ? FAST_POLL_MS : SLOW_POLL_MS);
}

/**
 * Keeps the session's tasks read while anything watches them. The newest
 * watcher's config makes the requests (the app swaps it on every reconnect),
 * and joining reads at once, so a screen opens on fresh rows. Returns the release.
 */
export function watchSessionTasks(key: string, config: ServerConfig, sessionId: string, fast: boolean): () => void {
	const id = ++lastWatcher;
	let loop = loops.get(key);
	const read = () => getBackgroundTasks(config, sessionId);
	const stopFor = (taskId: string) => stopBackgroundTask(config, sessionId, taskId);
	if (!loop) {
		loop = { read, stopFor, watchers: new Map(), inFlight: false, generation: 0 };
		loops.set(key, loop);
	} else {
		loop.read = read;
		loop.stopFor = stopFor;
	}
	loop.watchers.set(id, { fast });
	const current = loop;
	if (!current.inFlight) {
		clearTimeout(current.timer);
		void tick(key, current);
	}
	return () => {
		current.watchers.delete(id);
		// The fast watcher left: the next read waits the slower interval.
		if (current.watchers.size) {
			if (!current.inFlight) schedule(key, current);
			return;
		}
		clearTimeout(current.timer);
		current.generation += 1;
		if (loops.get(key) === current) loops.delete(key);
	};
}

/** Reads the session again now, when something watches it (after a stop, say). */
function refreshNow(key: string) {
	const loop = loops.get(key);
	if (!loop || loop.inFlight) return;
	clearTimeout(loop.timer);
	void tick(key, loop);
}

/** Stops one task. One stop at a time per task, shared by the strip and its screen. */
export function stopSessionTask(key: string, taskId: string): void {
	const loop = loops.get(key);
	const state = readSessionTasks(key);
	if (!loop || state.stopping.has(taskId)) return;
	const timerKey = `${key}\n${taskId}`;
	const release = () => {
		clearTimeout(stopTimers.get(timerKey));
		stopTimers.delete(timerKey);
		update(key, (current) => {
			if (!current.stopping.has(taskId)) return current;
			const stopping = new Set(current.stopping);
			stopping.delete(taskId);
			return { ...current, stopping };
		});
	};
	update(key, (current) => ({ ...current, stopping: new Set(current.stopping).add(taskId), stopFailed: current.stopFailed === taskId ? undefined : current.stopFailed }));
	stopTimers.set(timerKey, setTimeout(release, STOP_SETTLE_MS));
	loop.stopFor(taskId).then(() => refreshNow(key), () => {
		release();
		clearTimeout(errorTimers.get(key));
		update(key, (current) => ({ ...current, stopFailed: taskId }));
		errorTimers.set(key, setTimeout(() => {
			errorTimers.delete(key);
			update(key, (current) => (current.stopFailed === taskId ? { ...current, stopFailed: undefined } : current));
		}, STOP_ERROR_MS));
	});
}

/** A failed run has been shown on its screen: the strip stops raising it. */
export function acknowledgeFailedTask(key: string, task: BackgroundTask): void {
	const failure = failedTaskKey(task);
	update(key, (state) => (state.seenFailures.includes(failure) ? state : { ...state, seenFailures: [...state.seenFailures, failure] }));
}

/** The task on screen, which pruning never drops. */
export function setOpenTask(key: string, taskId: string | undefined): void {
	if (taskId) openTasks.set(key, taskId);
	else openTasks.delete(key);
}

// ---- Output -------------------------------------------------------------------

export type OutputState = { output?: ShownOutput; error: boolean };
const NO_OUTPUT: OutputState = { error: false };
const outputs = new Map<string, OutputState>();
const outputListeners = new Map<string, Set<() => void>>();
/** The newest read of each output: an older one that settles later writes nothing. */
const outputReads = new Map<string, number>();
let lastOutputRead = 0;

/** One run's output: a rerun under the same task ID never shows the previous run's. */
export const outputKey = (key: string, taskId: string, runId?: string) => `${key}\n${taskId}\n${runId ?? ""}`;

export function readOutput(key: string): OutputState {
	return outputs.get(key) ?? NO_OUTPUT;
}

export function subscribeOutput(key: string, listener: () => void): () => void {
	let set = outputListeners.get(key);
	if (!set) outputListeners.set(key, (set = new Set()));
	set.add(listener);
	return () => {
		set.delete(listener);
		if (!set.size) outputListeners.delete(key);
	};
}

function setOutput(key: string, next: OutputState) {
	const current = readOutput(key);
	if (current.output === next.output && current.error === next.error) return;
	outputs.set(key, next);
	for (const listener of [...(outputListeners.get(key) ?? [])]) listener();
}

/** Drops the output of tasks the list no longer keeps; output is otherwise kept for the app's run. */
function releaseOutputs(sessionKey: string, kept: ReadonlySet<string>) {
	const prefix = `${sessionKey}\n`;
	for (const key of [...outputs.keys()]) {
		if (!key.startsWith(prefix)) continue;
		const taskId = key.slice(prefix.length, key.lastIndexOf("\n"));
		if (kept.has(taskId)) continue;
		outputs.delete(key);
		outputReads.delete(key);
	}
}

/** Reads one task's output once and keeps it (see mergeOutput). */
export async function readTaskOutput(config: ServerConfig, sessionKey: string, sessionId: string, task: BackgroundTask, over: boolean): Promise<void> {
	const key = outputKey(sessionKey, task.id, task.runId);
	const read = ++lastOutputRead;
	outputReads.set(key, read);
	const previous = readOutput(key).output;
	try {
		const data = await getBackgroundTaskOutput(config, sessionId, task.id);
		if (outputReads.get(key) !== read) return;
		setOutput(key, { output: mergeOutput(readOutput(key).output ?? previous, data, { runId: task.runId, over }), error: false });
	} catch {
		// A failed read keeps what was read so far, with the error.
		if (outputReads.get(key) !== read) return;
		setOutput(key, { output: readOutput(key).output, error: true });
	}
}

/** Clears every session's tasks: for tests, and when the phone forgets its machines. */
export function resetBackgroundTasks(): void {
	for (const loop of loops.values()) {
		clearTimeout(loop.timer);
		loop.generation += 1;
	}
	for (const timer of [...stopTimers.values(), ...errorTimers.values()]) clearTimeout(timer);
	loops.clear();
	states.clear();
	openTasks.clear();
	stopTimers.clear();
	errorTimers.clear();
	outputs.clear();
	outputReads.clear();
}
