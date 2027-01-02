import { hashKey, useQuery, useQueryClient, type QueryClient, type QueryFunctionContext, type QueryKey, type UseQueryResult } from "@tanstack/react-query";
import { useMemo } from "react";
import { CloudCpAuthError, CloudCpError, type CloudCpPullRequestDetails } from "../lib/cloud-cp";
import type { WorkspaceSession } from "../types/workspace";
import { PULL_REQUEST_ACTIONS_FEATURE } from "../lib/cloud-offering";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { canonicalPRUrl, newerPRState, prCanMerge, prMergeRoute, samePRUrl } from "../lib/pr-display";
import { isPRStateEarly } from "../lib/pr-facts";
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
	return attachDetails(pr, summary, details, live?.mergeAccess ?? priorRestriction ?? pr.mergeAccess);
}

function attachDetails(pr: SessionPRSummary, summary: SessionPRSummary, details: CloudCpPullRequestDetails, mergeAccess: SessionPRSummary["mergeAccess"]): SessionPRSummary {
	const missing = details.unavailableSections ?? [];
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
	accepted?: PRObservation & { restriction?: SessionPRSummary["mergeAccess"]; canMerge: boolean };
	details?: CloudCpPullRequestDetails;
	githubLimited?: boolean;
	retryAt?: number;
};
type Cooldown = { githubLimited: boolean; retryAt: number };
const cooldowns = new WeakMap<QueryClient, Map<string, Cooldown>>();

function transientReadError(error: unknown): boolean {
	if (error instanceof CloudCpError) {
		if (error instanceof CloudCpAuthError || error.retryAfterMs !== undefined || error.details?.retryAfterSeconds !== undefined) return false;
		if (/auth|permission|forbidden|denied|quota|limit|exhausted/i.test(error.code ?? "")) return false;
		return error.status === 0 || [500, 502, 503, 504].includes(error.status);
	}
	return error instanceof Error && (error.name === "TimeoutError" || /failed to fetch|fetch failed|network error|connection reset/i.test(error.message));
}

async function readDetails(load: () => Promise<CloudCpPullRequestDetails>, signal: AbortSignal) {
	for (let attempt = 0; ; attempt++) {
		signal.throwIfAborted();
		try {
			return await load();
		} catch (error) {
			if (attempt >= 2 || !transientReadError(error)) throw error;
		}
	}
}

function previousRead(cache: QueryClient, revision: QueryKey, pr: SessionPRSummary): DetailsRead | undefined {
	if (!pr.headSha) return undefined;
	const before = Date.parse(pr.updatedAt);
	let previous: DetailsRead | undefined;
	let latest = -Infinity;
	for (const [key, read] of cache.getQueriesData<DetailsRead>({ queryKey: revision })) {
		const updatedAt = Date.parse(String(key.at(-1)));
		if (read && updatedAt < before && updatedAt > latest) {
			previous = read;
			latest = updatedAt;
		}
	}
	return previous;
}

export function cloudPRForDisplay(pr: SessionPRSummary, read: DetailsRead, refreshing: boolean): SessionPRSummary {
	if (!read.details) return pr;
	if (!refreshing) return mergeCloudPRDetails(pr, read.details, read.accepted?.restriction);
	const current = attachDetails(pr, pr, { ...read.details, checks: pr.ci.checks ?? [] }, read.accepted?.restriction ?? pr.mergeAccess);
	if (current.mergeability.state !== "mergeable" || (read.accepted?.canMerge && prCanMerge(pr))) return current;
	return { ...current, mergeability: { ...current.mergeability, state: "unknown" } };
}

export function useCloudPRDetailsOptions(session: WorkspaceSession | undefined) {
	const queryClient = useQueryClient();
	const orgId = session?.cloud?.orgId;
	const { client, ready, baseUrl, userId } = useCloudCp(Boolean(orgId), { bindAccount: true });
	const access = useCloudPRAccess(session);
	return (pr: SessionPRSummary | undefined) => {
		const identity = [...cloudPRDetailsQueryKey(orgId, session?.id, canonicalPRUrl(pr?.url ?? "") ?? pr?.url), baseUrl, userId, pr?.number];
		const revision = [...identity, pr?.repo?.toLowerCase(), pr?.headSha, pr?.state, session?.cloud?.shared === true];
		const enabled = Boolean(orgId && session && ready && access.details && pr?.url && pr.provider === "github" && !isPRStateEarly(queryClient, pr.url));
		return {
			queryKey: [...revision, pr?.updatedAt],
			placeholderData: () => {
				if (!enabled || !pr?.headSha) return undefined;
				const previous = previousRead(queryClient, revision, pr);
				return previous?.details && previous.accepted?.headSha === pr.headSha && previous.accepted.state === pr.state ? previous : undefined;
			},
			enabled,
			staleTime: Infinity,
			retry: false,
			refetchOnWindowFocus: false,
			refetchOnReconnect: false,
			queryFn: async ({ client: cache, queryKey, signal }: QueryFunctionContext): Promise<DetailsRead> => {
				const key = hashKey(identity);
				let waits = cooldowns.get(cache);
				if (!waits) {
					waits = new Map();
					cooldowns.set(cache, waits);
				}
				for (const [id, wait] of waits) if (wait.retryAt <= Date.now()) waits.delete(id);
				const pending = waits.get(key);
				const previous = cache.getQueryData<DetailsRead>(queryKey);
				const accepted = previous?.accepted ?? previousRead(cache, revision, pr!)?.accepted;
				if (pending) return { ...pending, accepted };
				try {
					const details = await readDetails(() => client.getPullRequestDetails(orgId!, session!.id, pr!.number, pr!.url, { allowPartial: true, signal }), signal);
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
							headSha, state, updatedAt, observedAt, detailsObservedAt, restriction, canMerge: prCanMerge(next),
							ciObservedAt: sectionTime("checks"),
							reviewObservedAt: sectionTime("reviews"),
						},
					};
				} catch (error) {
					if (!(error instanceof CloudCpError)) return { accepted };
					const seconds = error.details?.retryAfterSeconds;
					const delay = Math.max(error.retryAfterMs ?? 0, typeof seconds === "number" && Number.isFinite(seconds) ? seconds * 1000 : 0);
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
	const refreshing = query.isPlaceholderData;
	const merged = useMemo(() => pr && read ? cloudPRForDisplay(pr, read, refreshing) : pr, [pr, read, refreshing]);
	const failed = Boolean(read && merged === pr);
	const unverified = options.enabled && merged === pr;
	return {
		pr: pr && unverified ? { ...pr, mergeability: { ...pr.mergeability, state: "unknown" as const } } : merged,
		failed, refreshing, ...cloudPRDetailsRecovery(options.enabled, query),
	};
}
