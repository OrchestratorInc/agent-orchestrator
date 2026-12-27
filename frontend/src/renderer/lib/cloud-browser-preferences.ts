import type { CloudCpBrowserPreferences, CloudCpClient } from "./cloud-cp";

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
 * preferences, unless the caller set its own, when offered() says this
 * organization on the control plane takes them: an older one rejects a request
 * with a field it does not know.
 */
export function withBrowserPreferences(
	client: CloudCpClient,
	offered: (orgId: string) => boolean,
	local: () => CloudCpBrowserPreferences = localBrowserPreferences,
): CloudCpClient {
	const add = <Body extends { browserPreferences?: CloudCpBrowserPreferences }>(orgId: string, body: Body): Body =>
		body.browserPreferences === undefined && offered(orgId) ? { ...body, browserPreferences: local() } : body;
	return {
		...client,
		createSession: (orgId, body, options) => client.createSession(orgId, add(orgId, body), options),
		createStandaloneAgent: (orgId, body, options) => client.createStandaloneAgent(orgId, add(orgId, body), options),
		ensureChatOrchestrator: (orgId, projectId, body, options) =>
			client.ensureChatOrchestrator(orgId, projectId, add(orgId, body ?? {}), options),
	};
}
