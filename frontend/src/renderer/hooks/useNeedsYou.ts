import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import type { components } from "../../api/schema";
import { apiErrorCode } from "../lib/api-client";
import type { CloudCpNeedsYouList } from "../lib/cloud-cp/types";
import { ORCHESTRATOR_NEEDS_YOU_FEATURE } from "../lib/cloud-offering";
import { clientForSessionHost } from "../lib/host-clients";
import type { WorkspaceSession } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import type { OrchestratorTarget } from "./useProjectBot";

/** One thing the user has to do for one of an orchestrator's workers, in the order the daemon lists them. */
export type NeedsYouItem = Pick<components["schemas"]["NeedsYouItem"], "id" | "title" | "more" | "text" | "sessionId" | "sessionName" | "activityId" | "prUrl" | "since"> & {
	kind: Exclude<components["schemas"]["NeedsYouItem"]["kind"], "review">;
};

/** A reply in the chat clears an item without a change to the session list, so the list is also read on a timer. */
const NEEDS_YOU_REFRESH_MS = 10_000;

const NONE: NeedsYouItem[] = [];

/**
 * What the session list alone says waits for the user, for an orchestrator on
 * an older host or control plane. It has no question text and no wait
 * time, and cannot tell what the user already answered in the chat.
 */
export function needsYouFromSessions(sessions: readonly WorkspaceSession[]): NeedsYouItem[] {
	return sessions.filter((session) => session.isTerminated !== true).flatMap((session): NeedsYouItem[] => {
		if (session.kind === "orchestrator") return [];
		const base = { sessionId: session.id, sessionName: session.title || session.id };
		if (session.status === "needs_input") return [{ ...base, id: `question:${session.id}`, kind: "question" }];
		const failed: NeedsYouItem[] = session.provisionState === "failed"
			? [{ ...base, id: `failed:${session.id}`, kind: "failed", ...(session.provisionError ? { title: session.provisionError, text: session.provisionError } : {}) }]
			: [];
		return [...failed, ...session.prs.flatMap((pr): NeedsYouItem[] => {
			if (pr.state !== "open" || pr.ci !== "passing" || pr.reviewComments || pr.mergeability !== "mergeable") return [];
			if (pr.review === "review_required" || pr.review === "changes_requested") return [];
			return [{ ...base, id: `merge:${session.id}:${pr.url}`, kind: "merge", prUrl: pr.url, ...(pr.title ? { title: pr.title, text: pr.title } : {}) }];
		})];
	});
}

/** An older daemon or control plane still lists pull requests to review, which the list does not show. */
function isShown<T extends { kind: string }>(item: T): item is T & { kind: Exclude<T["kind"], "review"> } {
	return item.kind !== "review";
}

/** A Cloud question or permission request, by the id its card has in the session's chat. */
function fromCloud({ requestId, ...item }: CloudCpNeedsYouList["items"][number] & Pick<NeedsYouItem, "kind">): NeedsYouItem {
	return requestId ? { ...item, activityId: `cloud-${item.kind === "permission" ? "approval" : "input"}-${requestId}` } : item;
}

/** What a project's workers wait on the user for. Its daemon or control plane derives them, so every window and device shows the same. */
export function useNeedsYou(projectId: string, target: OrchestratorTarget, sessions: readonly WorkspaceSession[], enabled: boolean): NeedsYouItem[] {
	const queryClient = useQueryClient();
	const { cloudOrgId, hostId } = target;
	const { client: cloudClient, userId } = useCloudCp(Boolean(cloudOrgId));
	const offering = useCloudOffering(Boolean(cloudOrgId) && enabled, cloudOrgId);
	const active = enabled && (!cloudOrgId || offering.features.includes(ORCHESTRATOR_NEEDS_YOU_FEATURE));
	const owner = cloudOrgId ? `cloud:${cloudOrgId}:${userId ?? ""}` : hostId ?? "local";
	const { data, isError } = useQuery({
		queryKey: ["orchestrator-needs-you", owner, projectId],
		queryFn: async ({ signal }): Promise<NeedsYouItem[] | null> => {
			if (cloudOrgId) return (await cloudClient.listNeedsYou(cloudOrgId, projectId, { signal })).items.filter(isShown).map(fromCloud);
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{id}/needs-you", { params: { path: { id: projectId } }, signal });
			if (apiErrorCode(error) === "ROUTE_NOT_FOUND") return null;
			if (error) throw error;
			return (data.items ?? []).filter(isShown);
		},
		refetchInterval: NEEDS_YOU_REFRESH_MS,
		retry: false,
		staleTime: 0,
		enabled: active,
	});
	const read = useRef(sessions);
	useEffect(() => {
		if (read.current === sessions) return;
		read.current = sessions;
		if (active) void queryClient.invalidateQueries({ queryKey: ["orchestrator-needs-you", owner, projectId] }, { cancelRefetch: false });
	}, [active, owner, projectId, queryClient, sessions]);
	const derived = cloudOrgId ? !active || (isError && !data) : data === null;
	const stale = Boolean(cloudOrgId) && isError;
	return useMemo(() => {
		if (!enabled) return NONE;
		if (derived) return needsYouFromSessions(sessions);
		const items = data ?? NONE;
		return stale ? [...items, ...needsYouFromSessions(sessions).filter((row) => !items.some((item) => item.sessionId === row.sessionId))] : items;
	}, [data, derived, enabled, sessions, stale]);
}
