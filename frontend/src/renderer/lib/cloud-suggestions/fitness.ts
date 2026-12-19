// Whether each local worker can run in Orchestrator Cloud without this
// computer, as the daemon checks it. One batched read per engine cycle at
// most, of the workers with no current check: none yet, a turn started or
// ended since, or older than FITNESS_TTL_MS. It has no timer of its own.

import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { apiClient } from "../api-client";
import type { FitnessQuery } from "./signals/environment";
import type { FitnessVerdict, SessionFitness } from "./types";

export const FITNESS_TTL_MS = 5 * 60_000;
/** A check that could not be read is tried again after this long. */
export const FITNESS_RETRY_MS = 60_000;
export const FITNESS_BATCH_MAX = 100;

const VERDICTS: ReadonlySet<string> = new Set<FitnessVerdict>(["ok", "warn", "block", "unknown"]);

/** The daemon's checks for these sessions; one it did not answer for is left out. */
export async function fetchFitness(ids: readonly string[]): Promise<Map<string, SessionFitness>> {
	const { data } = await apiClient.POST("/api/v1/sessions/move/fitness", { body: { sessionIds: [...ids] } });
	if (!data) throw new AoError("CLOUD_SUGGESTION_FITNESS_FAILED", "Could not check what the sessions need from this computer");
	const out = new Map<string, SessionFitness>();
	for (const entry of data.sessions ?? []) {
		const verdict = entry.fitness?.verdict;
		if (!entry.sessionId || !verdict || !VERDICTS.has(verdict)) continue;
		out.set(entry.sessionId, { verdict, touches: Math.max(0, entry.fitness.touches ?? 0), findings: entry.fitness.findings ?? [] });
	}
	return out;
}

interface Entry {
	/** Undefined when the read failed. */
	fitness?: SessionFitness;
	stamp: string;
	readAt: number;
}

export type FitnessReader = (workers: readonly FitnessQuery[], now: number) => Promise<Map<string, SessionFitness>>;

/** A reader that keeps each worker's check and fetches, in one request, only the ones that are not current. */
export function createFitnessReader(read: (ids: readonly string[]) => Promise<Map<string, SessionFitness>> = fetchFitness): FitnessReader {
	const cache = new Map<string, Entry>();
	return async (workers, now) => {
		const current = (worker: FitnessQuery) => {
			const entry = cache.get(worker.id);
			if (!entry || entry.stamp !== worker.stamp) return false;
			return now - entry.readAt < (entry.fitness ? FITNESS_TTL_MS : FITNESS_RETRY_MS);
		};
		const stale = workers.filter((worker) => !current(worker));
		for (let start = 0; start < stale.length; start += FITNESS_BATCH_MAX) {
			const batch = stale.slice(start, start + FITNESS_BATCH_MAX);
			let checked: Map<string, SessionFitness> | undefined;
			try {
				checked = await read(batch.map((worker) => worker.id));
			} catch {
				// Unchecked counts as unknown, which no suggestion moves.
			}
			for (const worker of batch) cache.set(worker.id, { fitness: checked?.get(worker.id), stamp: worker.stamp, readAt: now });
		}
		const wanted = new Set(workers.map((worker) => worker.id));
		for (const id of [...cache.keys()]) if (!wanted.has(id)) cache.delete(id);
		const out = new Map<string, SessionFitness>();
		for (const worker of workers) {
			const fitness = cache.get(worker.id)?.fitness;
			if (fitness) out.set(worker.id, fitness);
		}
		return out;
	};
}
