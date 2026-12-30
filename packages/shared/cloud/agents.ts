// The coding agents Orchestrator Cloud runs, shared by the desktop and the
// phone: an agent added here is offered by both. Each must be one the control
// plane accepts (contracts/cloud/openapi.yaml, CloudAgentHarness).
//
// Each app keeps its own sign-in screens; this says only what the control
// plane stores for an agent's browser sign-in, so both apps send the same
// credential.

/** In the order the apps list them. */
export const CLOUD_AGENTS = ["claude-code", "codex", "cursor", "opencode", "agy", "grok"] as const;
export type CloudAgent = (typeof CLOUD_AGENTS)[number];

export function isCloudAgent(value: string): value is CloudAgent {
	return (CLOUD_AGENTS as readonly string[]).includes(value);
}

/** Agents offered only by a control plane that lists them in `/me`
 * chatHarnesses, so an older control plane never shows them. */
const CHAT_GATED_CLOUD_AGENTS: ReadonlySet<string> = new Set<CloudAgent>(["grok"]);

export function cloudAgentOffered(agent: string, chatHarnesses: readonly string[] | undefined): boolean {
	return !CHAT_GATED_CLOUD_AGENTS.has(agent) || Boolean(chatHarnesses?.includes(agent));
}

export function offeredCloudAgents(chatHarnesses: readonly string[] | undefined): CloudAgent[] {
	return CLOUD_AGENTS.filter((agent) => cloudAgentOffered(agent, chatHarnesses));
}

/** The agents' names, as product-ui's AGENT_LABELS gives them. */
export const CLOUD_AGENT_NAMES: Readonly<Record<CloudAgent, string>> = {
	"claude-code": "Claude Code",
	codex: "Codex",
	cursor: "Cursor",
	opencode: "OpenCode",
	agy: "AGY",
	grok: "Grok",
};

/** The account a browser sign-in uses, and the credential type it is saved as. */
export type CloudBrowserSignIn = { account: "ChatGPT" | "Google"; credentialType: string };

/** The agents that sign in in the browser. The others take a pasted key. */
export const CLOUD_BROWSER_SIGN_IN: Readonly<Partial<Record<CloudAgent, CloudBrowserSignIn>>> = {
	codex: { account: "ChatGPT", credentialType: "auth_json" },
	agy: { account: "Google", credentialType: "google_oauth" },
};

export const CLAUDE_PLAN_LOGIN_UNSUPPORTED = "CLAUDE_PLAN_LOGIN_UNSUPPORTED";
export const CLAUDE_CLOUD_GUIDANCE = "Connect an Anthropic API key for Cloud. To use your Claude plan, sign in to Claude Code itself.";

export function isClaudePlanCredential(body: unknown): boolean {
	if (!body || typeof body !== "object") return false;
	const { credentialType, secret, apiKey, value } = body as Record<string, unknown>;
	return credentialType === "oauth_token" || [secret, apiKey, value].some((field) => typeof field === "string" && field.includes("sk-ant-oat"));
}
