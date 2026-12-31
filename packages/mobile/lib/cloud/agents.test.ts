import { describe, expect, it } from "vitest";
import { CLOUD_BROWSER_SIGN_IN, offeredCloudAgents } from "../../../shared/cloud/agents";
import { CLOUD_AGENTS, CLOUD_CREDENTIAL_METHODS, cloudAgentLabel, cloudCredentialMethods, credentialTypeLabel, defaultCloudAgent } from "./agents";
import type { CloudProviderConnection } from "./types";

const connection = (provider: string, credentialType?: string) => ({
	provider, label: "default", validationState: "valid", config: credentialType ? { credentialType } : undefined,
}) as unknown as CloudProviderConnection;

describe("Cloud coding agents on the phone", () => {
	it("lists the desktop's agents, AGY included", () => {
		expect(CLOUD_AGENTS).toContain("agy");
		expect(cloudAgentLabel("agy")).toBe("AGY");
	});

	// A sign-in on the phone saves what the desktop's saves, so either one's
	// credential serves both.
	it("saves each browser sign-in as the desktop does", () => {
		for (const agent of CLOUD_AGENTS) {
			const logins = (CLOUD_CREDENTIAL_METHODS[agent] ?? []).filter((method) => method.kind === "login");
			for (const login of logins) expect([agent, login.credentialType]).toEqual([agent, CLOUD_BROWSER_SIGN_IN[agent]?.credentialType]);
		}
	});

	// The control plane finishes agy's Google sign-in (#10161), so every build offers it.
	it("offers Google sign-in for AGY in every build", () => {
		expect(cloudCredentialMethods("agy").map((method) => method.id)).toEqual(["agy-login"]);
		expect(cloudCredentialMethods("codex").length).toBe(CLOUD_CREDENTIAL_METHODS.codex?.length);
	});

	it("names a Google sign-in", () => {
		expect(credentialTypeLabel(connection("agy", "google_oauth"))).toBe("Google sign-in");
	});

	it("starts a task on AGY when it is the only agent connected", () => {
		expect(defaultCloudAgent([connection("agy")])).toBe("agy");
		expect(defaultCloudAgent([connection("agy"), connection("claude-code")])).toBe("claude-code");
	});

	it("offers Grok only where the control plane runs it, by a Grok Build API key", () => {
		expect(offeredCloudAgents(["claude-code", "codex"])).toEqual(["claude-code", "codex", "cursor", "opencode", "agy"]);
		expect(offeredCloudAgents(undefined)).not.toContain("grok");
		expect(offeredCloudAgents(["claude-code", "grok"])).toContain("grok");
		expect(cloudAgentLabel("grok")).toBe("Grok");
		expect(cloudCredentialMethods("grok").map((method) => [method.kind, method.credentialType])).toEqual([["paste", "api_key"]]);
	});
});
