import { useLivePRDetails } from "./pr-details-query";
import { prCanMerge } from "../lib/pr-display";
import { useMemo } from "react";
import type { CloudCpClient, CloudCpPullRequestDetails } from "../lib/cloud-cp";
import type { WorkspaceSession } from "../types/workspace";
import { PULL_REQUEST_ACTIONS_FEATURE } from "../lib/cloud-offering";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { cloudPRSummaryToSessionPRSummary, type SessionPRSummary } from "./useSessionScmSummary";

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
	const current = details.summary ? cloudPRSummaryToSessionPRSummary(details.summary, pr.ci.autoInjectCI) : pr;
	return {
		...current,
		openedBy: pr.openedBy,
		mergeAccess: pr.mergeAccess,
		mergeability: pr.mergeability?.reasons.includes("github_access_lost") ? pr.mergeability : current.mergeability,
		description: details.description,
		descriptionTruncated: details.descriptionTruncated,
		labels: details.labels,
		requestedReviewers: details.requestedReviewers,
		commits: details.commits,
		commitCount: details.commitCount,
		conversation: details.conversation,
		createdAt: details.createdAt ?? pr.createdAt,
		threads: details.threads,
		ci: { ...current.ci, checks: details.checks },
		detailsObservedAt: details.detailsObservedAt,
	};
}

export async function readCloudPRDetails(client: CloudCpClient, orgId: string, sessionId: string, pr: SessionPRSummary) {
	const details = await client.getPullRequestDetails(orgId, sessionId, pr.number, pr.url);
	const summary = details.summary;
	if (!details.detailsObservedAt || (summary && (summary.url !== pr.url || summary.number !== pr.number || !summary.headSha))) {
		throw new Error("Inconsistent pull request details");
	}
	return { ...details, listed: pr };
}

export function useCloudPRDetails(pr: SessionPRSummary | undefined, session: WorkspaceSession | undefined, active = true) {
	const orgId = session?.cloud?.orgId;
	const { client, ready, baseUrl, userId } = useCloudCp(Boolean(orgId));
	const access = useCloudPRAccess(session);
	const url = pr?.url;
	const sessionId = session?.id;
	const enabled = Boolean(active && orgId && sessionId && ready && access.details && url && pr?.provider === "github");
	const query = useLivePRDetails([...cloudPRDetailsQueryKey(orgId, sessionId, url), baseUrl, userId],
		JSON.stringify([baseUrl, orgId, userId]), pr, enabled, async () => {
			if (!orgId || !sessionId || !pr) throw new Error("Missing pull request");
			return readCloudPRDetails(client, orgId, sessionId, pr);
		});
	const merged = useMemo(() => {
		if (!pr || !query.data) return pr;
		const source = query.failed && !query.data.summary ? query.data.listed : pr;
		return mergeCloudPRDetails(source, query.data);
	}, [pr, query.data, query.failed]);
	const awaitingSummary = Boolean(query.data?.summary && pr && (merged?.headSha !== pr.headSha || !prCanMerge(pr)));
	return { ...query, pr: merged, awaitingSummary };
}
