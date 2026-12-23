import { hashKey, replaceEqualDeep, useQuery, type Query } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { LOCAL_HOST } from "../lib/hosts";
import { queryClient } from "../lib/query-client";

export type PullRequestPreview = components["schemas"]["PRPreviewResponse"];

// The daemon keeps a read for two minutes; a chat open longer rereads on hover.
const PR_PREVIEW_STALE_MS = 2 * 60_000;
const PR_PREVIEW_CACHE_MS = 30 * 60_000;

function githubPullRequestUrl(href: string) {
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return undefined;
	}
	if (url.origin !== "https://github.com" || url.username || url.password) return undefined;
	const match = /^\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/0*([1-9]\d*)(?:\/|$)/i.exec(url.pathname);
	return match ? `https://github.com/${match[1].toLowerCase()}/pull/${match[2]}` : undefined;
}

export function pullRequestPreviewQueryKey(url: string) {
	return ["pr-preview", githubPullRequestUrl(url) ?? url] as const;
}

type PRFact = Pick<PullRequestPreview, "url" | "number" | "state" | "stateChangedAt"> & { htmlUrl?: string };
type SessionFacts = { prs?: PRFact[] };

// The inspector can learn about a merge from a session list before its
// detailed SCM summary arrives. Read only the cache shapes carrying PRs.
function sessionPRs({ queryKey: [root, host, part], state: { data } }: Query): PRFact[] {
	if (!data) return [];
	// Connected daemons can report on their own sessions, but cannot set
	// the final state of a preview shared across this Desktop's chats.
	if (root === "session-scm-summary" && host !== LOCAL_HOST) return [];
	switch (root) {
		case "cloud-session-scm-summary":
		case "session-scm-summary":
		case "session":
		case "cloud-session":
			return (data as SessionFacts).prs ?? [];
		case "cloud-session-pull-requests":
			return (data as { pullRequests: PRFact[] }).pullRequests ?? [];
		case "cloud-sessions":
		case "cloud-session-children":
			return sessionListPRs(data);
		case "cloud-shared-workspaces":
		case "workspaces":
			if (part !== undefined || !Array.isArray(data)) return [];
			return data.flatMap((workspace) => sessionListPRs(workspace.sessions));
		default:
			return [];
	}
}

function sessionListPRs(data: unknown): PRFact[] {
	return Array.isArray(data) ? data.flatMap((session: SessionFacts) => session.prs ?? []) : [];
}

function mergedUrl(pr: PRFact) {
	if (pr.state !== "merged") return undefined;
	const url = githubPullRequestUrl(pr.htmlUrl || pr.url);
	return url?.endsWith(`/pull/${pr.number}`) ? url : undefined;
}

const cache = queryClient.getQueryCache();
// Only a GitHub merge is irreversible. Remember it for the lifetime of the
// preview query even if the owning session disappears mid-request. A null
// timestamp means merged at an unknown time, never the PR's opening time.
const pendingMerges = new WeakMap<Query, string | null>();

// Invalidating alone would ask the daemon for the same two-minute-old
// snapshot. Reconcile both arrival orders without fetching or seeding cards
// for PRs that the daemon has not read.
cache.subscribe((event) => {
	if (event.type !== "updated") return;
	const [root, previewUrl] = event.query.queryKey;
	if (root === "pr-preview" && event.action.type === "fetch" && !event.query.state.data) {
		for (const source of cache.getAll()) {
			const merge = sessionPRs(source).find((pr) => mergedUrl(pr) === previewUrl);
			if (merge) {
				pendingMerges.set(event.query, merge.stateChangedAt ?? null);
				break;
			}
		}
		return;
	}
	if (event.action.type !== "success") return;
	for (const pr of sessionPRs(event.query)) {
		const url = mergedUrl(pr);
		if (!url) continue;
		const key = ["pr-preview", url] as const;
		const query = cache.get(hashKey(key));
		if (!query) continue;
		const cached = query.state.data as PullRequestPreview | undefined;
		if (!cached) {
			pendingMerges.set(query, pr.stateChangedAt ?? pendingMerges.get(query) ?? null);
			continue;
		}
		if (cached.state === "merged" && (cached.stateChangedAt || !pr.stateChangedAt)) continue;
		queryClient.setQueryData(key, { ...cached, state: "merged", stateChangedAt: pr.stateChangedAt }, { updatedAt: query.state.dataUpdatedAt });
	}
});

function pullRequestPreviewQueryOptions(url: string) {
	const queryKey = pullRequestPreviewQueryKey(url);
	return {
		queryKey,
		queryFn: async ({ signal }: { signal: AbortSignal }): Promise<PullRequestPreview> => {
			const { data, error } = await apiClient.GET("/api/v1/pr-preview", { params: { query: { url } }, signal });
			if (error) throw apiErrorException(error, "Could not read the pull request");
			return data;
		},
		structuralSharing: (previous: unknown, next: unknown) => {
			const cached = previous as PullRequestPreview | undefined;
			const incoming = next as PullRequestPreview;
			// A preload started before the merge may still return Open.
			if (incoming.state !== "merged") {
				if (cached?.state === "merged") return cached;
				const query = cache.get(hashKey(queryKey));
				const stateChangedAt = query && pendingMerges.get(query);
				if (stateChangedAt !== undefined) return { ...incoming, state: "merged", stateChangedAt };
			}
			return replaceEqualDeep(previous, next);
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

/**
 * A GitHub pull request's state and summary, read through the daemon. The
 * chip only watches the cache, which the on-screen preload fills; `fetch`
 * (an open hover card) reads it when it is missing or stale. Uses the shared
 * queryClient directly, so it works outside a QueryClientProvider.
 */
export function usePullRequestPreview(url: string, fetch: boolean) {
	return useQuery({ ...pullRequestPreviewQueryOptions(url), enabled: fetch }, queryClient);
}
