import { defineSignal } from "./environment";

/** The user's switch, from the app's settings. */
export const userEnabledSignal = defineSignal({
	id: "userEnabled",
	source: "storage",
	freshnessMs: 0,
	read: (env) => env.userEnabled,
});

/** Whether a remote host is in view: suggestions are about this Mac only. */
export const remoteHostSignal = defineSignal({
	id: "remoteHost",
	source: "renderer",
	freshnessMs: 0,
	read: (env) => env.remoteHostInView,
});

/** `ao cloud suggest` requests waiting for the app (daemon). */
export const agentRequestsSignal = defineSignal({
	id: "agentRequests",
	source: "daemon",
	freshnessMs: 0,
	read: (env) => [...env.agentRequests],
});

/** Snoozes, per-session counts and open suggestions, kept per user in the app's settings storage. */
export const historySignal = defineSignal({
	id: "history",
	source: "storage",
	freshnessMs: 0,
	read: (env) => env.history,
});
