import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForSessionHost } from "../lib/host-clients";
import { LOCAL_HOST } from "../lib/hosts";
import { moveKey, useMoveStore } from "../lib/move-runner";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import type { WorkspaceSession } from "../types/workspace";
import { hostMoveRunning, useHostMove, useMachineId } from "./useHostMove";
import { useMoveSession } from "./useMoveSession";
import { useRemoteWorkspaces, useWorkspaceQuery } from "./useWorkspaceQuery";

const transferStateKey = (session: WorkspaceSession | undefined) =>
	["session-moved-to", session?.hostId ?? LOCAL_HOST, session?.id, Boolean(session?.isTerminated)] as const;

/** The session's finished or unfinished move, read only for sessions that are stopped. */
export function useTransferState(session: WorkspaceSession | undefined) {
	return useQuery({
		queryKey: transferStateKey(session),
		enabled: Boolean(session?.id) && !session?.cloud,
		staleTime: Infinity,
		queryFn: async () => {
			const res = await clientForSessionHost(session?.hostId).GET("/api/v1/sessions/{sessionId}/transfer", {
				params: { path: { sessionId: session?.id ?? "" } },
			});
			if (!res.data) throw apiErrorException(res.error, "Could not read the move status");
			return res.data;
		},
	});
}

/**
 * Where a session moved to another computer, if it did, and how to open it
 * there. open is absent when that computer is not connected.
 */
export function useSessionMovedTo(session: WorkspaceSession | undefined) {
	const navigate = useNavigate();
	const local = useWorkspaceQuery().data ?? [];
	const remote = useRemoteWorkspaces().data ?? [];
	const movedTo = useTransferState(session).data?.movedTo;
	const machineId = useMachineId(Boolean(movedTo));
	if (!movedTo) return undefined;
	const here = movedTo.hostId === machineId;
	const workspaces = here ? local : remote.filter((workspace) => workspace.hostId === movedTo.hostId);
	const project = workspaces.find((workspace) => workspace.sessions.some((each) => each.id === movedTo.sessionId));
	const open = project ? () => void navigate(sessionNavigateTarget(project.id, movedTo.sessionId, here ? LOCAL_HOST : movedTo.hostId)) : undefined;
	return { ...movedTo, open };
}

/**
 * A move that was prepared but not finished, which keeps the session from
 * resuming here. finish runs it again to the same computer, absent while that
 * computer is not connected; keepHere drops the move and resumes the agent.
 */
export function usePendingMove(session: WorkspaceSession | undefined) {
	const queryClient = useQueryClient();
	const pending = useTransferState(session).data?.pending;
	// Only an unfinished move needs the other computers' projects.
	const options = { enabled: Boolean(pending), subscribed: Boolean(pending) };
	const local = useWorkspaceQuery({ ...options, includeCloud: false }).data ?? [];
	const remoteQuery = useRemoteWorkspaces(options);
	const machineId = useMachineId(Boolean(pending));
	const move = useMoveSession(session);
	const [keeping, setKeeping] = useState(false);
	const cancelling = useRef(false);
	// The banner already shows this session's move, with its own way to finish it.
	const inBanner = useMoveStore((store) => Boolean(session && store.moves[moveKey(session.hostId, session.id)]));
	// A move that is still running is not one that didn't finish.
	const running = useHostMove(pending ? session : undefined);
	if (!pending || !session || session.isTerminated || inBanner || running.isPending || hostMoveRunning(running.data)) return undefined;
	// The recorded project, even when a new move would now go to another one.
	const here = machineId === pending.hostId;
	const projects = here ? local : (remoteQuery.data ?? []).filter((workspace) => workspace.hostId === pending.hostId && !remoteQuery.failedHostIds.includes(pending.hostId));
	const target = projects.some((each) => each.id === pending.projectId)
		? { hostId: here ? LOCAL_HOST : pending.hostId, label: pending.label, projectId: pending.projectId }
		: undefined;
	return {
		label: pending.label,
		keeping: keeping || (!target && !machineId),
		finish: !keeping && target && move ? () => {
			if (!cancelling.current) move.start(target);
		} : undefined,
		keepHere: async () => {
			if (cancelling.current || (!target && !machineId) || useMoveStore.getState().moves[moveKey(session.hostId, session.id)]) return;
			cancelling.current = true;
			setKeeping(true);
			try {
				await move?.keepHere(pending.transferId, target ?? {
					hostId: machineId === pending.hostId ? LOCAL_HOST : pending.hostId,
					label: pending.label,
					projectId: pending.projectId,
				});
			} finally {
				cancelling.current = false;
				setKeeping(false);
				void queryClient.invalidateQueries({ queryKey: ["session-moved-to"] });
			}
		},
	};
}
