import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { CloudCpPullRequestDetails } from "../lib/cloud-cp";
import type { WorkspaceSession } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import type { SessionPRSummary } from "./useSessionScmSummary";

export const cloudPRDetailsQueryKey = (orgId: string | undefined, sessionId: string | undefined, url?: string) =>
	url === undefined ? (["cloud-pr-details", orgId, sessionId] as const) : (["cloud-pr-details", orgId, sessionId, url] as const);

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
	const query = useQuery({
		queryKey: [...cloudPRDetailsQueryKey(orgId, session?.id, pr?.url), baseUrl, pr?.headSha, pr?.updatedAt, pr?.state],
		enabled: Boolean(orgId && session && ready && pr?.url && pr.provider === "github"),
		staleTime: 30_000,
		retry: 2,
		queryFn: () => client.getPullRequestDetails(orgId!, session!.id, pr!.number, pr!.url),
		placeholderData: (previous) => previous,
	});
	const merged = useMemo(() => (pr && query.data ? mergeCloudPRDetails(pr, query.data) : pr), [pr, query.data]);
	return { pr: merged, failed: query.isError && !query.data };
}
