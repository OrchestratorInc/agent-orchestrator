import type { CloudSuggestionRule, SessionFact } from "../types";
import { movableLocalSessions } from "../sessions";

export const PARALLEL_SESSIONS = "parallel_sessions";

/** The most workers one click on the banner moves. */
export const PARALLEL_SESSIONS_MAX_MOVE = 3;

const FITNESS_RANK = { ok: 0, warn: 1, unknown: 2, block: 3 } as const;

/**
 * Workers that can run in the cloud first, and of those the least tied to
 * this computer: the fewest places outside their worktree, then the newest,
 * which have built up the least here.
 */
export function fitFirst(a: SessionFact, b: SessionFact): number {
	return FITNESS_RANK[a.fitness?.verdict ?? "unknown"] - FITNESS_RANK[b.fitness?.verdict ?? "unknown"]
		|| (a.fitness?.touches ?? 0) - (b.fitness?.touches ?? 0)
		|| (b.startedAt ?? 0) - (a.startedAt ?? 0);
}

/**
 * parallelSessionsMin or more local sessions run at once: offer, over the
 * session list, to move about half of them, at most PARALLEL_SESSIONS_MAX_MOVE,
 * so they keep working when the lid closes. The gates then drop any that
 * needs this computer.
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
		const movable = movableLocalSessions(signals.sessions ?? []).sort(fitFirst);
		const count = Math.min(movable.length, Math.ceil(running / 2), PARALLEL_SESSIONS_MAX_MOVE);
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
