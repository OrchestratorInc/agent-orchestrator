import type { SessionFact } from "./types";

/**
 * Local workers that the Move to Orchestrator Cloud flow accepts: running,
 * on this Mac (not a remote host's), not already in or on the way to cloud.
 * Orchestrators never move; they stay with their project.
 */
export function movableLocalSessions(sessions: readonly SessionFact[]): SessionFact[] {
	return sessions.filter((session) => session.kind === "worker" && session.running && !session.inCloud && !session.moving && !session.remoteHost);
}

/** Minutes a session has run, or undefined when its start is unknown. */
export function runMinutes(session: Pick<SessionFact, "startedAt">, now: number): number | undefined {
	if (session.startedAt === undefined) return undefined;
	return Math.max(0, Math.floor((now - session.startedAt) / 60_000));
}
