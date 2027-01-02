import { queryOptions, useQuery } from "@tanstack/react-query";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForSessionHost } from "../lib/host-clients";
import type { DaemonMove } from "../lib/host-move";
import { LOCAL_HOST } from "../lib/hosts";
import type { WorkspaceSession } from "../types/workspace";

export const hostMoveKey = (session: { hostId?: string; id: string } | undefined) => ["host-move", session?.hostId ?? LOCAL_HOST, session?.id] as const;

export const hostMoveRunning = (move: DaemonMove | null | undefined): move is DaemonMove => move?.state === "waiting" || move?.state === "moving";

/** The move the session's own computer runs for it, whoever started it: an agent, the CLI or an app. */
export function useHostMove(session: WorkspaceSession | undefined, { poll = false } = {}) {
	return useQuery({
		queryKey: hostMoveKey(session),
		enabled: Boolean(session) && !session?.cloud,
		refetchInterval: poll ? 3000 : false,
		queryFn: async () => {
			const res = await clientForSessionHost(session?.hostId).GET("/api/v1/sessions/{sessionId}/move", { params: { path: { sessionId: session?.id ?? "" } } });
			return res.data?.move ?? null;
		},
	});
}

export const machineIdQueryOptions = queryOptions({
	queryKey: ["machine-id"],
	staleTime: Infinity,
	queryFn: async () => {
		const res = await apiClient.GET("/api/v1/identity");
		if (!res.data) throw apiErrorException(res.error, "Could not read this computer's ID");
		return res.data.hostId;
	},
});

/** This computer's machine ID, which is how another computer records it. */
export function useMachineId(enabled: boolean): string | undefined {
	return useQuery({ ...machineIdQueryOptions, enabled }).data;
}
