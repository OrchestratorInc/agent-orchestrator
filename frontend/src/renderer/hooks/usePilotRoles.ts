import { useQuery } from "@tanstack/react-query";
import { aoBridge } from "../lib/bridge";
import { isOrchestratorSession, type WorkspaceSession } from "../types/workspace";

/** Roles from the task system (`aoteam/store.py`, `DEFAULT_ROLES`). */
export type PilotRole = "planner" | "orchestrator" | "chief" | "worker" | "thread";
/** The queue's name for a machine. */
export type PilotQueueHost = "pc" | "the-closet";

export type PilotRoleAgent = { id: string; tier: string; role: string; provider: string; host: string; session: string | null; revision: number };
export type PilotRoleRequest = {
	id: string; agent: string; role: string; requester: string; reason: string; state: string;
	created_at: string; decided_by: string | null; decided_at: string | null;
};
export type PilotRolePreset = { host: string; session: string | null; role: string };
/** The result of the queue's `roles` action (`ao task role list --json`). */
export type PilotQueueRoles = { actor: string; agents: PilotRoleAgent[]; requests: PilotRoleRequest[]; presets: PilotRolePreset[] };

/** Task system roles of the chats of one project, by `pilotRoleKey`. */
export type PilotRoleMap = ReadonlyMap<string, string>;

const EMPTY: PilotRoleMap = new Map();

/** The pilot keeps local chats without a host ID. Every remote chat is on the-closet. */
export function pilotQueueHost(host?: string): PilotQueueHost {
	return host ? "the-closet" : "pc";
}

export function pilotRoleKey(host: string, session: string): string {
	return host + "\n" + session;
}

/** A queue agent wins over a preset for the same chat. */
export function buildPilotRoleMap(roles: PilotQueueRoles | undefined): PilotRoleMap {
	if (!roles) return EMPTY;
	const map = new Map<string, string>();
	for (const preset of roles.presets ?? []) {
		if (preset.session && preset.role) map.set(pilotRoleKey(preset.host, preset.session), preset.role);
	}
	for (const agent of roles.agents ?? []) {
		if (agent.session && agent.role) map.set(pilotRoleKey(agent.host, agent.session), agent.role);
	}
	return map;
}

/**
 * The role of a chat: the task system role, or the session kind when the
 * task system has no role for it.
 */
export function pilotRole(map: PilotRoleMap, session: Pick<WorkspaceSession, "id" | "kind">, host?: string): string {
	return map.get(pilotRoleKey(pilotQueueHost(host), session.id)) ?? (isOrchestratorSession(session) ? "orchestrator" : "worker");
}

export function pilotRoleLabel(role: string): string {
	return role ? role[0].toUpperCase() + role.slice(1) : "Other";
}

type RolesReader = (project: string) => Promise<PilotQueueRoles>;

/** Task T-9 adds `queueRoles` to the bridge. Until then, every chat uses its session kind. */
function rolesReader(): RolesReader | undefined {
	const read = (aoBridge.remotes as { queueRoles?: RolesReader }).queueRoles;
	return typeof read === "function" ? read : undefined;
}

/** The task system roles of the chats in one shared project. */
export function usePilotRoles(project: string): PilotRoleMap {
	const read = rolesReader();
	const { data } = useQuery({
		queryKey: ["pilot-roles", project],
		queryFn: () => read!(project),
		enabled: !!read,
		refetchInterval: 30000,
		retry: false,
		select: buildPilotRoleMap,
	});
	return data ?? EMPTY;
}
