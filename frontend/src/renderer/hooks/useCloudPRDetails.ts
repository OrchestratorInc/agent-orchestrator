import { hashKey, useQuery, type QueryClient, type QueryFunctionContext, type UseQueryResult } from "@tanstack/react-query";
import { useMemo } from "react";
import { CloudCpError, type CloudCpPullRequestDetails } from "../lib/cloud-cp";
import type { WorkspaceSession } from "../types/workspace";
import { PULL_REQUEST_ACTIONS_FEATURE } from "../lib/cloud-offering";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { canonicalPRUrl, newerPRState, prMergeRoute, samePRUrl } from "../lib/pr-display";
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

type PRObservation = Pick<SessionPRSummary, "headSha" | "state" | "updatedAt" | "observedAt" | "ciObservedAt" | "reviewObservedAt" | "detailsObservedAt">;

function currentDetails(pr: PRObservation, details: CloudCpPullRequestDetails): boolean {
	const live = details.summary;
	const observed = Date.parse(pr.observedAt || pr.updatedAt);
	const ciObserved = Date.parse(pr.ciObservedAt || pr.observedAt || pr.updatedAt);
	const reviewObserved = Date.parse(pr.reviewObservedAt || pr.observedAt || pr.updatedAt);
	const latest = Math.max(observed, ciObserved, reviewObserved, Date.parse(pr.updatedAt), Date.parse(pr.detailsObservedAt ?? pr.updatedAt));
	const changedHead = live && pr.headSha && live.headSha !== pr.headSha;
	const current = (value: string, previous: number) => changedHead ? Date.parse(value) > latest : Date.parse(value) >= previous;
	if (!current(details.detailsObservedAt, latest)) return false;
	if (!live) return true;
	const missing = details.unavailableSections ?? [];
	return (pr.state === live.state || !newerPRState(pr, live))
		&& current(live.observedAt, observed)
		&& (missing.includes("checks") || current(live.ciObservedAt || live.observedAt, ciObserved))
		&& (missing.includes("reviews") || current(live.reviewObservedAt || live.observedAt, reviewObserved));
}

/** An AO Cloud PR with the details the control plane read, as local AO's daemon stores them. */
export function mergeCloudPRDetails(pr: SessionPRSummary, details: CloudCpPullRequestDetails, priorRestriction?: SessionPRSummary["mergeAccess"]): SessionPRSummary {
	const live = details.summary;
	const missing = details.unavailableSections ?? [];
	if (!currentDetails(pr, details)) return pr;
	let summary = pr;
	if (live) {
		const repository = live.repository?.toLowerCase();
		if (live.provider !== "github" || live.number !== pr.number || !samePRUrl(pr.url, live.url)
			|| !repository || !canonicalPRUrl(pr.url)?.endsWith(`/${repository}/pull/${pr.number}`)
			|| (pr.headSha && pr.repo.toLowerCase() !== repository)
			|| !live.headSha) return pr;
		const fresh = cloudPRSummaryToSessionPRSummary(live, pr.ci.autoInjectCI);
		summary = {
			...fresh, url: pr.url, htmlUrl: pr.htmlUrl ?? pr.url,
			openedBy: fresh.openedBy ?? pr.openedBy,
		};
	}
	const mergeAccess = live?.mergeAccess ?? priorRestriction ?? pr.mergeAccess;
	const route = prMergeRoute(pr);
	const keepListedAccess = mergeAccess?.via !== "none"
		&& (route === "maintainer" || (route === "github" && prMergeRoute({ mergeAccess }) === "ao"));
	return {
		...summary,
		description: details.description,
		descriptionTruncated: details.descriptionTruncated,
		mergeAccess: keepListedAccess ? pr.mergeAccess : mergeAccess,
		labels: missing.includes("labels") ? [] : details.labels,
		requestedReviewers: missing.includes("requestedReviewers") ? [] : details.requestedReviewers,
		review: missing.includes("reviews") ? { ...summary.review, decision: "none", reviews: [] } : summary.review,
		commits: details.commits,
		commitCount: details.commitCount,
		conversation: details.conversation,
		createdAt: details.createdAt ?? summary.createdAt ?? pr.createdAt,
		threads: details.threads,
		ci: {
			...summary.ci, checks: details.checks,
			state: missing.includes("checks") && summary.ci.state === "passing" ? "unknown" : summary.ci.state,
		},
		mergeability: missing.length && summary.mergeability.state === "mergeable"
			? { ...summary.mergeability, state: "unknown" } : summary.mergeability,
		unavailableSections: missing,
		detailsObservedAt: details.detailsObservedAt,
	};
}

type DetailsRead = {
	accepted?: PRObservation & { restriction?: SessionPRSummary["mergeAccess"] };
	details?: CloudCpPullRequestDetails;
	githubLimited?: boolean;
	retryAt?: number;
};
type Cooldown = { githubLimited: boolean; retryAt: number };
const cooldowns = new WeakMap<QueryClient, Map<string, Cooldown>>();

