import { movableLocalSessions } from "../sessions";
import { defineSignal } from "./environment";

/**
 * Workers running on this Mac. Orchestrators are left out: every project has
 * one, mostly idle, and they never move, so counting them would nag people
 * with several projects open.
 */
export const runningLocalSessionsSignal = defineSignal({
	id: "runningLocalSessions",
	source: "derived",
	freshnessMs: 0,
	read: (_env, { signals }) => (signals.sessions ? movableLocalSessions(signals.sessions).length : undefined),
});
