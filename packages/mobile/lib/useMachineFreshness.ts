import { useEffect, useMemo, useReducer, useRef } from "react";
import { AppState } from "react-native";

import { shouldPoll } from "./appStatePoll";
import { UNKNOWN_PHONE_NETWORK } from "./linkHealth";
import { freshnessByHost, freshnessKey, type MachineFreshness, type MachineIssue } from "./machineFreshness";
import { useApp } from "./store";

type Store = ReturnType<typeof useApp>;

/**
 * How often freshness is checked against the clock. A machine goes from live
 * to lagging within this long of crossing the threshold.
 */
export const FRESHNESS_TICK_MS = 15_000;

const NO_FRESHNESS: ReadonlyMap<string, MachineFreshness> = new Map();

/**
 * Each paired machine's freshness now. The selected machine's sync time is
 * read through the store's getter: its snapshot only re-reads that ref when
 * the board's data changes, so on a quiet board it trails the real polls and
 * would call a healthy machine stale.
 */
export function readFleetFreshness(app: Pick<Store, "hostStates" | "phoneNetwork" | "getPrimaryLastSyncAt">, now: number): Map<string, MachineFreshness> {
	// Unscoped and keyed by owner: inside a HostScope for another machine the
	// selected one still gets its live time, and a frozen tab never gets another
	// machine's.
	const hosts = app.hostStates.map((host) => {
		const live = app.getPrimaryLastSyncAt(host.hostId);
		return live === undefined ? host : { ...host, lastSyncAt: live };
	});
	return freshnessByHost(hosts, app.phoneNetwork ?? UNKNOWN_PHONE_NETWORK, now);
}

/**
 * Each paired machine's freshness, by host id. While every machine is live
 * the map is empty, so a lookup that finds nothing means "live" too.
 *
 * Checks the clock every tick, but re-renders its caller only when some
 * machine's state changes: the board and its rows must not redraw on a timer.
 * The map keeps its identity until then, so it can be passed to memoised rows.
 */
export function useMachineFreshness(): ReadonlyMap<string, MachineFreshness> {
	const app = useApp();
	const appRef = useRef(app);
	appRef.current = app;
	const [, recheck] = useReducer((n: number) => n + 1, 0);
	const current = readFleetFreshness(app, Date.now());
	const key = freshnessKey(current);
	const keyRef = useRef(key);
	keyRef.current = key;

	useEffect(() => {
		let id: ReturnType<typeof setInterval> | undefined;
		const check = () => {
			if (freshnessKey(readFleetFreshness(appRef.current, Date.now())) !== keyRef.current) recheck();
		};
		const start = () => { if (id === undefined) id = setInterval(check, FRESHNESS_TICK_MS); };
		const stop = () => { if (id !== undefined) clearInterval(id); id = undefined; };
		// Stopped in the background, on the same predicate as the poll.
		if (shouldPoll(AppState.currentState)) start();
		const sub = AppState.addEventListener("change", (state) => {
			if (shouldPoll(state)) { check(); start(); } else stop();
		});
		return () => { stop(); sub.remove(); };
	}, []);

	// eslint-disable-next-line react-hooks/exhaustive-deps -- key covers every state in the map
	return useMemo(() => (key ? current : NO_FRESHNESS), [key]);
}

const NO_ISSUES: ReadonlyMap<string, MachineIssue> = new Map();

/**
 * What stops each machine's actions now, by host id; empty while all answer.
 * The phone being offline counts against every machine, Orchestrator Cloud
 * too. The map and its values keep their identity until some machine's changes.
 */
export function useMachineIssues(): ReadonlyMap<string, MachineIssue> {
	const { hostStates, cloud, phoneOffline, linkHealth } = useApp();
	const freshness = useMachineFreshness();
	const offline = phoneOffline || linkHealth === "phone-offline";
	const issues = [...hostStates, ...(cloud ? [cloud] : [])].flatMap(({ hostId, name }): [string, MachineIssue][] => {
		const state = freshness.get(hostId);
		const kind = offline ? "offline" : state === "unreachable" ? "unreachable" : state === "lagging" ? "reconnecting" : undefined;
		return kind ? [[hostId, { kind, machine: name.trim() || "your machine" }]] : [];
	});
	const key = JSON.stringify(issues);
	// eslint-disable-next-line react-hooks/exhaustive-deps -- key covers every issue in the map
	return useMemo(() => (issues.length ? new Map(issues) : NO_ISSUES), [key]);
}
