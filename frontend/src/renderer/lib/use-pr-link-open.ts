import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { sessionUiKey } from "./hosts";
import { useNavigateToSession } from "./navigate-to-session";
import { samePRUrl } from "./pr-display";
import { openPR } from "./pr-tabs";

/**
 * Opens a pull request link from a chat in the right sidebar's PR tab of the
 * local session that owns the PR: the chat's own session first, then any other
 * on the same host, switching to it. Answers false for a PR no local session
 * owns, which the link then opens like any other. A Cloud chat has none.
 */
export function usePullRequestLinkOpen(session: WorkspaceSession, hostId?: string): ((url: string) => boolean) | undefined {
	const queryClient = useQueryClient();
	const navigateToSession = useNavigateToSession();
	const open = useCallback((url: string) => {
		const owns = (candidate: WorkspaceSession) => candidate.prs.some((pr) => samePRUrl(pr.url, url));
		const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId)) ?? [];
		const owner = owns(session)
			? session
			: workspaces.flatMap((workspace) => workspace.sessions).find((candidate) => !candidate.cloud && owns(candidate));
		if (!owner) return false;
		openPR(sessionUiKey(owner.id, hostId), url);
		if (owner.id !== session.id) navigateToSession(owner.workspaceId, owner.id, hostId);
		return true;
	}, [hostId, navigateToSession, queryClient, session]);
	return session.cloud ? undefined : open;
}
