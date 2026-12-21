// The coding agents Orchestrator Cloud runs, shared by the desktop and the
// phone: an agent added here is offered by both. Each must be one the control
// plane accepts (contracts/cloud/openapi.yaml, CloudAgentHarness).
//
// Each app keeps its own sign-in screens; this says only what the control
// plane stores for an agent's browser sign-in, so both apps send the same
// credential.

/** In the order the apps list them. */
export const CLOUD_AGENTS = ["claude-code", "codex", "cursor", "opencode", "agy"] as const;
export type CloudAgent = (typeof CLOUD_AGENTS)[number];

export function isCloudAgent(value: string): value is CloudAgent {
	return (CLOUD_AGENTS as readonly string[]).includes(value);
}

/** The agents' names, as product-ui's AGENT_LABELS gives them. */
export const CLOUD_AGENT_NAMES: Readonly<Record<CloudAgent, string>> = {
	"claude-code": "Claude Code",
	codex: "Codex",
	cursor: "Cursor",
	opencode: "OpenCode",
	agy: "AGY",
};

/** The account a browser sign-in uses, and the credential type it is saved as. */
export type CloudBrowserSignIn = { account: "Anthropic" | "ChatGPT" | "Google"; credentialType: string };

/** The agents that sign in in the browser. The others take a pasted key. */
export const CLOUD_BROWSER_SIGN_IN: Readonly<Partial<Record<CloudAgent, CloudBrowserSignIn>>> = {
	"claude-code": { account: "Anthropic", credentialType: "oauth_token" },
	codex: { account: "ChatGPT", credentialType: "auth_json" },
	agy: { account: "Google", credentialType: "google_oauth" },
};
