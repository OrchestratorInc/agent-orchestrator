import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { sessionScmSummaryQueryKey, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { sessionUiKey } from "./hosts";
import { useNavigateToSession } from "./navigate-to-session";
import { samePRUrl, sessionPRDisplaySummaries } from "./pr-display";
import { openPR } from "./pr-tabs";

/**
 * Opens a pull request link from a chat in the PR view of the local session
 * that owns the PR, beside its chat or in the modular sidebar's PR tab: the
 * chat's own session first (its PRs as its Summary card lists them, the SCM
 * summary's included), then any other on the same host, switching to it.
 * Answers false for a PR no local session owns, which the link then opens like
 * any other. A Cloud chat has none.
 */
export function usePullRequestLinkOpen(session: WorkspaceSession, hostId?: string): ((url: string) => boolean) | undefined {
	const queryClient = useQueryClient();
	const navigateToSession = useNavigateToSession();
	const open = useCallback((url: string) => {
		const owned = (candidate: WorkspaceSession) => candidate.prs.find((pr) => samePRUrl(pr.url, url));
		const summary = queryClient.getQueryData<{ prs?: SessionPRSummary[] }>(sessionScmSummaryQueryKey(session.id, hostId));
		const ownPR = sessionPRDisplaySummaries(session, summary?.prs).find((pr) => Boolean(pr.url) && (samePRUrl(pr.url, url) || samePRUrl(pr.htmlUrl, url)));
		const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId)) ?? [];
		const owner = ownPR
			? session
			: workspaces.flatMap((workspace) => workspace.sessions).find((candidate) => !candidate.cloud && owned(candidate));
		const pr = ownPR ?? (owner && owned(owner));
		if (!owner || !pr) return false;
		// The session's own spelling of the PR, not the link's (which may carry a
		// #comment or ?tab), so every PR view keyed by URL keeps it.
		openPR(sessionUiKey(owner.id, hostId), pr.url);
		if (owner.id !== session.id) navigateToSession(owner.workspaceId, owner.id, hostId);
		return true;
	}, [hostId, navigateToSession, queryClient, session]);
	return session.cloud ? undefined : open;
}
