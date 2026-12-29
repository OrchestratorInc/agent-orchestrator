import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import type { components } from "../../api/schema";
import { apiErrorCode } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import type { WorkspaceSession } from "../types/workspace";
import type { OrchestratorTarget } from "./useProjectBot";

/** One thing the user has to do for an orchestrator or one of its workers, in the order the daemon lists them. */
export type NeedsYouItem = Pick<components["schemas"]["NeedsYouItem"], "id" | "kind" | "title" | "more" | "text" | "sessionId" | "sessionName" | "fromOrchestrator" | "activityId" | "prUrl" | "since">;

/** A reply in the chat clears an item without a change to the session list, so the list is also read on a timer. */
const NEEDS_YOU_REFRESH_MS = 10_000;

const NONE: NeedsYouItem[] = [];

/**
 * What the session list alone says waits for the user, for an orchestrator in
 * Orchestrator Cloud or on an older host. It has no question text and no wait
 * time, and cannot tell what the user already answered in the chat.
 */
export function needsYouFromSessions(sessions: readonly WorkspaceSession[], homeSessionId: string | undefined): NeedsYouItem[] {
	return sessions.filter((session) => session.isTerminated !== true).flatMap((session): NeedsYouItem[] => {
		const own = session.id === homeSessionId;
		if (!own && session.kind === "orchestrator") return [];
		const base = { sessionId: session.id, sessionName: session.title || session.id };
		if (session.status === "needs_input") return [{ ...base, id: `question:${session.id}`, kind: "question", ...(own ? { fromOrchestrator: true } : {}) }];
		if (own) return [];
		const failed: NeedsYouItem[] = session.provisionState === "failed"
			? [{ ...base, id: `failed:${session.id}`, kind: "failed", ...(session.provisionError ? { title: session.provisionError, text: session.provisionError } : {}) }]
			: [];
		return [...failed, ...session.prs.flatMap((pr): NeedsYouItem[] => {
			if (pr.state !== "open" || pr.ci !== "passing" || pr.reviewComments) return [];
			const kind = pr.review === "review_required" ? "review" : pr.mergeability === "mergeable" && pr.review !== "changes_requested" ? "merge" : undefined;
			return kind ? [{ ...base, id: `${kind}:${session.id}:${pr.url}`, kind, prUrl: pr.url, ...(pr.title ? { title: pr.title, text: pr.title } : {}) }] : [];
		})];
	});
}

/** The open items of a project's orchestrator. Its daemon derives them, so every window and device shows the same. */
export function useNeedsYou(projectId: string, target: OrchestratorTarget, sessions: readonly WorkspaceSession[], homeSessionId: string | undefined, enabled: boolean): NeedsYouItem[] {
	const queryClient = useQueryClient();
	const hostId = target.hostId;
	const active = enabled && !target.cloudOrgId;
	const { data } = useQuery({
		queryKey: ["orchestrator-needs-you", hostId ?? "local", projectId],
		queryFn: async ({ signal }): Promise<NeedsYouItem[] | null> => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{id}/needs-you", { params: { path: { id: projectId } }, signal });
			if (apiErrorCode(error) === "ROUTE_NOT_FOUND") return null;
			if (error) throw error;
			return data.items ?? [];
		},
		refetchInterval: NEEDS_YOU_REFRESH_MS,
		retry: false,
		enabled: active,
	});
	const read = useRef(sessions);
	useEffect(() => {
		if (read.current === sessions) return;
		read.current = sessions;
		if (active) void queryClient.invalidateQueries({ queryKey: ["orchestrator-needs-you", hostId ?? "local", projectId] }, { cancelRefetch: false });
	}, [active, hostId, projectId, queryClient, sessions]);
	const derived = Boolean(target.cloudOrgId) || data === null;
	return useMemo(() => {
		if (!enabled) return NONE;
		return derived ? needsYouFromSessions(sessions, homeSessionId) : (data ?? NONE);
	}, [data, derived, enabled, homeSessionId, sessions]);
}
