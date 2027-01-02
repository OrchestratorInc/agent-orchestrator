export type ClaudeLoginAccount = { email?: string; accountUuid: string; organizationUuid?: string };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const EMAIL = /^[\w!#$%&'*+/=?^`{|}~-]+(?:\.[\w!#$%&'*+/=?^`{|}~-]+)*@[a-z\d-]+(?:\.[a-z\d-]+)*$/i;
const MAX_EMAIL_LENGTH = 254;

function field(value: unknown, key: string): string {
	const found = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
	return typeof found === "string" ? found.trim() : "";
}

/** Whose login Anthropic's OAuth token response is. Malformed details are dropped so they never fail a sign-in. */
export function claudeLoginAccount(tokenResponse: Record<string, unknown>): ClaudeLoginAccount | undefined {
	const accountUuid = field(tokenResponse.account, "uuid");
	if (!UUID.test(accountUuid)) return undefined;
	const email = field(tokenResponse.account, "email_address");
	const organizationUuid = field(tokenResponse.organization, "uuid");
	return {
		accountUuid,
		...(email.length <= MAX_EMAIL_LENGTH && EMAIL.test(email) ? { email } : {}),
		...(UUID.test(organizationUuid) ? { organizationUuid } : {}),
	};
}
