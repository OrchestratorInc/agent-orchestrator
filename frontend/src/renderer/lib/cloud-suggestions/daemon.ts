// The daemon side of agent-initiated suggestions (`ao cloud suggest`): the
// requests waiting for the app, their outcomes, and the state report behind
// `ao cloud advise`.

import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { apiClient } from "../api-client";
import type { CloudBillingReport } from "./cloud-billing";
import type { StateReport } from "./report";
import type { AgentSuggestionRequest } from "./types";

export type RequestOutcome = "shown" | "accepted" | "dismissed" | "snoozed" | "blocked" | "expired";

export const agentRequestsQueryKey = ["cloud-suggestions", "requests"] as const;

/** The `ao cloud suggest` requests waiting for the app. A daemon too old to have the route has none. */
export async function fetchAgentRequests(): Promise<AgentSuggestionRequest[]> {
	const { data, error, response } = await apiClient.GET("/api/v1/desktop/cloud-suggestions/requests");
	if (!data) {
		if (response?.status === 404 || response?.status === 501) return [];
		throw new AoError("CLOUD_SUGGESTION_REQUESTS_FAILED", "Could not read cloud suggestion requests", { cause: error });
	}
	const requests: AgentSuggestionRequest[] = [];
	for (const request of data.requests ?? []) {
		const requestedAt = Date.parse(request.requestedAt);
		if (!request.id || !request.sessionId || !Number.isFinite(requestedAt)) continue;
		const out: AgentSuggestionRequest = { id: request.id, sessionId: request.sessionId, reason: request.reason ?? "", requestedAt };
		if (request.workers > 0) out.workers = request.workers;
		requests.push(out);
	}
	return requests;
}

/** Tells the agent what became of its request; best effort. */
export async function reportRequestOutcome(id: string, outcome: RequestOutcome, blockedBy?: string): Promise<void> {
	try {
		await apiClient.POST("/api/v1/desktop/cloud-suggestions/requests/{requestId}/outcome", {
			params: { path: { requestId: id } },
			body: blockedBy ? { outcome, blockedBy } : { outcome },
		});
	} catch {
		// The request expires on its own; advise then reports it as expired.
	}
}

/** Reports the app's state for `ao cloud advise` and `ao budget`; best effort. */
export async function reportState(report: StateReport & { cloudBilling?: CloudBillingReport }): Promise<void> {
	try {
		await apiClient.PUT("/api/v1/desktop/cloud-suggestions/state", { body: report });
	} catch {
		// Advise answers "app_not_running" until a report lands.
	}
}
