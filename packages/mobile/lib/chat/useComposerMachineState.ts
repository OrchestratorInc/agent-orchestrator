import { useEffect, useReducer } from "react";
import { AppState } from "react-native";

import { shouldPoll } from "../appStatePoll";
import { UNKNOWN_PHONE_NETWORK } from "../linkHealth";
import { composerMachineState, composerMachineStateKey, machineFreshness, type ComposerMachineState } from "../machineFreshness";
import { type useApp, useAppSelector, useAppSnapshot } from "../store";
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
	const current = useAppSelector(
		(app) => readComposerMachineState(app, hostId, Date.now()),
		(a, b) => composerMachineStateKey(a) === composerMachineStateKey(b),
	);
	const [, recheck] = useReducer((n: number) => n + 1, 0);
	const key = composerMachineStateKey(current);

	useEffect(() => {
		let id: ReturnType<typeof setInterval> | undefined;
		const check = () => {
			if (composerMachineStateKey(readComposerMachineState(getAppState(), hostId, Date.now())) !== key) recheck();
		};
		const start = () => { if (id === undefined) id = setInterval(check, FRESHNESS_TICK_MS); };
		const stop = () => { if (id !== undefined) clearInterval(id); id = undefined; };
		// Stopped in the background, on the same predicate as the poll.
		if (shouldPoll(AppState.currentState)) start();
		const sub = AppState.addEventListener("change", (state) => {
			if (shouldPoll(state)) { check(); start(); } else stop();
		});
		return () => { stop(); sub.remove(); };
	}, [getAppState, hostId, key]);

	return current;
}
