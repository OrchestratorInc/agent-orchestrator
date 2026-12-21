import { useCallback, useMemo } from "react";
import type { DashboardSession } from "../api";
import { useExperiment } from "../experiments/store";
import { sessionHostId } from "../hostedRows";
import { useOrchestratorModes } from "../orchestratorMode";
import { useAppSelector } from "../store";
import { ORCHESTRATOR_V2_EXPERIMENT } from "./useOrchestratorPresentation";
import { workerOwner, workerOwnerIndex, type WorkerOwner } from "./workerOwner";

const NO_OWNERS: ReadonlyMap<string, WorkerOwner> = new Map();

/** Looks up the V2 orchestrator that started a worker; nothing with the Orchestrator V2 experiment off. */
export function useWorkerOwners(fallbackHostId: string | null | undefined): (session: DashboardSession) => WorkerOwner | undefined {
	const on = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	const orchestrators = useAppSelector((state) => state.allOrchestrators);
	const modeOf = useOrchestratorModes();
	const index = useMemo(() => (on ? workerOwnerIndex(orchestrators, modeOf) : NO_OWNERS), [on, orchestrators, modeOf]);
	return useCallback((session: DashboardSession) => workerOwner(index, session, sessionHostId(session) ?? fallbackHostId ?? undefined), [index, fallbackHostId]);
}
