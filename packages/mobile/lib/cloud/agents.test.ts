import { describe, expect, it } from "vitest";
import { CLOUD_BROWSER_SIGN_IN } from "../../../shared/cloud/agents";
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

	it("offers Google sign-in for AGY only in a build that has its client secret", () => {
		expect(cloudCredentialMethods("agy", "secret").map((method) => method.id)).toEqual(["agy-login"]);
		expect(cloudCredentialMethods("agy", undefined)).toEqual([]);
		// Other agents' ways to connect do not depend on it.
		expect(cloudCredentialMethods("codex", undefined).length).toBe(CLOUD_CREDENTIAL_METHODS.codex?.length);
	});

	it("names a Google sign-in", () => {
		expect(credentialTypeLabel(connection("agy", "google_oauth"))).toBe("Google sign-in");
	});

	it("starts a task on AGY when it is the only agent connected", () => {
		expect(defaultCloudAgent([connection("agy")])).toBe("agy");
		expect(defaultCloudAgent([connection("agy"), connection("claude-code")])).toBe("claude-code");
	});
});
