import type { AgentAccount } from "../hooks/useAgentAccounts";
import type { CloudCpAgentAccount, CloudCpAgentAccountLimits } from "../lib/cloud-cp";

const at = "2026-12-01T10:00:00Z";

export function localAccount(id: string, overrides: Partial<AgentAccount> = {}): AgentAccount {
	return { id, provider: "codex", kind: "subscription", default: false, device: false, signedIn: true, loggedIn: true, ...overrides };
}

export function cloudAccount(id: string, overrides: Partial<CloudCpAgentAccount> = {}): CloudCpAgentAccount {
	return {
		id, agent: "codex", name: "", credentialType: "auth_json", isDefault: false,
		validationState: "valid", createdAt: at, updatedAt: at, ...overrides,
	};
}

export function cloudReading(accountId: string, observedAt = at, windows: CloudCpAgentAccountLimits["windows"] = []): CloudCpAgentAccountLimits {
	return { accountId, agent: "codex", source: "usage_endpoint", observedAt, windows };
}
