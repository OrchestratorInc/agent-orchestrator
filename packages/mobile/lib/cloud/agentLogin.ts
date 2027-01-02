// Coding-agent sign-ins a phone can complete on its own.
//
// The preferred path is the one the desktop and the CLIs use: PKCE in the
// browser, finishing on a http://localhost redirect that the app catches with
// its own loopback listener (native/oauth-loopback). The browser is the
// system sign-in sheet, which shares the person's existing sessions, so a
// signed-in person only taps Allow.
//
// Fallbacks, for a phone where the listener cannot run:
// - Codex: ChatGPT's device-code sign-in (`codex login --device-auth`).
// - agy: none. Google offers agy's client no code sign-in.
//
// Codex yields the
// auth.json the CLI would write; agy's code goes to the control plane, which
// exchanges it (with agy's client secret, which only it holds) for the Google
// sign-in agy keeps in its token file. Each is what Orchestrator Cloud stores.
//
// Either result is uploaded with PUT /me/providers/{agent}; the control plane
// validates it against the provider before storing it. Nothing is kept on the
// phone.

import { AGY_LOOPBACK_PATH, agyLoopbackRedirect, buildAgyAuthorizeUrl } from "../../../shared/cloud/agy-sign-in";

export type LoginDeps = {
	fetch: typeof fetch;
	randomBytes: (count: number) => Uint8Array;
	/** SHA-256 of a UTF-8 string, as standard base64. */
	sha256Base64: (input: string) => Promise<string>;
	sleep: (ms: number) => Promise<void>;
};

function base64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64ToUrl(base64: string): string {
	return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ---- Codex (ChatGPT) --------------------------------------------------------

// The Codex CLI's OAuth client and ChatGPT's device-code endpoints, as the
// codex binary uses them (verified against codex-cli 0.162.1).
export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const CODEX_ISSUER = "https://auth.openai.com";
export const CODEX_DEVICE_PAGE = `${CODEX_ISSUER}/codex/device`;
const CODEX_DEVICE_TIMEOUT_MS = 15 * 60_000;

/**
 * Codex's browser sign-in redirect. The Codex OAuth client registers this one
 * loopback port; the CLI's own login server listens on it.
 */
export const CODEX_LOOPBACK_PORT = 1455;
export const CODEX_LOOPBACK_PATH = "/auth/callback";
export const CODEX_LOOPBACK_REDIRECT = `http://localhost:${CODEX_LOOPBACK_PORT}${CODEX_LOOPBACK_PATH}`;
const CODEX_SCOPE = "openid profile email offline_access api.connectors.read api.connectors.invoke";

export type CodexBrowserLogin = { authorizeUrl: string; verifier: string; state: string; redirectUri: string };

/** The authorization Codex's `codex login` opens, with its PKCE pair. */
export async function startCodexBrowserLogin(deps: Pick<LoginDeps, "randomBytes" | "sha256Base64">, redirectUri: string = CODEX_LOOPBACK_REDIRECT): Promise<CodexBrowserLogin> {
	const verifier = base64Url(deps.randomBytes(32));
	const challenge = base64ToUrl(await deps.sha256Base64(verifier));
	const state = base64Url(deps.randomBytes(32));
	const params: Record<string, string> = {
		response_type: "code",
		client_id: CODEX_CLIENT_ID,
		redirect_uri: redirectUri,
		scope: CODEX_SCOPE,
		code_challenge: challenge,
		code_challenge_method: "S256",
		id_token_add_organizations: "true",
		codex_cli_simplified_flow: "true",
		state,
		originator: "codex_cli_rs",
	};
	const query = Object.entries(params).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
	return { authorizeUrl: `${CODEX_ISSUER}/oauth/authorize?${query}`, verifier, state, redirectUri };
}

/**
 * The code from a loopback redirect's request target (`/path?code=…&state=…`),
 * checked against the sign-in that asked for it.
 */
export function parseLoopbackCallback(target: string, expectedState: string): string {
	const query = target.split("?")[1]?.split("#")[0] ?? "";
	const params = new Map(query.split("&").filter(Boolean).map((pair) => {
		const [key, ...rest] = pair.split("=");
		return [decodeURIComponent(key), decodeURIComponent(rest.join("=").replace(/\+/g, " "))] as [string, string];
	}));
	const error = params.get("error");
	if (error) throw new Error(params.get("error_description") || (error === "access_denied" ? "Sign-in was cancelled." : `Sign-in failed (${error}).`));
	if (params.get("state") !== expectedState) throw new Error("The sign-in response could not be verified. Start again.");
	const code = params.get("code");
	if (!code) throw new Error("The sign-in did not return a code. Start again.");
	return code;
}

export type CodexDeviceCode = { deviceAuthId: string; userCode: string; intervalMs: number; verificationUrl: string };

export async function startCodexLogin(deps: Pick<LoginDeps, "fetch">): Promise<CodexDeviceCode> {
	const response = await deps.fetch(`${CODEX_ISSUER}/api/accounts/deviceauth/usercode`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json" },
		body: JSON.stringify({ client_id: CODEX_CLIENT_ID }),
	});
	if (response.status === 404) throw new Error("ChatGPT device sign-in isn't available for this account. Turn on device code sign-in in ChatGPT's security settings, or use an API key.");
	if (!response.ok) throw new Error(`ChatGPT sign-in failed to start (${response.status}).`);
	const body = await response.json() as Record<string, unknown>;
	const deviceAuthId = body.device_auth_id;
	const userCode = body.user_code ?? body.usercode;
	if (typeof deviceAuthId !== "string" || typeof userCode !== "string") throw new Error("ChatGPT returned an unexpected sign-in code.");
	const interval = typeof body.interval === "number" ? body.interval : Number(body.interval);
	return { deviceAuthId, userCode, intervalMs: Math.max(1, Number.isFinite(interval) && interval > 0 ? interval : 5) * 1000, verificationUrl: CODEX_DEVICE_PAGE };
}

