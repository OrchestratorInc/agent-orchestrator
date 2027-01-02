import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { LOCAL_HOST } from "../lib/hosts";
import type { WorkspaceSession } from "../types/workspace";
import { sessionScmSummaryQueryOptions, type SessionPRSummary } from "./useSessionScmSummary";
import { useSettings } from "./useSettings";
import { canonicalPRUrl, prRepositoryFromUrl, samePRUrl, sessionPRClaimants, sessionPRLookup, sessionPRDisplaySummaries } from "../lib/pr-display";
import { queryClient } from "../lib/query-client";

export type PullRequestPreview = components["schemas"]["PRPreviewResponse"];

// The daemon keeps a read for two minutes; a chat open longer rereads on hover.
const PR_PREVIEW_STALE_MS = 2 * 60_000;
const PR_PREVIEW_CACHE_MS = 30 * 60_000;

export const ChatPROwners = createContext<ReturnType<typeof useChatPROwners> | undefined>(undefined);

export function useChatPROwners(current?: WorkspaceSession, sessions?: readonly WorkspaceSession[], summaries?: SessionPRSummary[]) {
	const { settings } = useSettings(undefined, false);
	const baseUrl = settings?.cloudControlPlaneUrl;
	const scope = JSON.stringify([baseUrl, current?.hostId ?? LOCAL_HOST, current?.cloud?.orgId, current?.workspaceId]);
	const [merges, setMerges] = useState<{ scope: string; urls: Map<string, number> }>();
	const merged = merges?.scope === scope ? merges.urls : undefined;
	const { findPR, findMention } = useMemo(() => sessionPRLookup(current, sessions, summaries), [current, sessions, summaries]);
	return useMemo(() => ({
		findPR, baseUrl, merged,
		hostId: current?.hostId,
		claimantsOf: (url: string, everywhere: readonly WorkspaceSession[]) => current ? sessionPRClaimants(url, current, [...(sessions ?? []), ...everywhere]) : [],
		rememberMerge(key: string, number: number) {
			setMerges((previous) => {
				const urls = previous?.scope === scope ? previous.urls : undefined;
				return urls?.has(key) ? previous : { scope, urls: new Map(urls).set(key, number) };
			});
		},
		findMention, sessionId: current?.id, current,
	}), [findPR, findMention, current, sessions, baseUrl, merged, scope]);
}

export function pullRequestPreviewQueryKey(url: string) {
	return ["pr-preview", canonicalPRUrl(url) ?? url] as const;
}

export function pullRequestPreviewQueryOptions(url: string) {
	const queryKey = pullRequestPreviewQueryKey(url);
	return {
		queryKey,
		queryFn: async ({ signal }: { signal: AbortSignal }): Promise<PullRequestPreview> => {
			const { data, error } = await apiClient.GET("/api/v1/pr-preview", { params: { query: { url } }, signal });
			if (error) throw apiErrorException(error, "Could not read the pull request");
			return data;
		},
		staleTime: PR_PREVIEW_STALE_MS,
		gcTime: PR_PREVIEW_CACHE_MS,
		retry: false,
	};
}

/** Reads a pull request's state into the cache its chip and card read. Never rejects. */
export async function preloadPullRequestPreview(url: string): Promise<void> {
	await queryClient.prefetchQuery(pullRequestPreviewQueryOptions(url));
}

export function usePullRequestPreview(url: string, fetch: boolean) {
	const scope = useContext(ChatPROwners);
	const owner = scope?.findPR(url);
	const session = owner?.session;
	const read = session
		? sessionScmSummaryQueryOptions(session.id, session.hostId, session.cloud?.orgId, scope?.baseUrl, session.autoInjectCI)
		: { ...pullRequestPreviewQueryOptions(url), enabled: true };
	const { data, isError, isFetching } = useQuery<PullRequestPreview | { prs: SessionPRSummary[] }>({
		...read, enabled: fetch && read.enabled,
	}, session ? undefined : queryClient);
	const summaries = data && "prs" in data ? data.prs : undefined;
	const matches = (item: SessionPRSummary) => samePRUrl(item.url, url) || samePRUrl(item.htmlUrl, url);
	const pr = owner && (summaries ? sessionPRDisplaySummaries(owner.session, summaries).find(matches) : owner.pr);
	const key = canonicalPRUrl(url) ?? url;
	const mergedNumber = scope?.merged?.get(key);
	useEffect(() => {
		if (!mergedNumber && pr?.state === "merged") scope?.rememberMerge(key, pr.number);
	}, [key, mergedNumber, pr, scope]);

	let preview = data && "state" in data ? data : undefined;
	if (pr) {
		const detailed = summaries?.some(matches);
		preview = {
			...pr, repo: prRepositoryFromUrl(url) ?? pr.repo,
			title: detailed ? pr.title : "",
			sourceBranch: detailed ? pr.sourceBranch : undefined,
			checks: pr.ci.state === "unknown" ? undefined : pr.ci.state,
		};
	}
	if (mergedNumber && preview?.state !== "merged") {
		preview = preview ? { ...preview, state: "merged", stateChangedAt: undefined } : {
			url, repo: prRepositoryFromUrl(url) ?? "", number: mergedNumber,
			state: "merged", title: "", additions: 0, deletions: 0, changedFiles: 0,
		};
	}
	const needsDetails = pr && (summaries || isError) && !isFetching &&
		(!preview?.title || (!pr.headSha && (!pr.sourceBranch || !pr.targetBranch)));
	return { data: preview, isError, needsDetails };
}

// A closed PR can be tracked without a stored title or diff. Only an open
// card with missing details should ask the daemon. Never take status or
// checks from that second read.
export function usePullRequestCardPreview(url: string) {
	const query = usePullRequestPreview(url, true);
	const queries = query.needsDetails ? [pullRequestPreviewQueryOptions(url)] : [];
	const [fallback] = useQueries({ queries }, queryClient);
	if (!query.data || !fallback?.data) return query;
	const { title, sourceBranch, targetBranch, additions, deletions, changedFiles } = fallback.data;
	return { ...query, data: {
		...query.data,
		title: query.data.title || title,
		sourceBranch: query.data.sourceBranch || sourceBranch,
		targetBranch: query.data.targetBranch || targetBranch,
		...(query.data.changedFiles === 0 && { additions, deletions, changedFiles }),
	} };
}
