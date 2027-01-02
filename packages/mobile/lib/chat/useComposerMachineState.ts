import { useEffect, useMemo, useReducer, useRef } from "react";
import { AppState } from "react-native";

import { shouldPoll } from "../appStatePoll";
import { UNKNOWN_PHONE_NETWORK } from "../linkHealth";
import { composerMachineState, composerMachineStateKey, machineFreshness, type ComposerMachineState, type MachineIssue } from "../machineFreshness";
import { useApp, useAppSelector, useAppSnapshot } from "../store";
import { FRESHNESS_TICK_MS } from "../useMachineFreshness";

type Store = ReturnType<typeof useApp>;

/** What the chat's composer says about the machine at `hostId` now (see composerMachineState). */
export function readComposerMachineState(
	app: Pick<Store, "hostStates" | "phoneNetwork" | "phoneOffline" | "linkHealth" | "getPrimaryLastSyncAt">,
	hostId: string | undefined,
	now: number,
): ComposerMachineState | null {
	const phoneOffline = app.phoneOffline || app.linkHealth === "phone-offline";
	const host = hostId ? app.hostStates.find((item) => item.hostId === hostId) : undefined;
	// Not one of the paired machines (a Cloud chat, or one still loading): only
	// the phone's own network can be said of it.
	if (!host) return phoneOffline ? composerMachineState({ machine: undefined, freshness: undefined, lastSyncAt: 0, phoneOffline, now }) : null;
	// The selected machine's snapshot trails its polls (see readFleetFreshness).
	const lastSyncAt = app.getPrimaryLastSyncAt(host.hostId) ?? host.lastSyncAt;
	return composerMachineState({
		machine: host.name,
		freshness: machineFreshness({ ...host, lastSyncAt }, app.phoneNetwork ?? UNKNOWN_PHONE_NETWORK, now),
		lastSyncAt,
		phoneOffline,
		now,
	});
}

/**
 * The chat composer's machine state, for `ChatComposer`'s `machineState`.
 *
 * Checks the clock every freshness tick but re-renders its caller only when the
 * state or its words change, as `useMachineFreshness` does: the chat screen is
 * large and its composer is memoised, so neither redraws on a timer. The value
 * keeps its identity until then.
 */
export function useComposerMachineState(hostId: string | undefined): ComposerMachineState | null {
	const getAppState = useAppSnapshot();
	const hostRef = useRef(hostId);
	hostRef.current = hostId;
	const [tick, recheck] = useReducer((n: number) => n + 1, 0);
	const clockRef = useRef<{ app: Store | null; hostId: string | undefined; tick: number; now: number }>({
		app: null,
		hostId,
		tick,
		now: Date.now(),
	});
	const current = useAppSelector(
		(app) => {
			if (clockRef.current.app !== app || clockRef.current.hostId !== hostId || clockRef.current.tick !== tick) {
				clockRef.current = { app, hostId, tick, now: Date.now() };
			}
			return readComposerMachineState(app, hostId, clockRef.current.now);
		},
		(a, b) => composerMachineStateKey(a) === composerMachineStateKey(b),
	);
	const key = composerMachineStateKey(current);
	const keyRef = useRef(key);
	keyRef.current = key;

	useEffect(() => {
		let id: ReturnType<typeof setInterval> | undefined;
		const check = () => {
			if (composerMachineStateKey(readComposerMachineState(getAppState(), hostRef.current, Date.now())) !== keyRef.current) recheck();
		};
		const start = () => { if (id === undefined) id = setInterval(check, FRESHNESS_TICK_MS); };
		const stop = () => { if (id !== undefined) clearInterval(id); id = undefined; };
		// Stopped in the background, on the same predicate as the poll.
		if (shouldPoll(AppState.currentState)) start();
		const sub = AppState.addEventListener("change", (state) => {
			if (shouldPoll(state)) { check(); start(); } else stop();
		});
		return () => { stop(); sub.remove(); };
	}, [getAppState]);

	// eslint-disable-next-line react-hooks/exhaustive-deps -- key covers the state and its words
	return useMemo(() => current, [key]);
}

/** `useMachineIssues` for the one machine a page is on, without following the rest of the store. */
export function useMachineIssue(hostId: string | undefined): MachineIssue | null {
	const kind = useComposerMachineState(hostId)?.kind;
	const machine = useAppSelector((app) => app.hostStates.find((host) => host.hostId === hostId)?.name.trim()) || "your machine";
	return useMemo(() => (kind ? { kind, machine } : null), [kind, machine]);
}
