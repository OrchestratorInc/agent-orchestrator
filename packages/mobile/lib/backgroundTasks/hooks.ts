import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ServerConfig } from "../config";
import { startSerialPoll } from "../session/serialPoll";
import { useForeground } from "../useForeground";
import type { BackgroundTask } from "./api";
import { composerTaskChip, isRunningEntry, tickInterval, type TaskChip } from "./model";
import {
	outputKey,
	readOutput,
	readSessionTasks,
	readTaskOutput,
	sessionTasksKey,
	subscribeOutput,
	subscribeSessionTasks,
	watchSessionTasks,
	type OutputState,
	type SessionTasks,
} from "./store";

/** How often a running task's output is read while its screen shows it. */
export const OUTPUT_POLL_MS = 1_000;

/**
 * A session's background tasks, read while `enabled` and the app is in front.
 * `fast` reads every 2 s, for the task screens. Returns the store key with the
 * state, for the actions that take it.
 */
export function useSessionTasks(config: ServerConfig | null | undefined, machine: string, sessionId: string, { enabled, fast = false }: { enabled: boolean; fast?: boolean }): { key: string; state: SessionTasks } {
	const key = sessionTasksKey(machine, sessionId);
	useWatchSessionTasks(config, machine, sessionId, { enabled, fast });
	const subscribe = useCallback((listener: () => void) => subscribeSessionTasks(key, listener), [key]);
	const read = useCallback(() => readSessionTasks(key), [key]);
	return { key, state: useSyncExternalStore(subscribe, read, read) };
}

/**
 * Keeps a session's tasks read while `enabled` and the app is in front, without
 * rendering anything itself. `fast` reads every 2 s, for the task screens.
 */
export function useWatchSessionTasks(config: ServerConfig | null | undefined, machine: string, sessionId: string, { enabled, fast = false }: { enabled: boolean; fast?: boolean }): void {
	const key = sessionTasksKey(machine, sessionId);
	const foreground = useForeground();
	const watching = Boolean(enabled && foreground && config && machine && sessionId);
	useEffect(() => {
		if (!watching || !config) return;
		return watchSessionTasks(key, config, sessionId, fast);
	}, [config, fast, key, sessionId, watching]);
}

/**
 * The composer chip for a session, from what the chat screen keeps read (see
 * useWatchSessionTasks). Its caller renders again only when the chip changes,
 * not on every reading, so the composer stays still while tasks run.
 */
export function useComposerTaskChip(machine: string, sessionId: string, enabled: boolean): TaskChip | undefined {
	const key = sessionTasksKey(machine, sessionId);
	const subscribe = useCallback((listener: () => void) => subscribeSessionTasks(key, listener), [key]);
	const read = useCallback(() => {
		if (!enabled) return "";
		const { reading, seenFailures, stale } = readSessionTasks(key);
		const chip = composerTaskChip(reading, seenFailures, stale);
		return chip ? JSON.stringify(chip) : "";
	}, [enabled, key]);
	const snapshot = useSyncExternalStore(subscribe, read, read);
	return useMemo(() => (snapshot ? (JSON.parse(snapshot) as TaskChip) : undefined), [snapshot]);
}

/**
 * How many tasks the session's list holds and how many still run, for the
 * actions sheet. It watches nothing itself (the composer chip reads), and its
 * caller renders again only when a count changes, not on every reading.
 */
export function useSessionTaskCounts(machine: string, sessionId: string): { total: number; running: number } | undefined {
	const key = sessionTasksKey(machine, sessionId);
	const subscribe = useCallback((listener: () => void) => subscribeSessionTasks(key, listener), [key]);
	const read = useCallback(() => {
		const { entries } = readSessionTasks(key);
		return `${entries.length}:${entries.filter(isRunningEntry).length}`;
	}, [key]);
	const counts = useSyncExternalStore(subscribe, read, read);
	return useMemo(() => {
		const [total, running] = counts.split(":").map(Number);
		return total ? { total, running } : undefined;
	}, [counts]);
}

/**
 * One task's latest output: read every second while `live`, otherwise once,
 * and once more when the task ends (its last lines land then). Unchanged
 * output keeps the same object, so an idle task doesn't re-render.
 */
export function useTaskOutput(
	config: ServerConfig | null | undefined,
	sessionKey: string,
	sessionId: string,
	task: BackgroundTask,
	{ enabled, live, over }: { enabled: boolean; live: boolean; over: boolean },
): OutputState {
	const key = outputKey(sessionKey, task.id, task.runId);
	const foreground = useForeground();
	const taskRef = useRef(task);
	taskRef.current = task;
	const overRef = useRef(over);
	overRef.current = over;
	const active = Boolean(enabled && foreground && config);
	useEffect(() => {
		if (!active || !config) return;
		const read = () => readTaskOutput(config, sessionKey, sessionId, taskRef.current, overRef.current);
		if (live) return startSerialPoll(read, OUTPUT_POLL_MS);
		void read();
	// `over` reads once more when a task ends after a stale spell; it is false whenever `live` is true.
	}, [active, config, key, live, over, sessionId, sessionKey]);
	const subscribe = useCallback((listener: () => void) => subscribeOutput(key, listener), [key]);
	const read = useCallback(() => readOutput(key), [key]);
	return useSyncExternalStore(subscribe, read, read);
}

/** The time elapsed times are measured to, ticking only while a task runs. */
export function useNow(tasks: readonly BackgroundTask[]): number {
	const [now, setNow] = useState(() => Date.now());
	const every = tickInterval(tasks, now);
	useEffect(() => {
		if (every === null) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), every);
		return () => clearInterval(timer);
	}, [every]);
	return now;
}