type CodexAuthorization = { authorizationCode: string; codeVerifier: string };

/** Poll until the person approves the code, the code expires, or the caller gives up. */
export async function waitForCodexApproval(device: CodexDeviceCode, deps: Pick<LoginDeps, "fetch" | "sleep">, signal?: AbortSignal): Promise<CodexAuthorization> {
	const deadline = Date.now() + CODEX_DEVICE_TIMEOUT_MS;
	// The last try's request failure, if it got no answer: reported at the
	// deadline instead of an expired code, so a lasting outage shows its cause.
	let lastFailure: unknown;
	while (Date.now() < deadline) {
		if (signal?.aborted) throw Object.assign(new Error("Sign-in cancelled."), { name: "AbortError" });
		let response: Response;
		try {
			response = await deps.fetch(`${CODEX_ISSUER}/api/accounts/deviceauth/token`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json" },
				body: JSON.stringify({ device_auth_id: device.deviceAuthId, user_code: device.userCode }),
			});
		} catch (cause) {
			if ((cause as { name?: string })?.name === "AbortError") throw cause;
			lastFailure = cause;
			// No network for this try: Android cuts a backgrounded app's network
			// while the person approves the code in the browser. Try again; a
			// cancel meanwhile ends the loop at its top.
			if (!signal?.aborted) await deps.sleep(device.intervalMs);
			continue;
		}
		lastFailure = undefined;
		if (response.ok) {
			const body = await response.json() as Record<string, unknown>;
			if (typeof body.authorization_code !== "string" || typeof body.code_verifier !== "string") throw new Error("ChatGPT returned an unexpected approval.");
			return { authorizationCode: body.authorization_code, codeVerifier: body.code_verifier };
		}
		// 403/404 mean "not approved yet"; anything else is final.
		if (response.status !== 403 && response.status !== 404) throw new Error(`ChatGPT sign-in failed (${response.status}).`);
		await deps.sleep(device.intervalMs);
	}
	if (lastFailure !== undefined) throw lastFailure;
	throw new Error("The ChatGPT code expired. Start again.");
}

function decodeJwtPayload(token: string): Record<string, unknown> {
	const part = token.split(".")[1];
	if (!part) return {};
	try {
		const padded = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
		return JSON.parse(atob(padded)) as Record<string, unknown>;
	} catch {
		return {};
	}
}

/** Exchange the approval for tokens and write them as Codex's auth.json. */
export async function finishCodexLogin(approval: CodexAuthorization, deps: Pick<LoginDeps, "fetch">, now: () => Date = () => new Date(), redirectUri = `${CODEX_ISSUER}/deviceauth/callback`): Promise<string> {
	const form = [
		["grant_type", "authorization_code"],
		["code", approval.authorizationCode],
		["redirect_uri", redirectUri],
		["client_id", CODEX_CLIENT_ID],
		["code_verifier", approval.codeVerifier],
	].map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
	const response = await deps.fetch(`${CODEX_ISSUER}/oauth/token`, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: form,
	});
	if (!response.ok) throw new Error(`ChatGPT token exchange failed (${response.status}).`);
	const body = await response.json() as Record<string, unknown>;
	const { id_token: idToken, access_token: accessToken, refresh_token: refreshToken } = body;
	if (typeof idToken !== "string" || typeof accessToken !== "string" || typeof refreshToken !== "string") throw new Error("ChatGPT returned an incomplete sign-in.");
	const auth = decodeJwtPayload(idToken)["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
	const accountId = typeof auth?.chatgpt_account_id === "string" ? auth.chatgpt_account_id : undefined;
	return JSON.stringify({
		auth_mode: "chatgpt",
		OPENAI_API_KEY: null,
		tokens: { id_token: idToken, access_token: accessToken, refresh_token: refreshToken, ...(accountId ? { account_id: accountId } : {}) },
		last_refresh: now().toISOString(),
	}, null, 2);
}

/** Finish Codex's browser sign-in: the loopback code, exchanged as the CLI does, written as auth.json. */
export function finishCodexBrowserLogin(login: CodexBrowserLogin, code: string, deps: Pick<LoginDeps, "fetch">, now: () => Date = () => new Date()): Promise<string> {
	return finishCodexLogin({ authorizationCode: code, codeVerifier: login.verifier }, deps, now, login.redirectUri);
}

// ---- agy (Google Antigravity) ----------------------------------------------

// The protocol is the desktop's (packages/shared/cloud/agy-sign-in.ts): agy's
// own Google client, loopback on 127.0.0.1 at any port.
export { AGY_LOOPBACK_PATH, agyLoopbackRedirect };

export type AgyLogin = { authorizeUrl: string; verifier: string; state: string; redirectUri: string };

/** The Google authorization agy's own sign-in opens, with its PKCE pair. */
export async function startAgyLogin(deps: Pick<LoginDeps, "randomBytes" | "sha256Base64">, redirectUri: string): Promise<AgyLogin> {
	const verifier = base64Url(deps.randomBytes(32));
	const challenge = base64ToUrl(await deps.sha256Base64(verifier));
	const state = base64Url(deps.randomBytes(32));
	return { authorizeUrl: buildAgyAuthorizeUrl(redirectUri, challenge, state), verifier, state, redirectUri };
}
