import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import type { CloudCpSessionChild, CloudCpSessionPullRequest } from "../lib/cloud-cp";
import { mockOrchestratorChildren } from "../lib/mock-data";
import { usesPreviewWorkspaceData } from "../lib/preview-mode";
import {
	type AgentProvider,
	type PRState,
	type PullRequestFacts,
	type SessionActivity,
	type SessionStatus,
	toAgentProvider,
	toSessionActivity,
	toSessionStatus,
	type WorkspaceSession,
} from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { useCloudOrg } from "./useCloudOrg";
import { cloudPoll } from "../lib/cloud-poll";
import { beginOrgSessionsRead } from "../lib/cloud-cp/org-sessions-hub";
import { useFollowOrgSessions } from "./useFollowOrgSessions";

export const orchestratorChildrenQueryKey = ["cloud-session-children"] as const;

/**
 * One worker session as the orchestrator inspector renders it. Structurally
 * compatible with the session shape getSessionStatusDotView consumes, so the
 * sidebar's status-dot presentation applies unchanged.
 */
export type OrchestratorChildView = {
	id: string;
	title: string;
	provider: AgentProvider;
	status: SessionStatus;
	activity: SessionActivity | null;
	isTerminated: boolean;
	updatedAt: string;
	prs: PullRequestFacts[];
	/** The worker's branch, for search and Copy branch. */
	branch: string;
	/** Why the worker has not started yet; `capacity_unavailable` while it is queued for cloud capacity. */
	startupError?: { code: string; message: string; at: string };
	/** `terminated` once AO stopped trying to start it. */
	runtimeState?: string;
};

function toPullRequestFacts(pr: CloudCpSessionPullRequest): PullRequestFacts {
	return {
		url: pr.url,
		number: pr.number,
		state: pr.state as PRState,
		ci: pr.ci,
		review: pr.review,
		mergeability: pr.mergeability,
		failingChecks: pr.failingChecks,
		reviewComments: pr.reviewComments,
		updatedAt: pr.updatedAt,
	};
}

export function toOrchestratorChildView(child: CloudCpSessionChild): OrchestratorChildView {
	return {
		id: child.id,
		title: child.displayName || child.id,
		provider: toAgentProvider(child.harness),
		status: toSessionStatus(child.status, child.isTerminated),
		activity: toSessionActivity({ state: child.activityState }) ?? null,
		isTerminated: child.isTerminated,
		updatedAt: child.updatedAt,
		prs: child.prs.map(toPullRequestFacts),
		branch: child.branch,
		startupError: child.startupError ? { code: child.startupError.code, message: child.startupError.message, at: child.startupError.at } : undefined,
		runtimeState: child.runtimeState,
	};
}

/** Live children first (server order: newest activity first), history last. */
export function sortChildViews(children: OrchestratorChildView[]): OrchestratorChildView[] {
	return [...children].sort((a, b) => Number(a.isTerminated) - Number(b.isTerminated));
}

/**
 * The sessions a cloud orchestrator spawned, for the inspector's Workers
 * section. Enabled only for cloud orchestrator sessions; polls on the same
 * cadence as the cloud session list so status and PR chips track the board.
 * In browser preview mode the demo orchestrator serves mock children so the
 * section is designable without a control plane.
 */
export function useOrchestratorChildren(session: WorkspaceSession) {
	const { client, ready, baseUrl } = useCloudCp();
	const { org } = useCloudOrg();
	const orgId = session.cloud?.orgId ?? org?.id;
	const preview = usesPreviewWorkspaceData && session.kind === "orchestrator";
	const enabled = preview || (ready && session.kind === "orchestrator" && session.cloud !== undefined && orgId !== undefined);
	const followStartedAt = useRef(0);
	// The children are sessions of the organization, so its list's stream
	// announces a change to their fields, board lane and phrase: they are read
	// again as soon as the list is, and the timer below is the fallback.
	useFollowOrgSessions(baseUrl, orgId, [...orchestratorChildrenQueryKey, baseUrl, orgId ?? "", session.id], enabled && !preview, followStartedAt);
	return useQuery({
		queryKey: [...orchestratorChildrenQueryKey, baseUrl, orgId ?? "", session.id],
		enabled,
		retry: 1,
		queryFn: async (): Promise<OrchestratorChildView[]> => {
			if (preview) {
				return sortChildViews((mockOrchestratorChildren[session.id] ?? []).map(toOrchestratorChildView));
			}
			if (orgId === undefined) return [];
			followStartedAt.current = beginOrgSessionsRead();
			// First page only (control-plane max page size), matching the cloud
			// session list's pagination stance.
			const response = await client.listSessionChildren(orgId, session.id, { limit: 100 });
			return sortChildViews(response.items.map(toOrchestratorChildView));
		},
		// A notification about a child reads them at once (useCloudNotifications).
		refetchInterval: (query) => cloudPoll(query, preview ? false : 30_000),
	});
}
