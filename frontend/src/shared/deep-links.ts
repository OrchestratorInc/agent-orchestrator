// ao-app:// session deep links: ao-app://sessions/{projectId}/{sessionId},
// optionally followed by /artifacts/{path}. External tools (e.g. the ao-bridge
// dashboard) render these so a click opens the desktop app directly on that
// session.
//
// IPC channel the main process uses to hand the raw URL to the renderer shell,
// which re-reads it as its in-app ao:// form and resolves it through
// renderer/lib/session-links — so deep links and ao:// links share one parser.
// Lives here (not in main/) so main, preload, and renderer share one constant
// without crossing bundle boundaries.
export const OPEN_SESSION_DEEP_LINK_CHANNEL = "app:open-session-deep-link";

// Routing predicate only: true for any ao-app://sessions/... URL with a
// well-formed target path, including artifact routes. Parsing and validation
// against the workspace lists are the shell's job (session-links.ts), which
// keeps the two link schemes in agreement (e.g. ids containing an encoded
// slash are rejected for both). Anything else — billing, sign-in callback,
// unknown hosts — keeps its own main-process handling.
export function isSessionDeepLink(raw: string): boolean {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return false;
	}
	if (url.protocol !== "ao-app:" || url.hostname !== "sessions") return false;
	return url.pathname.split("/").filter((segment) => segment.length > 0).length >= 2;
}

// Canonical form handed to the shell: lowercase scheme (WHATWG parsing gives
// this for free), and no query, hash, or trailing slash — the in-app ao://
// parser rejects all three, while this predicate accepts them. Null for
// anything isSessionDeepLink rejects.
export function normalizeSessionDeepLink(raw: string): string | null {
	if (!isSessionDeepLink(raw)) return null;
	const url = new URL(raw);
	url.search = "";
	url.hash = "";
	url.pathname = url.pathname.replace(/\/+$/, "") || "/";
	return url.toString();
}

// ao-app://projects/{projectId}, opened by orchestrator.inc/open/project; it grants nothing.
export function isProjectDeepLink(raw: string): boolean {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return false;
	}
	if (url.protocol !== "ao-app:" || url.hostname !== "projects") return false;
	return url.pathname.split("/").filter((segment) => segment.length > 0).length === 1;
}

export function normalizeProjectDeepLink(raw: string): string | null {
	if (!isProjectDeepLink(raw)) return null;
	const url = new URL(raw);
	url.search = "";
	url.hash = "";
	url.pathname = url.pathname.replace(/\/+$/, "");
	return url.toString();
}

/** A task ao-app://new-task asks to fill in; any page can open that link, so it is never sent. */
export type NewTaskLink = { prompt: string; projectId?: string; agent?: string };

/** ao-app://callback, where a browser sign-in returns. */
export function isSignInReturnLink(raw: string): boolean {
	try {
		const url = new URL(raw);
		return url.protocol === "ao-app:" && url.hostname === "callback";
	} catch {
		return false;
	}
}

/** What Slack's approval page answered: a code to finish connecting with, or why it did not. */
export type SlackReturn = { state: string; code: string } | { state: string; error: string };

export function isSlackDeepLink(raw: string): boolean {
	try {
		const url = new URL(raw);
		return url.protocol === "ao-app:" && url.hostname === "slack";
	} catch {
		return false;
	}
}

// Any page can open this link, so only the plain values Slack sends pass; whether
// this person started it is checked where it is finished (SlackConnectHost).
export function parseSlackReturnLink(raw: string): SlackReturn | null {
	if (!isSlackDeepLink(raw)) return null;
	const params = new URL(raw).searchParams;
	const only = (name: string, pattern: RegExp) => {
		const values = params.getAll(name);
		return values.length === 1 && pattern.test(values[0]) ? values[0] : undefined;
	};
	const state = only("state", /^[\w-]{20,200}$/);
	if (!state || (params.has("code") && params.has("error"))) return null;
	const error = only("error", /^\w{1,64}$/);
	if (error) return { state, error };
	const code = only("code", /^[\w.-]{1,512}$/);
	return code ? { state, code } : null;
}
