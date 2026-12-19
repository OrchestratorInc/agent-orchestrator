// The app's side of the relay between orchestrators on this computer and their
// workers that moved to Orchestrator Cloud: agents here are not signed in to
// Orchestrator Cloud, and the app is.

import { apiClient } from "./api-client";
import type { CloudCpClient } from "./cloud-cp/client";
import { CloudCpError } from "./cloud-cp/errors";
import type { CloudCpSession } from "./cloud-cp/types";
import { CLOUD_PROJECT_KIND, sessionIsActive, type WorkspaceSummary } from "../types/workspace";

export type CloudRelayOutcome = "delivered" | "failed" | "refused";

type RelayMessage = { id: string; sessionId: string; orgId: string; cloudSessionId: string; text: string };

/** Control-plane answers that sending the same message again cannot change. */
const PERMANENT_STATUSES = new Set([400, 403, 404, 410, 413, 422]);

/** Posts each message the daemon holds for a moved session to its Cloud copy, and records the outcome. */
export async function drainCloudRelay(cloud: Pick<CloudCpClient, "sendSessionMessage">): Promise<void> {
	const { data } = await apiClient.POST("/api/v1/desktop/cloud-relay/claim");
	for (const message of data?.messages ?? []) {
		const outcome = await relayMessage(cloud, message);
		try {
			await apiClient.POST("/api/v1/desktop/cloud-relay/messages/{messageId}/outcome", {
				params: { path: { messageId: message.id } },
				body: { outcome },
			});
		} catch {
			// The claim runs out and the next poll offers it again under the same idempotency key.
		}
	}
}

/** Sends one message, only to the Cloud session the local session's move recorded. */
export async function relayMessage(cloud: Pick<CloudCpClient, "sendSessionMessage">, message: RelayMessage): Promise<CloudRelayOutcome> {
	let movedTo: { orgId: string; sessionId: string } | undefined;
	try {
		const { data, response } = await apiClient.GET("/api/v1/sessions/{sessionId}", { params: { path: { sessionId: message.sessionId } } });
		if (!data) return response?.status === 404 ? "refused" : "failed";
		movedTo = data.session.movedTo;
	} catch {
		return "failed";
	}
	if (!movedTo || movedTo.sessionId !== message.cloudSessionId || movedTo.orgId !== message.orgId) return "refused";
	try {
		await cloud.sendSessionMessage(message.orgId, message.cloudSessionId, { text: message.text }, { idempotencyKey: `ao-relay-${message.id}` });
		return "delivered";
	} catch (error) {
		return error instanceof CloudCpError && PERMANENT_STATUSES.has(error.status) ? "refused" : "failed";
	}
}

export type CloudRelayUpdateKind = "turn_ended" | "needs_input" | "errored" | "pr_opened";

export type CloudRelayUpdate = {
	sessionId: string;
	cloudSessionId: string;
	kind: CloudRelayUpdateKind;
	key: string;
	prUrl?: string;
	detail?: string;
};

/** A local session that moved to Orchestrator Cloud. */
export type MovedSession = { sessionId: string; orgId: string; cloudSessionId: string };

/** What the relay last saw of a moved session's Cloud copy. */
export type CloudCopyState = { activityState: string; runtimeError: string; prs: string[] };

const NEEDS_INPUT = new Set(["waiting_input", "blocked"]);

/** The moved sessions whose project on this computer has a live orchestrator to tell. */
export function movedSessionsToRelay(workspaces: readonly WorkspaceSummary[] | undefined): MovedSession[] {
	const moved: MovedSession[] = [];
	for (const workspace of workspaces ?? []) {
		if (workspace.hostId || workspace.kind === CLOUD_PROJECT_KIND) continue;
		if (!workspace.sessions.some((session) => session.kind === "orchestrator" && sessionIsActive(session))) continue;
		for (const session of workspace.sessions) {
			if (session.movedTo) moved.push({ sessionId: session.id, orgId: session.movedTo.orgId, cloudSessionId: session.movedTo.sessionId });
		}
	}
	return moved;
}

/** What each moved session's Cloud copy did since the last look; a first look only records it. */
export function cloudRelayUpdates(
	previous: ReadonlyMap<string, CloudCopyState>,
	moved: readonly MovedSession[],
	cloudSessions: readonly CloudCpSession[],
): { next: Map<string, CloudCopyState>; updates: CloudRelayUpdate[] } {
	const next = new Map<string, CloudCopyState>();
	const updates: CloudRelayUpdate[] = [];
	for (const session of moved) {
		const copy = cloudSessions.find((each) => each.id === session.cloudSessionId && each.orgId === session.orgId);
		if (!copy || copy.isTerminated) continue;
		const now: CloudCopyState = { activityState: copy.activityState, runtimeError: copy.runtimeError ?? "", prs: (copy.prs ?? []).map((pr) => pr.url) };
		next.set(copy.id, now);
		const before = previous.get(copy.id);
		if (!before) continue;
		const update = (kind: CloudRelayUpdateKind, extra: Partial<CloudRelayUpdate> = {}) =>
			updates.push({ sessionId: session.sessionId, cloudSessionId: copy.id, kind, key: copy.updatedAt, ...extra });
		if (before.activityState === "active" && now.activityState === "idle") update("turn_ended");
		if (NEEDS_INPUT.has(now.activityState) && !NEEDS_INPUT.has(before.activityState)) update("needs_input");
		// Only a reported error counts: an idle pause also stops the agent.
		if (now.runtimeError && now.runtimeError !== before.runtimeError) update("errored", { detail: now.runtimeError });
		for (const url of now.prs) if (!before.prs.includes(url)) update("pr_opened", { key: url, prUrl: url });
	}
	return { next, updates };
}

/** Tells the moved session's orchestrators; best effort. */
export async function postCloudRelayUpdate(update: CloudRelayUpdate): Promise<void> {
	try {
		await apiClient.POST("/api/v1/desktop/cloud-relay/updates", { body: update });
	} catch {
		// Best effort, like a missed event.
	}
}
