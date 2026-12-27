// agy (Google Antigravity CLI) signs in with Google through its own OAuth
// client: PKCE in the browser, back on a 127.0.0.1 loopback redirect. agy has
// no login command (its sign-in lives in its TUI), so the desktop and the phone
// each run this flow themselves, the same way. Plain strings only: no Node, DOM
// or React Native API, so it runs in Electron and in Hermes alike.
//
// Google's token exchange needs the client's secret, which only the control
// plane holds: each app sends POST /me/providers/agy/google-sign-in the code,
// the PKCE verifier and this redirect, and saves the google_oauth sign-in it
// answers with.

export const AGY_OAUTH_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
export const AGY_OAUTH_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";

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
