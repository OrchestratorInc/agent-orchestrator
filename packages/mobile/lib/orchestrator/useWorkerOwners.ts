import { useCallback, useMemo } from "react";
import type { DashboardSession } from "../api";
import { useExperiment } from "../experiments/store";
import { sessionHostId } from "../hostedRows";
import { useOrchestratorModes } from "../orchestratorMode";
import { useAppSelector } from "../store";
import { ORCHESTRATOR_V2_EXPERIMENT } from "./useOrchestratorPresentation";
import { orchestratorSession, workerOwner, workerOwnerIndex, type WorkerOwner } from "./workerOwner";

const NO_OWNERS: ReadonlyMap<string, WorkerOwner> = new Map();

/** Every V2 orchestrator's session by machine; empty with the Orchestrator V2 experiment off. */
function useOrchestratorIndex(): ReadonlyMap<string, WorkerOwner> {
	const on = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	const orchestrators = useAppSelector((state) => state.allOrchestrators);
	const modeOf = useOrchestratorModes();
	return useMemo(() => (on ? workerOwnerIndex(orchestrators, modeOf) : NO_OWNERS), [on, orchestrators, modeOf]);
}

/** Looks up the V2 orchestrator that started a worker. */
export function useWorkerOwners(fallbackHostId: string | null | undefined): (session: DashboardSession) => WorkerOwner | undefined {
	const index = useOrchestratorIndex();
	return useCallback((session: DashboardSession) => workerOwner(index, session, sessionHostId(session) ?? fallbackHostId ?? undefined), [index, fallbackHostId]);
}

/** Looks up the V2 orchestrator whose own session this is, as a notification names it. */
export function useOrchestratorSessions(): (hostId: string, sessionId: string | undefined) => WorkerOwner | undefined {
	const index = useOrchestratorIndex();
	return useCallback((hostId: string, sessionId: string | undefined) => orchestratorSession(index, hostId, sessionId), [index]);
}
