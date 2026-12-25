import { appI18n } from "../i18n";
import type { WorkspaceSession } from "../types/workspace";
import { apiErrorException } from "./api-error-exception";
import { clientForSessionHost } from "./host-clients";

type Selection = { agent: string; model: string };

export class OrchestratorBusyError extends Error {
	constructor(cause: Error) {
		super(cause.message, { cause });
	}
}

/** The running Chat did not take the choice, whatever the project's saved defaults come to say. */
export class OrchestratorSwitchError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
	}
}

const BUSY_CODES = new Set(["PROVIDER_SWITCH_busy", "PROVIDER_SWITCH_pending_interaction"]);

// Apply Settings through the same provider/settings boundary as Chat. A failed
// switch must never be followed by saving its requested project defaults.
export async function applyOrchestratorSelection(session: WorkspaceSession, selection: Selection, hostId?: string, force = false): Promise<string> {
	const client = clientForSessionHost(hostId);
	const params = { path: { sessionId: session.id } };
	if (selection.agent !== session.provider) {
		const { data: switched, error } = await client.POST("/api/v1/sessions/{sessionId}/provider-switch", {
			params,
			body: { targetHarness: selection.agent, model: selection.model.trim() || undefined, idempotencyKey: crypto.randomUUID(), ...(force ? { force: true } : {}) },
		});
		if (error) {
			const exception = apiErrorException(error);
			throw BUSY_CODES.has(String((error as { code?: unknown }).code ?? "")) ? new OrchestratorBusyError(exception) : exception;
		}
		// A confirmed stop that did not stop the turn comes back as a 200 warning;
		// the user asked for the turn to stop, so the save must not report success.
		// ponytail: matches the daemon's wording (provider_switch.go); a warning code would be sturdier.
		const notStopped = force ? switched?.warnings?.find((warning) => warning.startsWith("the running turn did not stop")) : undefined;
		if (notStopped) throw new Error(notStopped);
	}
	const { data, error } = await client.GET("/api/v1/sessions/{sessionId}/conversation/models", { params });
	if (error || !data) throw apiErrorException(error, appI18n.t("settings.project.orchestratorSettingsUnavailable"));
	if (selection.agent !== session.provider) return data.selected.model ?? "";
	const result = await client.PATCH("/api/v1/sessions/{sessionId}/conversation/settings", {
		params, body: { ...data.selected, model: selection.model.trim() },
	});
	if (result.error) throw apiErrorException(result.error);
	return result.data?.model ?? selection.model.trim();
}
