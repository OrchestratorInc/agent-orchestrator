import { useQuery } from "@tanstack/react-query";
import type { CloudCpPullRequestDetails } from "../lib/cloud-cp";
import { PR_VIEW_FEATURE } from "../lib/cloud-offering";
import { usesPreviewWorkspaceData as usePreviewData } from "../lib/preview-mode";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import type { SessionPRSummary } from "./useSessionScmSummary";

export const cloudPRDetailsQueryKey = (baseUrl: string, orgId: string, sessionId: string, url: string) =>
	["cloud-session-pr-details", baseUrl, orgId, sessionId, url] as const;

/**
 * Whether a Cloud session's PR view works as a local one: its control plane
 * reads a PR's details, changes its state and merges with a chosen method
 * (offering.features pull-request.view). Always false for a local session.
 */
export function useCloudPRViewOffered(cloudOrgId: string | undefined): boolean {
	const offering = useCloudOffering(Boolean(cloudOrgId), cloudOrgId);
	return Boolean(cloudOrgId) && offering.features.includes(PR_VIEW_FEATURE);
}

/**
 * A Cloud PR with the details its view shows beside its status (description,
 * conversation, review threads, labels, requested reviewers, commits), read from
 * the control plane as the local daemon reads them for a local PR: when a view
 * opens it, and again when the PR's summary says it changed. A local session's
 * PR, or one whose control plane can't read them, comes back as it was.
 *
 * `offered` says whether details come at all; `failed`, that the last read did
 * not answer, so a view says they're unavailable rather than loading for good.
 */
export function useCloudPRDetails(cloud: { orgId: string; sessionId: string } | undefined, pr: SessionPRSummary | undefined, enabled = true): {
	pr: SessionPRSummary | undefined;
	offered: boolean;
	failed: boolean;
} {
	const offered = useCloudPRViewOffered(cloud?.orgId);
	const orgId = cloud?.orgId ?? "";
	const sessionId = cloud?.sessionId ?? "";
	const { client, ready, baseUrl } = useCloudCp(Boolean(cloud));
	const query = useQuery({
		// The summary's updatedAt moves when the PR does: a new comment, push or edit reads again.
		queryKey: [...cloudPRDetailsQueryKey(baseUrl, orgId, sessionId, pr?.url ?? ""), pr?.updatedAt ?? ""],
		// Only once the control plane's summary row has come (checksListed is set): the
		// session's own facts carry no updatedAt, and reading on them would read again.
		enabled: enabled && offered && ready && !usePreviewData && Boolean(pr?.url) && pr?.provider === "github" && pr?.checksListed !== undefined,
		queryFn: ({ signal }) => client.getPullRequestDetails(orgId, sessionId, pr!.number, pr!.url, { signal }),
		// While it reads again the details read before stay, but never another PR's.
		placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[4] === pr?.url ? previous : undefined),
		staleTime: 60_000,
		retry: 1,
	});
	const details = query.data;
	return {
		pr: pr && details ? withCloudPRDetails(pr, details) : pr,
		offered,
		failed: offered && query.isError && !details,
	};
}

/** A Cloud PR's summary with its details, shaped as the local daemon sends them. */
export function withCloudPRDetails(pr: SessionPRSummary, details: CloudCpPullRequestDetails): SessionPRSummary {
	return {
		...pr,
		description: details.description,
		descriptionTruncated: details.descriptionTruncated,
		labels: details.labels.map(({ name, color }) => (color ? { name, color } : { name })),
		requestedReviewers: details.requestedReviewers,
		commitCount: details.commitCount,
		commits: details.commits.map(({ sha, headline, author, committedAt }) => ({ sha, headline, ...(author ? { author } : {}), ...(committedAt ? { committedAt } : {}) })),
		conversation: details.conversation,
		threads: details.threads,
		detailsObservedAt: details.observedAt,
	};
}
