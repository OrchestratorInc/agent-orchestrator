import type { WorkspaceSession } from "../types/workspace";
import { apiErrorException } from "./api-error-exception";
import { clientForSessionHost } from "./host-clients";

type Selection = { agent: string; model: string };

// Apply Settings through the same provider/settings boundary as Chat. A failed
// switch must never be followed by saving its requested project defaults.
export async function applyOrchestratorSelection(session: WorkspaceSession, selection: Selection, hostId?: string): Promise<string> {
	if (session.mode !== "chat") {
		throw new Error("Open the orchestrator in Chat to change its agent or model without replacing the session.");
	}
	const client = clientForSessionHost(hostId);
	const params = { path: { sessionId: session.id } };
	if (selection.agent !== session.provider) {
		const { error } = await client.POST("/api/v1/sessions/{sessionId}/provider-switch", {
			params,
			body: { targetHarness: selection.agent, model: selection.model.trim() || undefined, idempotencyKey: crypto.randomUUID() },
		});
		if (error) throw apiErrorException(error);
	}
	const { data, error } = await client.GET("/api/v1/sessions/{sessionId}/conversation/models", { params });
	if (error || !data) throw apiErrorException(error, "Unable to read orchestrator settings");
	if (selection.agent !== session.provider) return data.selected.model ?? "";
	const result = await client.PATCH("/api/v1/sessions/{sessionId}/conversation/settings", {
		params, body: { ...data.selected, model: selection.model.trim() },
	});
	if (result.error) throw apiErrorException(result.error);
	return result.data?.model ?? selection.model.trim();
}
