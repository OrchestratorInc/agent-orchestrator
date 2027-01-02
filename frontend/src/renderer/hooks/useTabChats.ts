import { useCallback, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForSessionHost } from "../lib/host-clients";
import type { WorkspaceSession } from "../types/workspace";
import { subagentSessionsQueryOptions } from "./useSubagentSessions";
import { toWorkspaceSession } from "./useWorkspaceQuery";

type SessionView = components["schemas"]["ControllersSessionView"];
type Harness = NonNullable<components["schemas"]["SpawnSessionRequest"]["harness"]>;

const NO_CHATS: WorkspaceSession[] = [];

/** The chats the user opened in tabs beside `parent`, oldest first, or undefined until they are first read. */
export function useTabChats(parent: WorkspaceSession | undefined, hostId: string | undefined, enabled: boolean) {
	const queryClient = useQueryClient();
	const parentSessionId = parent?.id;
	const { data } = useQuery({ ...subagentSessionsQueryOptions(parentSessionId, hostId), enabled: enabled && Boolean(parentSessionId) });
	const [closing, setClosing] = useState<ReadonlySet<string>>(new Set());
	const projectId = parent?.workspaceId ?? "";
	const projectName = parent?.workspaceName ?? "";
	const chats = useMemo(() => {
		if (!enabled) return NO_CHATS;
		return data
			?.filter((session) => session.startedByUser && !session.isTerminated && !closing.has(session.id))
			.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
			.map((session): WorkspaceSession => ({ ...toWorkspaceSession(session, { id: projectId, name: projectName }), hostId }));
	}, [closing, data, enabled, hostId, projectId, projectName]);

	const open = useCallback(async (agent: { id: string; label: string }): Promise<string> => {
		const { queryKey } = subagentSessionsQueryOptions(parentSessionId, hostId);
		const { data: created, error } = await clientForSessionHost(hostId).POST("/api/v1/sessions", {
			body: { kind: "subagent", parentSessionId, harness: agent.id as Harness, displayName: agent.label, mode: "chat" },
		});
		if (!created) throw apiErrorException(error);
		// A read that began before the chat existed would drop its tab again.
		await queryClient.cancelQueries({ queryKey });
		queryClient.setQueryData<SessionView[]>(queryKey, (current = []) =>
			current.some((session) => session.id === created.session.id) ? current : [...current, created.session]);
		void queryClient.invalidateQueries({ queryKey });
		return created.session.id;
	}, [hostId, parentSessionId, queryClient]);

	const close = useCallback(async (id: string): Promise<void> => {
		setClosing((current) => new Set(current).add(id));
		try {
			const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/kill", { params: { path: { sessionId: id } } });
			if (error) throw apiErrorException(error);
		} catch (error) {
			setClosing((current) => new Set([...current].filter((candidate) => candidate !== id)));
			throw error;
		}
	}, [hostId]);

	return { chats, open, close };
}
