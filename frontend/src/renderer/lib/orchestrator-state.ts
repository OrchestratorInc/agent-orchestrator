import type { components } from "../../api/schema";
import { apiErrorCode } from "./api-client";
import { apiErrorException } from "./api-error-exception";
import type { CloudCpClient } from "./cloud-cp";
import type { clientForSessionHost } from "./host-clients";

/** Orchestrator Cloud takes an orchestrator with its routines, reminders and settings, and gives them back. */
export const CLOUD_ORCHESTRATOR_MOVE_FEATURE = "orchestrator.move";

export type OrchestratorState = components["schemas"]["OrchestratorState"];

/** One side's copy of a project's orchestrator state. */
export interface OrchestratorStatePlace {
	read: () => Promise<OrchestratorState>;
	write: (state: OrchestratorState) => Promise<OrchestratorState>;
}

/** Puts back what the destination had, and says how many reminders stay behind. */
export interface CarriedOrchestrator {
	undo: () => Promise<void>;
	leftOut: number;
}

export function localOrchestratorState(daemon: ReturnType<typeof clientForSessionHost>, projectId: string): OrchestratorStatePlace {
	const path = { params: { path: { id: projectId } } };
	return {
		read: async () => {
			const { data, error } = await daemon.GET("/api/v1/projects/{id}/orchestrator/state", path);
			if (error || !data) throw apiErrorException(error, "Could not read the orchestrator's routines and settings");
			return data;
		},
		write: async (state) => {
			const { data, error } = await daemon.PUT("/api/v1/projects/{id}/orchestrator/state", { ...path, body: state });
			if (error || !data) throw apiErrorException(error, "Could not save the orchestrator's routines and settings");
			return data;
		},
	};
}

export function cloudOrchestratorState(cloud: Pick<CloudCpClient, "getOrchestratorState" | "putOrchestratorState">, orgId: string, projectId: string): OrchestratorStatePlace {
	return {
		read: () => cloud.getOrchestratorState(orgId, projectId) as Promise<OrchestratorState>,
		write: (state) => cloud.putOrchestratorState(orgId, projectId, state as Parameters<CloudCpClient["putOrchestratorState"]>[2]) as Promise<OrchestratorState>,
	};
}

/** What the source would send, undefined when it keeps no such state. */
function movingState(from: OrchestratorStatePlace): Promise<OrchestratorState | undefined> {
	return from.read().catch((error: unknown) => {
		if (stateCode(error) === "ORCHESTRATOR_V2_REQUIRED") return undefined;
		throw error;
	});
}

/** Throws the destination's refusal of this orchestrator, before anything stops. */
export async function checkOrchestratorState(from: OrchestratorStatePlace, to: OrchestratorStatePlace): Promise<void> {
	const moving = await movingState(from);
	await to.read().catch((error: unknown) => {
		if (moving || stateCode(error) !== "ORCHESTRATOR_V2_REQUIRED") throw error;
	});
}

/**
 * Gives the destination the orchestrator's routines, reminders and settings
 * before the orchestrator starts there. Routines and reminders the destination
 * already had stay. Undefined when the source keeps no such state.
 */
export async function carryOrchestratorState(from: OrchestratorStatePlace, to: OrchestratorStatePlace): Promise<CarriedOrchestrator | undefined> {
	const moving = await movingState(from);
	if (!moving) return undefined;
	const before = await to.read();
	const written = await to.write({
		routines: together(moving.routines, before.routines, (routine) => [routine.name, routine.schedule, routine.instruction]),
		followUps: together(moving.followUps, before.followUps, (followUp) => [followUp.instruction, Date.parse(followUp.createdAt)]),
		settings: moving.settings,
		leftOut: [],
	});
	return {
		undo: async () => void (await to.write({ ...before, leftOut: [] })),
		leftOut: (moving.leftOut ?? []).length + (written.leftOut ?? []).length,
	};
}

function together<T>(moving: T[], there: T[], identity: (item: T) => unknown[]): T[] {
	const key = (item: T) => JSON.stringify(identity(item));
	const taken = new Set(moving.map(key));
	return [...moving, ...there.filter((item) => !taken.has(key(item)))];
}

function stateCode(error: unknown): string | undefined {
	return apiErrorCode(error) ?? (error instanceof Error ? apiErrorCode(error.cause) : undefined);
}
