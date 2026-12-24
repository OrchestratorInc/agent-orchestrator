import { createContext, useContext, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { LOCAL_HOST } from "../lib/hosts";
import { isOrchestratorSession, type WorkspaceSession } from "../types/workspace";
import { sessionScmSummaryQueryOptions, type SessionPRSummary } from "./useSessionScmSummary";
import { useSettings } from "./useSettings";
import { canonicalPRUrl, prRepositoryFromUrl, samePRUrl, sessionPRDisplaySummaries } from "../lib/pr-display";
import { queryClient } from "../lib/query-client";

export type PullRequestPreview = components["schemas"]["PRPreviewResponse"];

// The daemon keeps a read for two minutes; a chat open longer rereads on hover.
const PR_PREVIEW_STALE_MS = 2 * 60_000;
const PR_PREVIEW_CACHE_MS = 30 * 60_000;

// A chat gets only the sessions visible in its own local or Cloud scope.
// The index holds references, never another copy of a PR's state.
type Source = { session: WorkspaceSession; baseUrl?: string };
export const ChatPROwners = createContext<ReadonlyMap<string, Source>>(new Map());

export function useChatPROwners(current?: WorkspaceSession, sessions?: readonly WorkspaceSession[], summaries?: readonly SessionPRSummary[]) {
	const { settings } = useSettings(undefined, false);
	const baseUrl = settings?.cloudControlPlaneUrl;
	return useMemo(() => {
		const owners = new Map<string, Source>();
		if (!current) return owners;
		function add(session: WorkspaceSession, prs: readonly { url: string; number: number; htmlUrl?: string }[]) {
			for (const pr of prs) {
				const url = canonicalPRUrl(pr.htmlUrl || pr.url);
				if (url?.startsWith("https://github.com/") && url.endsWith(`/pull/${pr.number}`) && !owners.has(url)) owners.set(url, { session, baseUrl });
			}
		}
		// An orchestrator can list its entire project. Prefer the worker
		// whose sidebar actually owns the read, even for an archived worker.
		const orchestrator = isOrchestratorSession(current);
		if (!orchestrator) add(current, current.prs ?? []);
		for (const session of sessions ?? []) {
			if (session.id === current.id || isOrchestratorSession(session)) continue;
			if (session.cloud?.orgId !== current.cloud?.orgId || (session.hostId ?? LOCAL_HOST) !== (current.hostId ?? LOCAL_HOST)) continue;
			add(session, session.prs ?? []);
		}
		if (orchestrator) add(current, current.prs ?? []);
		if (summaries) add(current, summaries);
		return owners;
	}, [baseUrl, current, sessions, summaries]);
}

export function pullRequestPreviewQueryKey(url: string) {
	return ["pr-preview", canonicalPRUrl(url) ?? url] as const;
}

function pullRequestPreviewQueryOptions(url: string) {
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

// A chip is a passive observer. On hover, ask for details only if stale.
// Switching query keys also isolates any standalone preview still in flight.
export function usePullRequestPreview(url: string, fetch: boolean) {
	const source = useContext(ChatPROwners).get(canonicalPRUrl(url) ?? url);
	const session = source?.session;
	const read = session
		? sessionScmSummaryQueryOptions(session.id, session.hostId, session.cloud?.orgId, source.baseUrl, session.autoInjectCI)
		: { ...pullRequestPreviewQueryOptions(url), enabled: true };
	const { data, isError } = useQuery<PullRequestPreview | { prs: SessionPRSummary[] }>({
		...read, enabled: fetch && read.enabled,
	}, session ? undefined : queryClient);
	if (!session) return { data: data && "state" in data ? data : undefined, isError };

	const summaries = data && "prs" in data ? data.prs : undefined;
	const pr = sessionPRDisplaySummaries(session, summaries).find((item) => samePRUrl(item.url, url) || samePRUrl(item.htmlUrl, url));
	if (!pr) return { data: undefined, isError };
	// A fact-only summary uses the task title and workspace as placeholders.
	const preview: PullRequestPreview = {
		...pr,
		title: pr.headSha ? pr.title : "",
		repo: prRepositoryFromUrl(url) ?? pr.repo,
		checks: pr.ci.state === "unknown" ? undefined : pr.ci.state,
	};
	return { data: preview, isError };
}
