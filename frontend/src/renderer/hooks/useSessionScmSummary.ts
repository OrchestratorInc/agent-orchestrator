import type { PROpener } from "@aoagents/product-ui";
import { hashKey, useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { useMemo } from "react";
import type { components } from "../../api/schema";
import { useRemoteEventsConnected } from "../lib/events-connection";
import { apiClient } from "../lib/api-client";
import { clientForHost } from "../lib/host-clients";
import { LOCAL_HOST } from "../lib/hosts";
import { canonicalPRUrl, newerPRState, noPRDetails } from "../lib/pr-display";
import type { CloudCpPullRequestMergeAccess, CloudCpPullRequestSummary } from "../lib/cloud-cp";
import { createRendererCloudCpClient } from "../lib/cloud-cp/renderer-client";
import { useCloudSessionEventListener } from "./useCloudSessionEvents";
import { useSettings } from "./useSettings";

// openedBy only comes from AO Cloud, which names the person behind a PR its
// GitHub App opened for them; so does mergeAccess, who may merge it and where.
export type SessionPRSummary = components["schemas"]["SessionPRSummary"] & { openedBy?: PROpener; mergeAccess?: CloudCpPullRequestMergeAccess; unavailableSections?: string[] };
export type SessionPRReference = components["schemas"]["SessionPRReference"];

export const sessionScmSummaryQueryKey = (sessionId?: string, hostId?: string) =>
	sessionId ? (["session-scm-summary", hostId ?? LOCAL_HOST, sessionId] as const) : (["session-scm-summary"] as const);

export async function fetchSessionScmSummary(sessionId: string, hostId?: string) {
	const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).GET("/api/v1/sessions/{sessionId}/pr", {
		params: { path: { sessionId } },
	});
	if (error) throw error;
	return { prs: data?.prs ?? [], linkedPrs: data?.linkedPrs ?? [] };
}

export function cloudPRSummaryToSessionPRSummary(
	pr: CloudCpPullRequestSummary,
	autoInjectCI: boolean,
): SessionPRSummary {
	return {
		...noPRDetails(),
		...pr,
		provider: pr.provider === "gitlab" ? "gitlab" : "github",
		repo: pr.repository,
		ci: { ...pr.ci, checks: [], autoInjectCI },
		review: pr.review,
		mergeability: {
			...pr.mergeability,
			prUrl: pr.mergeability.pullRequestUrl,
		},
	};
}

async function fetchCloudSummary(sessionId: string, orgId: string, baseUrl: string, autoInjectCI: boolean) {
	const client = createRendererCloudCpClient(baseUrl);
	const response = await client.listSessionPullRequests(orgId, sessionId);
	return {
		prs: response.pullRequests.map((pr) => cloudPRSummaryToSessionPRSummary(pr, autoInjectCI)),
		linkedPrs: (response.linkedPullRequests ?? []).map((pr): SessionPRReference => ({
			host: "github.com", number: pr.number, provider: "github", repo: pr.repository, url: pr.url,
		})),
	};
}

// The sidebar, chat and prefetch share one read. Live refresh belongs to
// useSessionScmSummary, so displaying links cannot open streams or poll.
export function sessionScmSummaryQueryOptions(sessionId: string, hostId?: string, cloudOrgId?: string, baseUrl = "", autoInjectCI = false) {
	const queryKey = cloudOrgId
		? ["cloud-session-scm-summary", baseUrl, cloudOrgId, sessionId] as const
		: sessionScmSummaryQueryKey(sessionId, hostId);
	return {
		queryKey,
		enabled: Boolean(sessionId && (!cloudOrgId || baseUrl)),
		retry: 1,
		queryFn: async ({ client }: { client: QueryClient }) => {
			const result = await (cloudOrgId
				? fetchCloudSummary(sessionId, cloudOrgId, baseUrl, autoInjectCI)
				: fetchSessionScmSummary(sessionId, hostId));
			// A confirmed action can update the sidebar while this read is
			// in flight. Keep newer state only for PRs still in the response.
			const cached = client.getQueryData<SessionScmSummaryData>(queryKey);
			if (!cached?.prs.length) return result;
			const current = new Map(cached.prs.map((pr) => [canonicalPRUrl(pr.url) ?? pr.url, pr]));
			const prs = result.prs.map((pr) => {
				const previous = current.get(canonicalPRUrl(pr.url) ?? pr.url);
				if (!previous || previous.state === pr.state || !newerPRState(previous, pr)) return pr;
				return { ...pr, state: previous.state, stateChangedAt: previous.stateChangedAt, updatedAt: previous.updatedAt };
			});
			return { ...result, prs };
		},
	};
}

type SessionScmSummaryData = { prs: SessionPRSummary[]; linkedPrs: SessionPRReference[] };

