import type { components } from "../../api/schema";
import { apiErrorCode } from "./api-client";
import { apiErrorException } from "./api-error-exception";
import type { CloudCpClient } from "./cloud-cp";
import type { clientForSessionHost } from "./host-clients";

export const CLOUD_ORCHESTRATOR_MOVE_FEATURE = "orchestrator.move";

export type OrchestratorState = components["schemas"]["OrchestratorState"];

export interface OrchestratorStatePlace {
	read: () => Promise<OrchestratorState>;
	write: (state: OrchestratorState) => Promise<OrchestratorState>;
	switchToV2?: () => Promise<unknown>;
}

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

export function cloudOrchestratorState(cloud: Pick<CloudCpClient, "getOrchestratorState" | "putOrchestratorState" | "setOrchestratorMode">, orgId: string, projectId: string): OrchestratorStatePlace {
	return {
		read: () => cloud.getOrchestratorState(orgId, projectId) as Promise<OrchestratorState>,
		write: (state) => cloud.putOrchestratorState(orgId, projectId, state as Parameters<CloudCpClient["putOrchestratorState"]>[2]) as Promise<OrchestratorState>,
		switchToV2: () => cloud.setOrchestratorMode(orgId, projectId, "v2"),
	};
}

function movingState(from: OrchestratorStatePlace): Promise<OrchestratorState | undefined> {
	return from.read().catch((error: unknown) => {
		if (stateCode(error) === "ORCHESTRATOR_V2_REQUIRED") return undefined;
		throw error;
	});
}

export async function checkOrchestratorState(from: OrchestratorStatePlace, to: OrchestratorStatePlace): Promise<void> {
	const moving = await movingState(from);
	await to.read().catch((error: unknown) => {
		if ((moving && !to.switchToV2) || stateCode(error) !== "ORCHESTRATOR_V2_REQUIRED") throw error;
	});
}

export async function carryOrchestratorState(from: OrchestratorStatePlace, to: OrchestratorStatePlace): Promise<CarriedOrchestrator | undefined> {
	const moving = await movingState(from);
	if (!moving) return undefined;
	const before = await to.read().catch(async (error: unknown) => {
		if (!to.switchToV2 || stateCode(error) !== "ORCHESTRATOR_V2_REQUIRED") throw error;
		await to.switchToV2();
		return to.read();
	});
	const written = await to.write({
		routines: together(moving.routines, before.routines, (routine) => [routine.name, routine.schedule, routine.instruction]),
		followUps: together(moving.followUps, before.followUps, (followUp) => [followUp.instruction, followUp.pr ? [followUp.pr, followUp.match] : Date.parse(followUp.createdAt)]),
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
