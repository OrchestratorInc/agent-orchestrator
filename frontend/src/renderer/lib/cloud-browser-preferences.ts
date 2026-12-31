import type { CloudCpBrowserPreferences, CloudCpClient } from "./cloud-cp";
import { isUnknownInterfaceFieldRefusal } from "./cloud-session-create";

/** The /me offering feature meaning both create endpoints and ensure-chat take browserPreferences. */
export const BROWSER_PREFERENCES_FEATURE = "session.browserPreferences";

/**
 * This person's language, time zone and color scheme as the app sees them
 * (the scheme follows the app's Light/Dark/System setting), for a cloud
 * session's browser: its pages then format dates and numbers and pick themes
 * for them rather than for a server. A value the platform does not report is
 * left out.
 */
export function localBrowserPreferences(): CloudCpBrowserPreferences {
	const preferences: CloudCpBrowserPreferences = {};
	if (typeof navigator !== "undefined" && navigator.language) preferences.language = navigator.language;
	try {
		const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		if (timeZone) preferences.timeZone = timeZone;
	} catch {
		// No time zone: the browser keeps its default.
	}
	if (typeof matchMedia === "function") {
		preferences.colorScheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
	}
	return preferences;
}

/**
 * Wraps a client so every session and standalone-agent create, and the
 * ensure-chat that may start an orchestrator, carries the person's browser
 * preferences (the caller's own when it set some), when offered() says this
 * organization on the control plane takes them. An older control plane rejects
 * a request with a field it does not know, so without that the field is left
 * out, the caller's included.
 *
 * offered() answers from a cache, which can be behind a control plane that was
 * just rolled back. A refusal that may be about the field is therefore sent
 * once more without it, everything else unchanged. The idempotency key stays:
 * the refusal came before anything was created. If that goes through,
 * onOutdated() runs so the cache is read again.
 */
export function withBrowserPreferences(
	client: CloudCpClient,
	offered: (orgId: string) => boolean,
	local: () => CloudCpBrowserPreferences = localBrowserPreferences,
	onOutdated: () => void = () => {},
): CloudCpClient {
	// Keep the same request body if a create lost its response. Scope keys to
	// this client, organization and endpoint, and bound completed history.
	const recent = new Map<string, CloudCpBrowserPreferences | undefined>();
	const send = async <Body extends { browserPreferences?: CloudCpBrowserPreferences }, Result>(
		orgId: string,
		body: Body,
		key: string | undefined,
		request: (body: Body) => Promise<Result>,
	): Promise<Result> => {
		const plain = { ...body };
		delete plain.browserPreferences;
		const preferences = key && recent.has(key) ? recent.get(key) : offered(orgId) ? body.browserPreferences ?? local() : undefined;
		if (key) {
			recent.set(key, preferences);
			if (recent.size > 256) recent.delete(recent.keys().next().value!);
		}
		if (!preferences) return request(plain);
		try {
			return await request({ ...plain, browserPreferences: preferences });
		} catch (error) {
			if (!isUnknownInterfaceFieldRefusal(error)) throw error;
			if (key) recent.set(key, undefined);
			const result = await request(plain);
			onOutdated();
			return result;
		}
	};
	return {
		...client,
		createSession: (orgId, body, options) => send(orgId, body, options?.idempotencyKey && JSON.stringify([orgId, "session", options.idempotencyKey]), (sent) => client.createSession(orgId, sent, options)),
		createStandaloneAgent: (orgId, body, options) =>
			send(orgId, body, options?.idempotencyKey && JSON.stringify([orgId, "standalone", options.idempotencyKey]), (sent) => client.createStandaloneAgent(orgId, sent, options)),
		ensureChatOrchestrator: (orgId, projectId, body, options) =>
			send(orgId, body ?? {}, undefined, (sent) => client.ensureChatOrchestrator(orgId, projectId, sent, options)),
	};
}
