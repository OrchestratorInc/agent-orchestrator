import type { CloudSuggestionRule } from "../types";
import { movableLocalSessions } from "../sessions";

export const PARALLEL_SESSIONS = "parallel_sessions";

/**
 * parallelSessionsMin or more local sessions run at once: offer, over the
 * session list, to move about half of them (the ones that can move) so they
 * keep working when the lid closes.
 */
export const parallelSessionsRule: CloudSuggestionRule = {
	id: PARALLEL_SESSIONS,
	signals: ["sessions", "runningLocalSessions"],
	priority: 30,
	surface: "session_list",
	evaluate({ config, signals }) {
		const running = signals.runningLocalSessions ?? 0;
		if (running < config.parallelSessionsMin) return null;
		// Workers only: an orchestrator stays with its project on this Mac.
		// Longest-running first, since they are the likeliest to outlast the lid.
		const movable = movableLocalSessions(signals.sessions ?? []).sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity));
		const count = Math.min(movable.length, Math.ceil(running / 2));
		if (count === 0) return null;
		return {
			ruleId: PARALLEL_SESSIONS,
			surface: "session_list",
			priority: 30,
			targetSessionIds: movable.slice(0, count).map((session) => session.id),
			reason: { runningSessions: running },
		};
	},
};
