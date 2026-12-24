import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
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

type ChatPRScope = {
	owners: ReadonlyMap<string, WorkspaceSession>;
	baseUrl?: string;
	merged: ReadonlySet<string>;
	rememberMerge: (url: string) => void;
};

export const ChatPROwners = createContext<ChatPRScope | undefined>(undefined);

export function useChatPROwners(current?: WorkspaceSession, sessions?: readonly WorkspaceSession[], summaries?: readonly SessionPRSummary[]) {
	const { settings } = useSettings(undefined, false);
	const baseUrl = settings?.cloudControlPlaneUrl;
	// A worker can leave the list while its card is open. Retain only the
	// irreversible merge fact, never its title, branches or session data.
	const hostId = current?.hostId ?? LOCAL_HOST;
	const orgId = current?.cloud?.orgId;
	const scope = JSON.stringify([baseUrl, hostId, orgId, current?.workspaceId]);
	const [merges, setMerges] = useState<{ scope: string; urls: ReadonlySet<string> }>();
	const owners = useMemo(() => {
		const owners = new Map<string, WorkspaceSession>();
		if (!current) return owners;
		function add(session: WorkspaceSession, prs: readonly { url: string; number: number; htmlUrl?: string }[]) {
			for (const pr of prs) {
				const url = canonicalPRUrl(pr.htmlUrl || pr.url);
				if (url?.startsWith("https://github.com/") && url.endsWith(`/pull/${pr.number}`) && !owners.has(url)) owners.set(url, session);
			}
		}
		// An orchestrator can list its entire project. Prefer the worker
		// whose sidebar actually owns the read, even for an archived worker.
		const orchestrator = isOrchestratorSession(current);
		if (!orchestrator) add(current, current.prs ?? []);
		for (const session of sessions ?? []) {
			if (session.id === current.id || isOrchestratorSession(session)) continue;
			if (session.cloud?.orgId !== orgId || (session.hostId ?? LOCAL_HOST) !== hostId) continue;
			add(session, session.prs ?? []);
		}
		if (orchestrator) add(current, current.prs ?? []);
		if (summaries) add(current, summaries);
		return owners;
	}, [hostId, orgId, current, sessions, summaries]);
	return useMemo(() => ({
		owners, baseUrl,
		merged: merges?.scope === scope ? merges.urls : new Set<string>(),
		rememberMerge: (url: string) => setMerges((previous) => {
			const urls = previous?.scope === scope ? previous.urls : undefined;
			return urls?.has(url) ? previous : { scope, urls: new Set(urls).add(url) };
		}),
	}), [baseUrl, owners, scope, merges]);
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
	const scope = useContext(ChatPROwners);
	const key = canonicalPRUrl(url) ?? url;
	const session = scope?.owners.get(key);
	const read = session
		? sessionScmSummaryQueryOptions(session.id, session.hostId, session.cloud?.orgId, scope?.baseUrl, session.autoInjectCI)
		: { ...pullRequestPreviewQueryOptions(url), enabled: true };
	const { data, isError, isFetching } = useQuery<PullRequestPreview | { prs: SessionPRSummary[] }>({
		...read, enabled: fetch && read.enabled,
	}, session ? undefined : queryClient);
	const summaries = data && "prs" in data ? data.prs : undefined;
	const matches = (item: SessionPRSummary) => samePRUrl(item.url, url) || samePRUrl(item.htmlUrl, url);
	const pr = session && sessionPRDisplaySummaries(session, summaries).find(matches);
	const merged = scope?.merged.has(key);
	useEffect(() => {
		if (pr?.state === "merged" && !merged) scope?.rememberMerge(key);
	}, [key, merged, pr?.state, scope]);

	let preview: PullRequestPreview | undefined = data && "state" in data ? data : undefined;
	if (pr) {
		// Fact-only placeholders carry the session title, not a PR title.
		const detailed = pr.headSha || summaries?.some(matches);
		preview = {
			...pr,
			title: detailed ? pr.title : "",
			sourceBranch: detailed ? pr.sourceBranch : undefined,
			repo: prRepositoryFromUrl(url) ?? pr.repo,
			checks: pr.ci.state === "unknown" ? undefined : pr.ci.state,
		};
	}
	if (merged && preview?.state !== "merged") {
		// During handoff there may be no standalone read yet. Show only
		// the public link identity and the merge until that read arrives.
		preview = preview ? { ...preview, state: "merged", stateChangedAt: undefined } : {
			url, repo: prRepositoryFromUrl(url) ?? "", number: Number(key.slice(key.lastIndexOf("/") + 1)),
			state: "merged", title: "", additions: 0, deletions: 0, changedFiles: 0,
		};
	}
	const needsDetails = Boolean(pr && (summaries || isError) && !isFetching &&
		(!preview?.title || (!pr.headSha && (!pr.sourceBranch || !pr.targetBranch))));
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
