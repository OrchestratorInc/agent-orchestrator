import { describe, expect, it } from "vitest";
import { isCloudSubscriptionAccount } from "./useCloudAgentAccounts";

describe("isCloudSubscriptionAccount", () => {
	it.each(["oauth_token", "auth_json", "access_token", "google_oauth"])("counts a %s login as a subscription", (credentialType) => {
		expect(isCloudSubscriptionAccount({ credentialType })).toBe(true);
	});

	it.each(["api_key", "anthropic_api_key", "openai_api_key", "openrouter_api_key", "opencode_api_key"])("does not count a %s as a subscription", (credentialType) => {
		expect(isCloudSubscriptionAccount({ credentialType })).toBe(false);
	});
});
