import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { cachedSessionPRSummaries, sessionScmSummaryQueryKey, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { sessionUiKey } from "./hosts";
import { useNavigateToSession } from "./navigate-to-session";
import { samePRUrl, sessionPRDisplaySummaries } from "./pr-display";
import { openPR } from "./pr-tabs";

/**
 * Opens a pull request link from a chat in the PR view of the local session
 * that owns the PR, in its right sidebar. It checks the
 * chat's own session first (its PRs as its Summary card lists them, the SCM
 * summary's included), then any other on the same host, switching to it.
 * Answers false for a PR no local session owns, which the link then opens like
 * any other. A Cloud chat opens only its own session's PRs. A bot's chat has its own right sidebar:
 * a PR one of `panelSessions` (its workers) owns opens there, without leaving the chat.
 */
export function usePullRequestLinkOpen(session: WorkspaceSession, hostId?: string, panelSessions?: readonly WorkspaceSession[]): ((url: string) => boolean) | undefined {
	const queryClient = useQueryClient();
	const navigateToSession = useNavigateToSession();
	const open = useCallback((url: string) => {
		const owned = (candidate: WorkspaceSession) => candidate.prs.find((pr) => samePRUrl(pr.url, url));
		const summaryPRs = session.cloud
			? cachedSessionPRSummaries(queryClient, session)
			: queryClient.getQueryData<{ prs?: SessionPRSummary[] }>(sessionScmSummaryQueryKey(session.id, hostId))?.prs;
		const ownPR = sessionPRDisplaySummaries(session, summaryPRs).find((pr) => Boolean(pr.url) && (samePRUrl(pr.url, url) || samePRUrl(pr.htmlUrl, url)));
		if (session.cloud && !ownPR) return false;
		const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId)) ?? [];
		const owner = ownPR
			? session
			: workspaces.flatMap((workspace) => workspace.sessions).find((candidate) => !candidate.cloud && owned(candidate));
		const pr = ownPR ?? (owner && owned(owner));
		if (!owner || !pr) return false;
		// The session's own spelling of the PR, not the link's (which may carry a
		// #comment or ?tab), so every PR view keyed by URL keeps it.
		const inOwnPanel = owner.id === session.id || Boolean(panelSessions?.some((candidate) => candidate.id === owner.id));
		openPR(sessionUiKey(inOwnPanel ? session.id : owner.id, hostId), pr.url);
		if (!inOwnPanel) navigateToSession(owner.workspaceId, owner.id, hostId);
		return true;
	}, [hostId, navigateToSession, panelSessions, queryClient, session]);
	return open;
}