/** Cache only, never watches or fetches: for lists too long for a live hook per row. */
export function cachedSessionPRSummaries(
	queryClient: QueryClient,
	session: { id: string; hostId?: string; cloud?: { orgId?: string } },
): SessionPRSummary[] | undefined {
	const orgId = session.cloud?.orgId;
	if (!orgId) return queryClient.getQueryData<SessionScmSummaryData>(sessionScmSummaryQueryKey(session.id, session.hostId))?.prs;
	// A Cloud summary is keyed by the control plane's URL as well.
	for (const [key, data] of queryClient.getQueriesData<SessionScmSummaryData>({ queryKey: ["cloud-session-scm-summary"] })) {
		if (data && key[2] === orgId && key[3] === session.id) return data.prs;
	}
	return undefined;
}

/** How long the SCM events a Cloud session's stream delivers are folded into one refresh. */
export const CLOUD_SCM_REFRESH_DELAY_MS = 500;

interface CloudScmRefresh {
	timer?: ReturnType<typeof setTimeout>;
	running: boolean;
	again: boolean;
}

const cloudScmRefreshes = new WeakMap<QueryClient, Map<string, CloudScmRefresh>>();

/**
 * Re-reads a Cloud session's pull requests after SCM events on its stream,
 * once per burst rather than once per event. A stream that opens with nothing
 * to resume from replays the session's history, one scm.updated for every
 * refresh of every pull request it ever held, and every mounted view of the
 * session hears each one. Invalidating per event started a request per event
 * and view: invalidateQueries cancels a read in flight, but only in the
 * renderer; the main process completes every request (cloudCpFetch). On
 * 2026-11-16 one orchestrator view sent 1,873 reads in 3 s and stalled the
 * control plane. Events are folded for CLOUD_SCM_REFRESH_DELAY_MS, and reads
 * never overlap: one already under way finishes, then one more read starts,
 * so the result still reflects every event folded in.
 */
export function scheduleCloudScmRefresh(queryClient: QueryClient, queryKey: QueryKey): void {
	let refreshes = cloudScmRefreshes.get(queryClient);
	if (!refreshes) {
		refreshes = new Map();
		cloudScmRefreshes.set(queryClient, refreshes);
	}
	const id = hashKey(queryKey);
	let refresh = refreshes.get(id);
	if (!refresh) {
		refresh = { running: false, again: false };
		refreshes.set(id, refresh);
	}
	if (refresh.running) {
		refresh.again = true;
		return;
	}
	if (refresh.timer !== undefined) return;
	const pending = refresh;
	const all = refreshes;
	pending.timer = setTimeout(() => {
		pending.timer = undefined;
		pending.running = true;
		void runCloudScmRefresh(queryClient, queryKey).finally(() => {
			pending.running = false;
			if (pending.again) {
				pending.again = false;
				scheduleCloudScmRefresh(queryClient, queryKey);
			} else if (pending.timer === undefined) {
				all.delete(id);
			}
		});
	}, CLOUD_SCM_REFRESH_DELAY_MS);
}

async function runCloudScmRefresh(queryClient: QueryClient, queryKey: QueryKey): Promise<void> {
	// A read under way may predate the events; let it finish, then read again.
	if (queryClient.getQueryState(queryKey)?.fetchStatus === "fetching") {
		await queryClient.refetchQueries({ queryKey, exact: true }, { cancelRefetch: false }).catch(() => undefined);
	}
	await queryClient.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false });
}

const PULL_REQUEST_EVENT_TYPES: readonly string[] = ["scm.updated", "pull_request.created", "pull_request.claimed"];

export function useSessionScmSummary(
	sessionId?: string,
	enabled = true,
	cloudOrgId?: string,
	cloudAutoInjectCI = false,
	hostId?: string,
) {
	const streaming = useRemoteEventsConnected(hostId);
	const { settings } = useSettings(undefined, Boolean(cloudOrgId));
	const baseUrl = settings?.cloudControlPlaneUrl ?? "";
	const queryClient = useQueryClient();
	const read = useMemo(
		() => sessionScmSummaryQueryOptions(sessionId ?? "", hostId, cloudOrgId, baseUrl, cloudAutoInjectCI),
		[baseUrl, cloudAutoInjectCI, cloudOrgId, hostId, sessionId],
	);
	// The session's shared event stream says when its pull requests change.
	useCloudSessionEventListener({
		baseUrl,
		orgId: cloudOrgId,
		sessionId,
		enabled,
		types: PULL_REQUEST_EVENT_TYPES,
		onEvent: (event) => {
			if (PULL_REQUEST_EVENT_TYPES.includes(event.type)) scheduleCloudScmRefresh(queryClient, read.queryKey);
		},
		onSkip: () => scheduleCloudScmRefresh(queryClient, read.queryKey),
	});
	return useQuery<SessionScmSummaryData>({
		...read,
		enabled: enabled && read.enabled,
		refetchInterval: ({ state }) => {
			if (!hostId) return state.status === "error" ? 5_000 : false;
			if (streaming && !cloudOrgId && state.status === "success" && state.data && !state.data.prs.length && !state.data.linkedPrs.length) return false;
			return 15_000;
		},
	});
}
