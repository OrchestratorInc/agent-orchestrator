import { useMutation, useQueryClient } from "@tanstack/react-query";
import { usesPreviewWorkspaceData as usePreviewData } from "../lib/preview-mode";
import { pendingMergeRequestFor, useMergeRequestActions, useProjectMergeRequests } from "./useProjectMergeRequests";
import { useCloudCp } from "./useCloudCp";
import type { SessionPRSummary } from "./useSessionScmSummary";
import { workspaceQueryKeyForHost } from "./useWorkspaceQuery";

/**
 * Merging a Cloud PR from AO: the control plane merges it as the session's
 * owner, and a guest (reached through a share) asks the project's owner to
 * merge instead. The inspector's PR card and the PR view share it, so both
 * offer the same thing.
 */
export function useCloudPRMerge({ cloudOrgId, guest, hostId, liveSessionId, pr, projectId, sessionId }: {
	cloudOrgId?: string;
	guest: boolean;
	hostId?: string;
	/** The session on screen, whose live stream says when merge requests change; the PR's own by default. */
	liveSessionId?: string;
	pr: SessionPRSummary;
	projectId?: string;
	sessionId: string;
}) {
	const queryClient = useQueryClient();
	const { client: cloudClient, baseUrl: cloudBaseUrl } = useCloudCp();
	const summaryKey = ["cloud-session-scm-summary", cloudBaseUrl, cloudOrgId, sessionId];
	const merge = useMutation({
		mutationFn: async () => {
			if (usePreviewData || !cloudOrgId) return;
			await cloudClient.mergePullRequest(cloudOrgId, sessionId, pr.number, pr.url, pr.headSha);
		},
		onSuccess: () => Promise.all([
			queryClient.invalidateQueries({ queryKey: summaryKey }),
			queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) }),
		]),
		// A refused merge can change what the card offers: the control plane
		// records who may merge when GitHub refuses, and the PR may have moved.
		onError: () => queryClient.invalidateQueries({ queryKey: summaryKey }),
	});
	const asksToMerge = guest && Boolean(cloudOrgId);
	const mergeRequests = useProjectMergeRequests(cloudOrgId, projectId, asksToMerge, liveSessionId ?? sessionId);
	const requestMerge = useMergeRequestActions(cloudOrgId, projectId).request;
	const failure = asksToMerge ? requestMerge.error : merge.error;
	return {
		asksToMerge,
		merge,
		/** The guest's merge request still waiting on the owner, if any. */
		pendingRequest: pendingMergeRequestFor(mergeRequests.data, pr.url),
		requestMerge: () => requestMerge.mutate({ sessionId, number: pr.number, prUrl: pr.url }),
		requesting: requestMerge.isPending,
		error: failure instanceof Error ? failure.message : null,
	};
}
