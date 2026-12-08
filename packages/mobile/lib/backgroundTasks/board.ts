import { useIsFocused } from "expo-router";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { isCloudHost } from "../cloud/mapping";
import type { ServerConfig } from "../config";
import { startSerialPoll } from "../session/serialPoll";
import { useForeground } from "../useForeground";
import { listBackgroundTasks, type BackgroundTaskReading } from "./api";
import { supportsBackgroundTasks, taskSummary } from "./model";
import { SLOW_POLL_MS } from "./store";

/**
 * The Workers board's line under a row, "2 shells still running", from one
 * batch read per machine rather than a poll per row, as on the desktop board.
 * Rows read their own line, so a reading re-renders only the rows it changed.
 */
type HostTasks = { summaries: ReadonlyMap<string, string>; stale: boolean };

const hosts = new Map<string, HostTasks>();
const listeners = new Map<string, Set<() => void>>();
const rowKey = (hostId: string, sessionId: string) => `${hostId}\n${sessionId}`;

function notify(hostId: string) {
	const prefix = `${hostId}\n`;
	for (const [key, set] of listeners) if (key.startsWith(prefix)) for (const listener of [...set]) listener();
}

export function setHostReadings(hostId: string, readings: readonly BackgroundTaskReading[]): void {
	const summaries = new Map<string, string>();
	for (const reading of readings) {
		if (reading.availability === "unavailable") continue;
		const summary = taskSummary(reading.tasks);
		if (summary) summaries.set(reading.sessionId, summary);
	}
	hosts.set(hostId, { summaries, stale: false });
	notify(hostId);
}

/** The read failed: the last lines stay, marked stale. */
export function markHostStale(hostId: string): void {
	const current = hosts.get(hostId);
	if (!current || current.stale) return;
	hosts.set(hostId, { ...current, stale: true });
	notify(hostId);
}

export function forgetHost(hostId: string): void {
	if (!hosts.delete(hostId)) return;
	notify(hostId);
}

/** The row's line, or null. Pure over the store, for the hook and its tests. */
export function readRowSummary(hostId: string, sessionId: string): string | null {
	const host = hosts.get(hostId);
	const summary = host?.summaries.get(sessionId);
	if (!summary) return null;
	return host!.stale ? `${summary} · stale` : summary;
}

export function resetBoardTasks(): void {
	const known = [...hosts.keys()];
	hosts.clear();
	for (const hostId of known) notify(hostId);
}

/**
 * Reads every connected machine's tasks while the Workers board is on screen
 * and the app is in front. Cloud has none to read. `configForHost` is read at
 * each tick, so a reconnect's new config is used without restarting the poll.
 */
export function useBoardBackgroundTasks(hostIds: readonly string[], configForHost: (hostId: string) => ServerConfig | null): void {
	const focused = useIsFocused();
	const foreground = useForeground();
	const configFor = useRef(configForHost);
	configFor.current = configForHost;
	const key = hostIds.filter((hostId) => !isCloudHost(hostId)).join("\n");
	useEffect(() => {
		if (!focused || !foreground || !key) return;
		// A read still in flight when its poll stops must not write over a newer poll or a forgotten machine.
		let active = true;
		const stops = key.split("\n").map((hostId) => startSerialPoll(async () => {
			const config = configFor.current(hostId);
			if (!config) return;
			try {
				const readings = await listBackgroundTasks(config);
				if (active) setHostReadings(hostId, readings);
			} catch (error) {
				if (active) markHostStale(hostId);
				throw error;
			}
		}, SLOW_POLL_MS));
		return () => {
			active = false;
			stops.forEach((stop) => stop());
		};
	}, [focused, foreground, key]);
	// A machine the board no longer reaches drops its lines.
	const shown = useRef<readonly string[]>([]);
	useEffect(() => {
		const now = key ? key.split("\n") : [];
		for (const hostId of shown.current) if (!now.includes(hostId)) forgetHost(hostId);
		shown.current = now;
	}, [key]);
}

/** A Workers row's line about its background tasks, or null. */
export function useWorkerTaskSummary(hostId: string | undefined, session: { id: string; mode?: string; isTerminated?: boolean }): string | null {
	const supported = Boolean(hostId) && supportsBackgroundTasks(session, isCloudHost(hostId));
	const key = supported ? rowKey(hostId!, session.id) : "";
	const subscribe = useCallback((listener: () => void) => {
		if (!key) return () => {};
		let set = listeners.get(key);
		if (!set) listeners.set(key, (set = new Set()));
		set.add(listener);
		return () => {
			set.delete(listener);
			if (!set.size) listeners.delete(key);
		};
	}, [key]);
	const read = useCallback(() => (supported ? readRowSummary(hostId!, session.id) : null), [hostId, session.id, supported]);
	return useSyncExternalStore(subscribe, read, read);
}
