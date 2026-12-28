import type { WorkerBurst } from "../types";
import { movableLocalSessions } from "../sessions";
import { defineSignal } from "./environment";

/** Workers started this recently count as one plan. */
export const BURST_WINDOW_MS = 15 * 60_000;

/**
 * Workers each local orchestrator started within the last BURST_WINDOW_MS.
 * The daemon does not say which orchestrator spawned a worker, and a project
 * has one orchestrator, so a burst is the project's recent workers.
 */
export const workerBurstsSignal = defineSignal({
	id: "workerBursts",
	source: "derived",
	freshnessMs: 0,
	read(_env, { now, signals }) {
		const sessions = signals.sessions;
		if (!sessions) return undefined;
		const recent = movableLocalSessions(sessions).filter((session) => session.startedAt !== undefined && now - session.startedAt <= BURST_WINDOW_MS);
		const bursts: WorkerBurst[] = [];
		for (const orchestrator of sessions) {
			if (orchestrator.kind !== "orchestrator" || !orchestrator.running || orchestrator.remoteHost || orchestrator.inCloud) continue;
			const workerIds = recent
				.filter((session) => session.projectId === orchestrator.projectId)
				.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
				.map((session) => session.id);
			if (workerIds.length > 0) bursts.push({ orchestratorId: orchestrator.id, projectId: orchestrator.projectId, workerIds });
		}
		return bursts;
	},
});
