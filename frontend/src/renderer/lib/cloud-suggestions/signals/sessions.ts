import { CLOUD_PROJECT_KIND, isOrchestratorSession, sessionAgentExited, sessionIsActive, type WorkspaceSession } from "../../../types/workspace";
import { movableLocalSessions } from "../sessions";
import type { SessionFact } from "../types";
import { defineSignal } from "./environment";

function startedAt(session: WorkspaceSession): number | undefined {
	const time = session.createdAt ? Date.parse(session.createdAt) : Number.NaN;
	return Number.isFinite(time) ? time : undefined;
}

/** A session as the engine sees it. A turn is in progress while the agent works or waits on a permission mid-turn. */
export function sessionFact(session: WorkspaceSession, projectId: string, movingSessionIds: ReadonlySet<string>): SessionFact {
	const state = session.activity?.state;
	return {
		id: session.id,
		projectId,
		kind: isOrchestratorSession(session) ? "orchestrator" : "worker",
		// Its agent is alive: not archived, not moved away, and not an exited
		// agent or an imported chat that has not started one.
		running: sessionIsActive(session) && !session.movedTo && !session.needsResume && !sessionAgentExited(session),
		turnInProgress: state === "active" || state === "blocked",
		startedAt: startedAt(session),
		inCloud: Boolean(session.cloud || session.movedTo),
		moving: Boolean(session.moveStarted) || movingSessionIds.has(session.id),
		remoteHost: Boolean(session.hostId),
	};
}

/**
 * The local daemon's sessions (cloud projects are left out: they already run
 * in the cloud), each local worker with the daemon's check of whether it can
 * run in the cloud. A check is read again when the worker's turn starts or
 * ends.
 */
export const sessionsSignal = defineSignal({
	id: "sessions",
	source: "daemon",
	freshnessMs: 0,
	read(env, { now }) {
		if (!env.workspaces) return undefined;
		const facts: SessionFact[] = [];
		for (const workspace of env.workspaces) {
			if (workspace.kind === CLOUD_PROJECT_KIND) continue;
			for (const session of workspace.sessions) {
				facts.push(sessionFact({ ...session, hostId: session.hostId ?? workspace.hostId }, workspace.id, env.movingSessionIds));
			}
		}
		const workers = movableLocalSessions(facts);
		if (!env.readFitness || workers.length === 0) return facts;
		return env.readFitness(workers.map((worker) => ({ id: worker.id, stamp: worker.turnInProgress ? "turn" : "idle" })), now)
			.then((fitness) => facts.map((fact) => (fitness.has(fact.id) ? { ...fact, fitness: fitness.get(fact.id) } : fact)));
	},
});