export function useCloudPRDetailsOptions(session: WorkspaceSession | undefined) {
	const orgId = session?.cloud?.orgId;
	const { client, ready, baseUrl, userId } = useCloudCp(Boolean(orgId), { bindAccount: true });
	const access = useCloudPRAccess(session);
	return (pr: SessionPRSummary | undefined) => {
		const identity = [...cloudPRDetailsQueryKey(orgId, session?.id, canonicalPRUrl(pr?.url ?? "") ?? pr?.url), baseUrl, userId, pr?.number];
		const enabled = Boolean(orgId && session && ready && access.details && pr?.url && pr.provider === "github");
		return {
			queryKey: [...identity, pr?.headSha, pr?.updatedAt, pr?.state],
			enabled,
			staleTime: Infinity,
			retry: false,
			refetchOnWindowFocus: false,
			refetchOnReconnect: false,
			queryFn: async ({ client: cache, queryKey }: QueryFunctionContext): Promise<DetailsRead> => {
				const key = hashKey(identity);
				let waits = cooldowns.get(cache);
				if (!waits) {
					waits = new Map();
					cooldowns.set(cache, waits);
				}
				for (const [id, wait] of waits) if (wait.retryAt <= Date.now()) waits.delete(id);
				const pending = waits.get(key);
				const previous = cache.getQueryData<DetailsRead>(queryKey);
				const accepted = previous?.accepted;
				if (pending) return { ...pending, accepted };
				try {
					const details = await client.getPullRequestDetails(orgId!, session!.id, pr!.number, pr!.url);
					const next = mergeCloudPRDetails(pr!, details, accepted?.restriction);
					if (next === pr) return { accepted };
					const conflictsWithAccepted = !details.summary && accepted && (accepted.headSha !== next.headSha || accepted.state !== next.state);
					if (conflictsWithAccepted || (accepted && !currentDetails(accepted, details))) {
						return previous?.details?.unavailableSections?.length ? previous : { accepted };
					}
					const { headSha, state, updatedAt, observedAt, detailsObservedAt } = next;
					const baseline = accepted ?? pr!;
					const sectionTime = (section: "reviews" | "checks") => {
						const field = section === "reviews" ? "reviewObservedAt" : "ciObservedAt";
						const prior = baseline[field] || baseline.observedAt || baseline.updatedAt;
						if (details.unavailableSections?.includes(section)) return headSha === baseline.headSha ? prior : observedAt || updatedAt;
						const incoming = next[field] || observedAt || updatedAt;
						return Date.parse(prior) > Date.parse(incoming) ? prior : incoming;
					};
					const restriction = prMergeRoute(next) === "ao" ? undefined : next.mergeAccess;
					return {
						details,
						accepted: {
							headSha, state, updatedAt, observedAt, detailsObservedAt, restriction,
							ciObservedAt: sectionTime("checks"),
							reviewObservedAt: sectionTime("reviews"),
						},
					};
				} catch (error) {
					if (!(error instanceof CloudCpError)) return { accepted };
					const seconds = error.details?.retryAfterSeconds;
					const delay = error.retryAfterMs ?? (typeof seconds === "number" ? seconds * 1000 : 0);
					const githubLimited = error.status === 429 && error.code === "github_rate_limited";
					if (!Number.isFinite(delay) || delay <= 0) return { githubLimited, accepted };
					const failure = { githubLimited, retryAt: Date.now() + delay };
					waits.set(key, failure);
					return { ...failure, accepted };
				}
			},
		};
	};
}

export function cloudPRDetailsRecovery(enabled: boolean, query: Pick<UseQueryResult<DetailsRead>, "data" | "refetch" | "isFetching">) {
	const read = enabled ? query.data : undefined;
	const retry = () => {
		if (enabled && (!read?.retryAt || Date.now() >= read.retryAt)) void query.refetch({ cancelRefetch: false });
	};
	return { retry, retrying: query.isFetching, githubLimited: read?.githubLimited, retryAt: read?.retryAt };
}

export function useCloudPRDetails(pr: SessionPRSummary | undefined, session: WorkspaceSession | undefined) {
	const detailsOptions = useCloudPRDetailsOptions(session);
	const options = detailsOptions(pr);
	const query = useQuery(options);
	const read = options.enabled ? query.data : undefined;
	const merged = useMemo(() => pr && read?.details ? mergeCloudPRDetails(pr, read.details, read.accepted?.restriction) : pr, [pr, read]);
	const failed = Boolean(read && merged === pr);
	const unverified = options.enabled && merged === pr;
	return {
		pr: pr && unverified ? { ...pr, mergeability: { ...pr.mergeability, state: "unknown" as const } } : merged,
		failed, ...cloudPRDetailsRecovery(options.enabled, query),
	};
}
