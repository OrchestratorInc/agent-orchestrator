import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { cachedSessionPRSummaries } from "../hooks/useSessionScmSummary";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { sessionUiKey } from "./hosts";
import { useNavigateToSession } from "./navigate-to-session";
import { prCommentAnchor, sessionPRLookup } from "./pr-display";
import { openPR } from "./pr-tabs";

// A worker in a bot’s panel opens there. Other local sessions open in their own sidebar.
export function usePullRequestLinkOpen(session: WorkspaceSession, hostId?: string, panelSessions?: readonly WorkspaceSession[]): ((url: string) => boolean) | undefined {
	const queryClient = useQueryClient();
	const navigateToSession = useNavigateToSession();
	const open = useCallback((url: string) => {
		const comment = prCommentAnchor(url);
		const section = comment ? "comments" : "summary";
		const summaries = cachedSessionPRSummaries(queryClient, { id: session.id, hostId, cloud: session.cloud });
		const inPanel = sessionPRLookup(session, session.cloud ? undefined : panelSessions, summaries).findPR(url);
		if (inPanel) {
			openPR(sessionUiKey(session.id, hostId), inPanel.pr.url, section, comment);
			return true;
		}
		if (session.cloud) return false;
		const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId)) ?? [];
		const match = sessionPRLookup(session, workspaces.flatMap((workspace) => workspace.sessions)).findPR(url);
		if (!match) return false;
		openPR(sessionUiKey(match.session.id, hostId), match.pr.url, section, comment);
		navigateToSession(match.session.workspaceId, match.session.id, hostId);
		return true;
	}, [hostId, navigateToSession, panelSessions, queryClient, session]);
	return open;
}
