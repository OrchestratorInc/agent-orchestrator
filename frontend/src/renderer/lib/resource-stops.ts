// Local agents that stopped because this computer ran out of disk space or
// memory, as the daemon judged it. Remote hosts keep theirs to their own app.

import type { QueryClient } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { apiClient } from "./api-client";

export type ResourceStopCause = "out_of_disk" | "out_of_memory";

export interface ResourceStop {
	sessionId: string;
	projectId?: string;
	/** The session's name when it stopped. */
	name?: string;
	cause: ResourceStopCause;
	stoppedAt: string;
}

export interface ResourceStops {
	stops: ResourceStop[];
	/** The disk with the least room among those local agents use. */
	disk?: { freeBytes: number; totalBytes: number };
	/** False from a daemon that predates the route. */
	supported: boolean;
}

const POLL_MS = 10_000;
const UNSUPPORTED_POLL_MS = 5 * 60_000;
/** How old an answer may be when opening a session decides whether to start its agent again. */
const FRESH_MS = 2_000;

export const resourceStopsQueryKey = ["resource-stops"] as const;

export async function fetchResourceStops(): Promise<ResourceStops> {
	const { data, response } = await apiClient.GET("/api/v1/desktop/resource-stops");
	if (data) return { stops: data.stops ?? [], ...(data.disk ? { disk: data.disk } : {}), supported: true };
	if (response?.status === 404 || response?.status === 501) return { stops: [], supported: false };
	throw new AoError("RESOURCE_STOPS_FAILED", "Could not read which agents ran out of disk space or memory");
}

export const resourceStopsQueryOptions = {
	queryKey: resourceStopsQueryKey,
	queryFn: fetchResourceStops,
	refetchInterval: (query: { state: { data?: ResourceStops } }) => (query.state.data?.supported === false ? UNSUPPORTED_POLL_MS : POLL_MS),
	retry: false,
	staleTime: FRESH_MS,
};

/**
 * Whether this session's agent stopped for lack of disk space or memory: starting it again is then the person's call,
 * and so it is when the daemon could not say. A daemon that predates the notice never stops a resume.
 */
export async function stoppedForResource(queryClient: QueryClient, sessionId: string): Promise<boolean> {
	try {
		const { stops } = await queryClient.fetchQuery({ queryKey: resourceStopsQueryKey, queryFn: fetchResourceStops, retry: false, staleTime: FRESH_MS });
		return stops.some((stop) => stop.sessionId === sessionId);
	} catch {
		return true;
	}
}

/** Closes the notice of these sessions, here at once and in the daemon; one that could not be closed there comes back. */
export async function dismissResourceStops(queryClient: QueryClient, sessionIds: readonly string[]): Promise<void> {
	await queryClient.cancelQueries({ queryKey: resourceStopsQueryKey });
	const gone = new Set(sessionIds);
	queryClient.setQueryData<ResourceStops>(resourceStopsQueryKey, (current) => (current ? { ...current, stops: current.stops.filter((stop) => !gone.has(stop.sessionId)) } : current));
	await Promise.allSettled(sessionIds.map((sessionId) => apiClient.DELETE("/api/v1/desktop/resource-stops/{sessionId}", { params: { path: { sessionId } } })));
	void queryClient.invalidateQueries({ queryKey: resourceStopsQueryKey });
}

export interface ResourceStopGroup {
	cause: ResourceStopCause;
	stops: ResourceStop[];
}

/** One group per cause, so agents that stopped together share a notice. */
export function groupResourceStops(stops: readonly ResourceStop[]): ResourceStopGroup[] {
	const groups = new Map<ResourceStopCause, ResourceStop[]>();
	for (const stop of stops) groups.set(stop.cause, [...(groups.get(stop.cause) ?? []), stop]);
	return [...groups].map(([cause, list]) => ({ cause, stops: list }));
}

/** Whether a session's own view shows this group: one of its agents, or the orchestrator that waits for one. */
export function groupShownInSession(group: ResourceStopGroup, session: { id: string; workspaceId: string; orchestrator: boolean }): boolean {
	return group.stops.some((stop) => stop.sessionId === session.id || (session.orchestrator && stop.projectId === session.workspaceId));
}
