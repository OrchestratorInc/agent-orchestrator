// The V2 orchestrator that started a worker, for the board's "by {name}".
import type { DashboardSession, OrchestratorLink } from "../api";
import type { OrchestratorMode } from "../orchestratorMode";
import { orchestratorPresentation } from "./identity";

export type WorkerOwner = { name: string; look: string };

type Orchestrator = OrchestratorLink & { hostId: string };

const keyOf = (hostId: string, sessionId: string) => `${hostId}\n${sessionId}`;

/**
 * Each V2 orchestrator's session on each machine, by host and session id. A
 * worker it started names it as its parent session; one started by the user or
 * on a V1 machine has no owner.
 */
export function workerOwnerIndex(orchestrators: readonly Orchestrator[], modeOf: (hostId: string) => OrchestratorMode): ReadonlyMap<string, WorkerOwner> {
	const index = new Map<string, WorkerOwner>();
	for (const orchestrator of orchestrators) {
		const shown = orchestratorPresentation(modeOf(orchestrator.hostId), orchestrator.projectName, orchestrator.identity);
		if (shown.kind === "orchestrator") index.set(keyOf(orchestrator.hostId, orchestrator.id), { name: shown.name, look: shown.look });
	}
	return index;
}

/** The orchestrator that started this worker, on its own machine. */
export function workerOwner(index: ReadonlyMap<string, WorkerOwner>, session: DashboardSession, hostId: string | undefined): WorkerOwner | undefined {
	if (!session.parentSessionId || !hostId) return undefined;
	return index.get(keyOf(hostId, session.parentSessionId));
}

/** The V2 orchestrator whose own session this is. */
export function orchestratorSession(index: ReadonlyMap<string, WorkerOwner>, hostId: string, sessionId: string | undefined): WorkerOwner | undefined {
	return sessionId ? index.get(keyOf(hostId, sessionId)) : undefined;
}
