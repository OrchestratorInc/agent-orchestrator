import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { CloudCpPullRequestDetails } from "../lib/cloud-cp";
import type { WorkspaceSession } from "../types/workspace";
import { PULL_REQUEST_ACTIONS_FEATURE } from "../lib/cloud-offering";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import type { SessionPRSummary } from "./useSessionScmSummary";

export const cloudPRDetailsQueryKey = (orgId: string | undefined, sessionId: string | undefined, url?: string) =>
	url === undefined ? (["cloud-pr-details", orgId, sessionId] as const) : (["cloud-pr-details", orgId, sessionId, url] as const);

/**
 * What the PR tab may do with an AO Cloud session's PR: read its details only
 * where the control plane serves them (pull-request-actions), and write to it
 * only then and not as a guest, as the inspector card's actions are gated (a
 * guest asks the owner to merge from the card). Local sessions are unchanged.
 */
export function useCloudPRAccess(session: WorkspaceSession | undefined): { details: boolean; writes: boolean; unsupported: boolean; failed: boolean } {
	const cloud = session?.cloud;
	const offering = useCloudOffering(Boolean(cloud), cloud?.orgId);
	if (!cloud) return { details: true, writes: true, unsupported: false, failed: false };
	const offered = offering.features.includes(PULL_REQUEST_ACTIONS_FEATURE);
	// Until the offering is read, details are still coming, not unsupported; a
	// read that failed says the details are unavailable (a later read restores them).
	return {
		details: offered, writes: offered && cloud.shared !== true,
		unsupported: offering.source !== undefined && !offered,
		failed: offering.source === undefined && offering.isError,
	};
}

/** An AO Cloud PR with the details the control plane read, as local AO's daemon stores them. */
export function mergeCloudPRDetails(pr: SessionPRSummary, details: CloudCpPullRequestDetails): SessionPRSummary {
	return {
		...pr,
		description: details.description,
		descriptionTruncated: details.descriptionTruncated,
		labels: details.labels,
		requestedReviewers: details.requestedReviewers,
		commits: details.commits,
		commitCount: details.commitCount,
		conversation: details.conversation,
		createdAt: details.createdAt ?? pr.createdAt,
		threads: details.threads,
		ci: { ...pr.ci, checks: details.checks },
		detailsObservedAt: details.detailsObservedAt,
	};
}

/**
 * Reads an AO Cloud PR's details from the control plane, as local AO reads a
 * PR's details from its daemon, and gives the PR with them. They are read
 * again as the PR changes. `failed` says the read failed, as usePRDetailsLoad does.
 */
export function useCloudPRDetails(pr: SessionPRSummary | undefined, session: WorkspaceSession | undefined): { pr: SessionPRSummary | undefined; failed: boolean } {
	const orgId = session?.cloud?.orgId;
	const { client, ready, baseUrl } = useCloudCp(Boolean(orgId));
	// Only a control plane that serves the details (pull-request-actions) is asked for them.
	const access = useCloudPRAccess(session);
	const query = useQuery({
		queryKey: [...cloudPRDetailsQueryKey(orgId, session?.id, pr?.url), baseUrl, pr?.headSha, pr?.updatedAt, pr?.state],
		enabled: Boolean(orgId && session && ready && access.details && pr?.url && pr.provider === "github"),
		staleTime: 30_000,
		retry: 2,
		queryFn: () => client.getPullRequestDetails(orgId!, session!.id, pr!.number, pr!.url),
		placeholderData: (previous, previousQuery) => previousQuery?.queryKey[3] === pr?.url ? previous : undefined,
	});
	const merged = useMemo(() => (pr && query.data ? mergeCloudPRDetails(pr, query.data) : pr), [pr, query.data]);
	return { pr: merged, failed: query.isError && !query.data };
}
