import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { CloudCpError, type CloudCpSession } from "../lib/cloud-cp";
import { canonicalPRUrl, samePRUrl } from "../lib/pr-display";
import { parsePullRequestQuery } from "../lib/pull-request-query";
import { CLOUD_PROJECT_KIND, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { useCloudOrg } from "./useCloudOrg";
import { olderCloudSessionsQueryKey, toCloudWorkspaceSession, updateOlderCloudSessions, useCloudSessionQuery, useSharedCloudWorkspacesQuery } from "./useWorkspaceQuery";

const GITHUB_PULL_REQUEST = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/[1-9]\d*$/;
const CLOUD_SESSION_SEARCH_MIN_CHARS = 2;
const CLOUD_SESSION_SEARCH_MAX_CHARS = 200;
const CLOUD_SESSION_SEARCH_LIMIT = 50;

/** The caller may not read it, as opposed to it could not be read just now. */
export function isCloudAccessDenied(error: unknown): boolean {
	return error instanceof CloudCpError && (error.status === 403 || error.status === 404);
}

function retryCloudRead(failures: number, error: Error): boolean {
	return failures < 1 && !(error instanceof CloudCpError && error.status >= 400 && error.status < 500);
}

function namePullRequest(sessions: CloudCpSession[], url: string): CloudCpSession[] {
	return sessions.filter((session) => session.prs?.some((pr) => samePRUrl(pr.url, url)));
}

/** A looked-up session in its listed project, or with that project's id alone when it is not listed. */
function asWorkspaceSession(session: CloudCpSession, workspaces: readonly WorkspaceSummary[], orgId: string): WorkspaceSession {
	const project = workspaces.find((workspace) => workspace.kind === CLOUD_PROJECT_KIND && workspace.cloudOrgId === orgId && workspace.id === session.projectId);
	return toCloudWorkspaceSession(session, { id: session.projectId, displayName: project?.name ?? "", orchestratorMode: project?.cloudOrchestratorMode }, orgId);
}

/**
 * The live Cloud sessions that own a pull request, asked of the control plane
 * by the pull request itself, so one idle for longer than every loaded session
 * is found too.
 */
export function useCloudPullRequestSessions(url: string, workspaces: readonly WorkspaceSummary[]) {
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const orgId = useCloudOrg().org?.id;
	const pullRequest = canonicalPRUrl(url) ?? "";
	const query = useQuery({
		queryKey: ["cloud-pull-request-sessions", baseUrl, userId, orgId ?? "", pullRequest],
		enabled: ready && orgId !== undefined && GITHUB_PULL_REQUEST.test(pullRequest),
		staleTime: 5_000,
		// An answer from an earlier hover could name a session the claim has left.
		gcTime: 10_000,
		retry: retryCloudRead,
		queryFn: async ({ signal }): Promise<CloudCpSession[]> => {
			if (orgId === undefined) return [];
			const { items } = await client.listSessions(orgId, { pullRequest, archived: "exclude", limit: 100 }, { signal });
			const owners = namePullRequest(items, pullRequest);
			// A control plane that predates the filter answers with its newest page.
			if (owners.length === items.length) {
				const found = new Map(owners.map((session) => [session.id, session]));
				updateOlderCloudSessions(queryClient, olderCloudSessionsQueryKey(baseUrl, orgId, userId), (older) => older.map((session) => found.get(session.id)
					?? (namePullRequest([session], pullRequest).length > 0 ? { ...session, prs: session.prs?.filter((pr) => !samePRUrl(pr.url, pullRequest)) } : session)));
			}
			return owners;
		},
	});
	const found = query.data;
	const sessions = useMemo(
		() => (ready && orgId !== undefined ? found ?? [] : []).map((session) => asWorkspaceSession(session, workspaces, orgId ?? "")),
		[found, orgId, ready, workspaces],
	);
	return { sessions, failed: query.isError && !isCloudAccessDenied(query.error), retrying: query.isFetching, retry: query.refetch };
}

/** What the control plane is asked for a typed search: a pasted pull request by its URL, anything else as words. */
function cloudSessionSearch(typed: string): { pullRequest: string } | { q: string } | undefined {
	const named = parsePullRequestQuery(typed);
	if (named?.url && named.words.length === 0) return GITHUB_PULL_REQUEST.test(named.url) ? { pullRequest: named.url } : undefined;
	const q = named && !named.url ? [`${named.repository ?? ""}#${named.number}`, ...named.words].join(" ") : typed.trim();
	return q.length >= CLOUD_SESSION_SEARCH_MIN_CHARS && q.length <= CLOUD_SESSION_SEARCH_MAX_CHARS ? { q } : undefined;
}

/** What a search found, and for which control plane, account and organization. */
export type FoundCloudSessions = { scope: string; sessions: CloudCpSession[] };

/** Sessions of the person's Cloud organization that match a search, however long ago they were active. */
export function useCloudSessionSearch(typed: string, enabled: boolean) {
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const orgId = useCloudOrg().org?.id;
	const search = cloudSessionSearch(typed);
	const active = enabled && ready && orgId !== undefined && search !== undefined;
	const query = useQuery({
		queryKey: ["cloud-session-search", baseUrl, userId, orgId ?? "", search],
		enabled: active,
		staleTime: 10_000,
		gcTime: 30_000,
		retry: retryCloudRead,
		queryFn: async ({ signal }): Promise<CloudCpSession[]> =>
			orgId === undefined ? [] : (await client.listSessions(orgId, { ...search, limit: CLOUD_SESSION_SEARCH_LIMIT }, { signal })).items,
	});
	// A 429 rests quietly, as Cloud chat search does: the loaded sessions still show.
	const failed = active && query.isError && !isCloudAccessDenied(query.error) && !(query.error instanceof CloudCpError && query.error.status === 429);
	return { orgId, scope: ready && orgId !== undefined ? `${baseUrl}|${userId}|${orgId}` : "", sessions: active ? query.data : undefined, searching: active && query.isFetching, failed };
}

/** Workspaces with the searched sessions their lists have not loaded. A project that is not listed gets no row. */
export function withFoundCloudSessions(workspaces: WorkspaceSummary[], found: FoundCloudSessions | undefined, orgId: string | undefined): WorkspaceSummary[] {
	if (!found?.sessions.length || orgId === undefined) return workspaces;
	return workspaces.map((workspace) => {
		if (workspace.kind !== CLOUD_PROJECT_KIND || workspace.shared || workspace.cloudOrgId !== orgId) return workspace;
		const listed = new Set(workspace.sessions.map((session) => session.id));
		const missing = found.sessions.filter((session) => session.projectId === workspace.id && !listed.has(session.id));
		return missing.length === 0 ? workspace : { ...workspace, sessions: [...workspace.sessions, ...missing.map((session) => asWorkspaceSession(session, workspaces, orgId))] };
	});
}

export type LinkedCloudSession = { session?: WorkspaceSession; isLoading: boolean; denied: boolean; failed: boolean; retry?: () => void };

/**
 * One linked session read by its id, for a link to a session or artifact no
 * list has loaded. With `follow`, it is read again while shown, and a lost
 * connection keeps what the last read gave; losing access never does.
 */
export function useLinkedCloudSession(target: { projectId: string; sessionId: string } | undefined, enabled: boolean, follow = false): LinkedCloudSession {
	const { ready, loading } = useCloudCp(enabled);
	const { org, isLoading: orgLoading } = useCloudOrg(enabled);
	const shared = useSharedCloudWorkspacesQuery({ enabled: false }).data;
	const sharedSession = enabled && ready
		? shared?.find((workspace) => workspace.id === target?.projectId)?.sessions.find((session) => session.id === target?.sessionId)
		: undefined;
	const wanted = enabled && target !== undefined && !sharedSession;
	const lookup = useCloudSessionQuery(org?.id, target?.sessionId ?? "", wanted, follow, true);
	const refused = lookup.isError && (!follow || isCloudAccessDenied(lookup.error));
	const found = !refused && org && lookup.data?.projectId === target?.projectId && lookup.data?.orgId === org.id ? lookup.data : undefined;
	const session = useMemo(() => (found && org ? asWorkspaceSession(found, [], org.id) : undefined), [found, org]);
	if (sharedSession) return { session: sharedSession, isLoading: false, denied: false, failed: false };
	if (!wanted) return { isLoading: false, denied: false, failed: false };
	return {
		session,
		isLoading: loading || orgLoading || lookup.isLoading,
		denied: lookup.isError ? isCloudAccessDenied(lookup.error) : lookup.isSuccess && !session,
		failed: lookup.isError && !session && !isCloudAccessDenied(lookup.error),
		retry: () => void lookup.refetch(),
	};
}
