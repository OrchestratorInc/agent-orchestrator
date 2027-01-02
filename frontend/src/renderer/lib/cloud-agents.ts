import { agentLabel } from "./agent-options";
import type { AgentInfo } from "./agent-select-options";
import type { CloudCpMeResponse, CloudCpProviderConnection } from "./cloud-cp";
import { resolveCloudOffering } from "./cloud-offering";
import { CLOUD_AGENTS, cloudAgentOffered } from "../../../../packages/shared/cloud/agents";

export { cloudAgentOffered };

/** The agents AO cloud offers: the ones with a cloud login on the Harness
 * settings page. Each must be accepted by the control plane's
 * validAgentProvider (the control plane's internal/httpapi/provider_handlers.go). Unlike
 * local's full AGENT_OPTIONS list, cloud has no "install" step, so any
 * unlisted agent would just be a dead end. One list with the phone
 * (packages/shared/cloud/agents.ts), so an agent added there is offered by both. */
export const CLOUD_AGENT_PROVIDERS = [...CLOUD_AGENTS, "perplexity"] as const;

/** Perplexity's login cannot be stored: the person approves it in each session's terminal. */
export const SESSION_SIGN_IN_AGENT = "perplexity";
export const SESSION_SIGN_IN_CREDENTIAL = "session_sign_in";
export const SESSION_SIGN_IN_FEATURE = "session-sign-in";

export type CloudAgentOffering = { chatHarnesses?: readonly string[]; agentAccounts?: boolean; features?: readonly string[] };

export function cloudAgentAvailable(agent: string, { chatHarnesses, agentAccounts, features }: CloudAgentOffering): boolean {
	return cloudAgentOffered(agent, chatHarnesses)
		&& (agent !== SESSION_SIGN_IN_AGENT || Boolean(agentAccounts && features?.includes(SESSION_SIGN_IN_FEATURE)));
}

export function cloudAgentOffering(me: CloudCpMeResponse, orgId: string): CloudAgentOffering {
	return { chatHarnesses: me.chatHarnesses, agentAccounts: me.agentAccounts, features: resolveCloudOffering(me, undefined, false, orgId)?.features };
}

export function offeredCloudAgentProviders(offering: CloudAgentOffering): (typeof CLOUD_AGENT_PROVIDERS)[number][] {
	return CLOUD_AGENT_PROVIDERS.filter((agent) => cloudAgentAvailable(agent, offering));
}

/** The cloud harnesses the model warmer loads ahead of time: those whose CLI the
 * control plane pins, so it keeps a model list for them. OpenCode has none yet,
 * so asking answers MODEL_CATALOG_UNAVAILABLE; add it once the control plane
 * pins OpenCode (ao-control-plane#238). Screens that show a list decide from
 * Cloud's answer instead, so they need no update when this one goes stale. */
export const CLOUD_CATALOG_HARNESSES: ReadonlySet<string> = new Set<(typeof CLOUD_AGENT_PROVIDERS)[number]>(["claude-code", "codex", "cursor"]);

/** A cloud session has no local daemon project, yet its opencode model picker
 * must reflect the models the *pushed* credential can run — opencode lists a
 * provider's catalog only when that provider's key is present. We can't (and
 * shouldn't) send the secret to local discovery, so we send the credential
 * *type* as a scope hint in place of a project id; the daemon marks the matching
 * env var present (a placeholder) to unlock the list. '@'/':' cannot occur in a
 * real project id (backend projectIDPattern), so the two namespaces never
 * collide. Keep this prefix in sync with credentialScopePrefix in
 * backend/internal/service/agent/service.go. */
const CREDENTIAL_SCOPE_PREFIX = "@cred:";

/** Returns the credential-scoped catalog key for a connected cloud credential
 * type (e.g. "anthropic_api_key" -> "@cred:anthropic_api_key"). */
export function credentialModelScope(credentialType: string): string {
	return `${CREDENTIAL_SCOPE_PREFIX}${credentialType}`;
}

/** The model-catalog scope a picker reads. Model catalogs are device-wide: only
 * a cloud credential scope (credentialModelScope) caches separately, and
 * anything else, including a project id, is the one catalog per agent. Keep in
 * sync with modelCatalogScope in backend/internal/service/agent/service.go. */
export function modelCatalogScope(scope: string): string {
	return scope.startsWith(CREDENTIAL_SCOPE_PREFIX) && scope.slice(CREDENTIAL_SCOPE_PREFIX.length).trim() !== "" ? scope : "";
}

/** The credential type stored on a valid cloud connection for one provider
 * (config.credentialType), preferring the "default" label. Empty when the
 * provider has no valid connection or the control plane did not record a type
 * (e.g. an older connection), in which case callers fall back to unscoped
 * discovery. */
export function connectedCredentialType(
	connections: CloudCpProviderConnection[] | undefined,
	provider: string,
): string {
	const forProvider = (connections ?? []).filter(
		(connection) => connection.provider === provider && connection.validationState === "valid",
	);
	const chosen = forProvider.find((connection) => connection.label === "default") ?? forProvider[0];
	const credentialType = chosen?.config?.credentialType;
	return typeof credentialType === "string" ? credentialType : "";
}

/** Whether a cloud harness is connected: its *default* connection is valid.
 * A provider can have more than one connection, so this never takes whichever
 * comes last; it is the same rule the cloud orchestrator launcher uses to pick
 * a harness (cloud-orchestrator.ts connectedProviders). */
export function isCloudHarnessConnected(connections: CloudCpProviderConnection[] | undefined, provider: string): boolean {
	return (connections ?? []).some(
		(connection) => connection.provider === provider && connection.label === "default" && connection.validationState === "valid",
	);
}

/** Maps the user's cloud provider connections onto the same AgentInfo shape
 * local readiness uses, so the cloud agent picker is the identical component
 * local's agent sheet already ships (RequiredAgentField, AgentSelectMenuItem,
 * buildRankedAgentOptions): a missing or invalid connection reads as "Needs
 * auth" and is unselectable, exactly like a local agent nobody has logged into,
 * never a "Needs install" row. Lives here (not in a component) so both the
 * create-project flow and the task composer can source the cloud picker without
 * importing a heavy component module. */
export function cloudAgentInfos(
	connections: CloudCpProviderConnection[] | undefined,
	/** Harnesses a session can start on through a saved custom model endpoint,
	 * which needs no login of the harness's own. */
	endpointReady?: ReadonlySet<string>,
	offering: CloudAgentOffering = {},
): AgentInfo[] {
	return offeredCloudAgentProviders(offering).filter((id) => id !== SESSION_SIGN_IN_AGENT || isCloudHarnessConnected(connections, id)).map((id) => {
		const authorized = isCloudHarnessConnected(connections, id) || Boolean(endpointReady?.has(id));
		return {
			id,
			label: agentLabel(id),
			installation: { state: "installed", freshness: "fresh" },
			authentication: { state: authorized ? "authorized" : "unauthorized", freshness: "fresh" },
			effectiveReadiness: authorized ? "ready" : "not_ready",
			usageCount: 0,
			lastUsedAt: null,
		};
	});
}
