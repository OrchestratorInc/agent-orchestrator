import { describe, expect, it } from "vitest";
import type { CloudCpAgentAccount } from "../lib/cloud-cp";
import { isCloudSubscriptionAccount } from "./useCloudAgentAccounts";

type CredentialType = CloudCpAgentAccount["credentialType"];

const subscriptions: CredentialType[] = ["oauth_token", "auth_json", "access_token", "google_oauth"];
const keys: CredentialType[] = ["api_key", "anthropic_api_key", "openai_api_key", "openrouter_api_key", "opencode_api_key"];

describe("isCloudSubscriptionAccount", () => {
	it.each(subscriptions)("counts a %s login as a subscription", (credentialType) => {
		expect(isCloudSubscriptionAccount({ credentialType })).toBe(true);
	});

	it.each(keys)("does not count a %s as a subscription", (credentialType) => {
		expect(isCloudSubscriptionAccount({ credentialType })).toBe(false);
	});
});
