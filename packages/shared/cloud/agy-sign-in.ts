// agy (Google Antigravity CLI) signs in with Google through its own OAuth
// client: PKCE in the browser, back on a 127.0.0.1 loopback redirect. agy has
// no login command (its sign-in lives in its TUI), so the desktop and the phone
// each run this flow themselves, the same way, and send the control plane the
// same google_oauth credential. Plain strings only: no Node, DOM or React
// Native API, so it runs in Electron and in Hermes alike.
//
// Google's token exchange also needs the client's secret, which is not in this
// repository: each app passes the one its build or environment has.

import { AoError } from "../telemetry/ao-error";

export const AGY_OAUTH_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
export const AGY_OAUTH_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";

/** The loopback path the redirect names; any port. */
export const AGY_LOOPBACK_PATH = "/oauth-callback";

export function agyLoopbackRedirect(port: number): string {
	return `http://127.0.0.1:${port}${AGY_LOOPBACK_PATH}`;
}

// The scopes agy itself asks for; Cloud Code refuses a token without them.
export const AGY_OAUTH_SCOPES = [
	"https://www.googleapis.com/auth/cloud-platform",
	"https://www.googleapis.com/auth/userinfo.email",
	"https://www.googleapis.com/auth/userinfo.profile",
	"https://www.googleapis.com/auth/cclog",
	"https://www.googleapis.com/auth/experimentsandconfigs",
	"https://www.googleapis.com/auth/aicode",
	"openid",
] as const;

function formEncode(params: Record<string, string>): string {
	return Object.entries(params).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
}

/**
 * The Google authorize URL for agy's PKCE loopback sign-in. Offline access
 * with consent makes Google return the refresh token the control plane keeps
 * the login alive with.
 */
export function buildAgyAuthorizeUrl(redirectUri: string, codeChallenge: string, state: string): string {
	return `${AGY_OAUTH_AUTHORIZE_URL}?${formEncode({
		client_id: AGY_OAUTH_CLIENT_ID,
		response_type: "code",
		redirect_uri: redirectUri,
		scope: AGY_OAUTH_SCOPES.join(" "),
		code_challenge: codeChallenge,
		code_challenge_method: "S256",
		access_type: "offline",
		prompt: "consent",
		state,
	})}`;
}

/** The form body that exchanges the code; the redirect must match the authorize request's byte for byte. */
export function agyTokenRequestBody(exchange: { code: string; redirectUri: string; codeVerifier: string; clientSecret: string }): string {
	return formEncode({
		grant_type: "authorization_code",
		code: exchange.code,
		redirect_uri: exchange.redirectUri,
		client_id: AGY_OAUTH_CLIENT_ID,
		client_secret: exchange.clientSecret,
		code_verifier: exchange.codeVerifier,
	});
}

/**
 * Google's token response as the sign-in agy keeps in its
 * antigravity-oauth-token file: the google_oauth credential the control plane
 * stores. The cloud worker gets only a placeholder copy; the model proxy uses
 * (and refreshes) this one.
 */
export function agySignInDocument(token: Record<string, unknown>, email: string, now: Date): string {
	const accessToken = token.access_token;
	const refreshToken = token.refresh_token;
	if (typeof accessToken !== "string" || accessToken === "") throw new AoError("AGY_SIGNIN_NO_ACCESS_TOKEN", "Google did not return an access token.");
	if (typeof refreshToken !== "string" || refreshToken === "") throw new AoError("AGY_SIGNIN_NO_REFRESH_TOKEN", "Google did not return a refresh token.");
	const expiresIn = typeof token.expires_in === "number" && token.expires_in > 0 ? token.expires_in : 3600;
	return JSON.stringify({
		token: {
			access_token: accessToken,
			token_type: typeof token.token_type === "string" && token.token_type !== "" ? token.token_type : "Bearer",
			refresh_token: refreshToken,
			expiry: new Date(now.getTime() + expiresIn * 1000).toISOString(),
			expires_in: expiresIn,
		},
		auth_method: "consumer",
		id_token_email: email,
	});
}

type Fetch = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string; redirect?: "error"; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * Exchanges the code and names the Google account: the credential the control
 * plane stores. `signal` ends both requests when the sign-in ends early
 * (cancelled, timed out): closing the loopback does not. The token expires
 * counting from when Google issued it, not from when the account came back.
 */
export async function finishAgySignIn(
	exchange: { code: string; redirectUri: string; codeVerifier: string; clientSecret: string },
	fetch: Fetch,
	options: { signal?: AbortSignal; now?: () => Date } = {},
): Promise<string> {
	const now = options.now ?? (() => new Date());
	const tokenRes = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
		method: "POST",
		redirect: "error",
		signal: options.signal,
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: agyTokenRequestBody(exchange),
	});
	if (!tokenRes.ok) throw new AoError("AGY_SIGNIN_TOKEN_EXCHANGE_FAILED", `Google token exchange failed (HTTP ${tokenRes.status}).`);
	const token = (await tokenRes.json()) as Record<string, unknown>;
	const issuedAt = now();
	const userRes = await fetch(GOOGLE_USERINFO_URL, {
		redirect: "error",
		signal: options.signal,
		headers: { Authorization: `Bearer ${String(token.access_token ?? "")}` },
	});
	if (!userRes.ok) throw new AoError("AGY_SIGNIN_USERINFO_FAILED", "Google did not confirm the signed-in account.");
	const user = (await userRes.json()) as { email?: unknown };
	return agySignInDocument(token, typeof user.email === "string" ? user.email : "", issuedAt);
}
