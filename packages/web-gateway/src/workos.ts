import type { GatewayConfig } from "./config";
import { isRecord } from "./http";

export type AccountUser = { id: string; email: string; displayName: string; avatarUrl?: string };
export type Grant = { accessToken: string; refreshToken: string; user: AccountUser };
export type GrantResult = { status: "ok"; grant: Grant } | { status: "refused" } | { status: "unavailable" };

type GrantRequest =
	| { grant_type: "authorization_code"; code: string; code_verifier: string }
	| { grant_type: "refresh_token"; refresh_token: string };

const REQUEST_TIMEOUT_MS = 15_000;

function base64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(byteLength = 32): string {
	return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function sha256(value: string): Promise<string> {
	return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

/** A claim the control plane verifies; it is only read here. */
export function jwtClaim(token: string, name: string): unknown {
	try {
		const payload = (token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
		const claims: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), (char) => char.charCodeAt(0))));
		return isRecord(claims) ? claims[name] : undefined;
	} catch {
		return undefined;
	}
}

export function authorizeUrl(config: GatewayConfig, options: { redirectUri: string; challenge: string; state: string; prompt?: "login" }): string {
	const url = new URL(`${config.workosApiUrl}/user_management/authorize`);
	url.searchParams.set("client_id", config.workosClientId);
	url.searchParams.set("provider", "authkit");
	url.searchParams.set("response_type", "code");
	url.searchParams.set("redirect_uri", options.redirectUri);
	url.searchParams.set("code_challenge", options.challenge);
	url.searchParams.set("code_challenge_method", "S256");
	url.searchParams.set("state", options.state);
	if (options.prompt) url.searchParams.set("prompt", options.prompt);
	return url.toString();
}

export function logoutUrl(config: GatewayConfig, workosSessionId: string, returnTo: string | null): string {
	const url = new URL(`${config.workosApiUrl}/user_management/sessions/logout`);
	url.searchParams.set("session_id", workosSessionId);
	if (returnTo) url.searchParams.set("return_to", returnTo);
	return url.toString();
}

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function readUser(value: unknown): AccountUser | null {
	if (!isRecord(value) || !text(value.id) || !text(value.email)) return null;
	const avatarUrl = text(value.profile_picture_url);
	return {
		id: text(value.id),
		email: text(value.email),
		displayName: text(value.name) || [text(value.first_name), text(value.last_name)].filter(Boolean).join(" ") || text(value.email),
		...(avatarUrl.startsWith("https://") ? { avatarUrl } : {}),
	};
}

const DEAD_GRANT = /invalid_grant|refresh token (?:already consumed|expired|revoked)|session has already ended/i;

/** Only an answer that names the grant as dead is a refusal; anything else may pass and keeps the session. */
export async function authenticate(config: GatewayConfig, grant: GrantRequest, fetchImpl: typeof fetch): Promise<GrantResult> {
	let response: Response;
	let body: unknown;
	try {
		response = await fetchImpl(`${config.workosApiUrl}/user_management/authenticate`, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify({ client_id: config.workosClientId, ...grant }),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		body = await response.json().catch(() => null);
	} catch {
		return { status: "unavailable" };
	}
	if (!response.ok) return response.status < 500 && DEAD_GRANT.test(JSON.stringify(body)) ? { status: "refused" } : { status: "unavailable" };
	const user = isRecord(body) ? readUser(body.user) : null;
	if (!isRecord(body) || !user || !text(body.access_token) || !text(body.refresh_token)) return { status: "unavailable" };
	return { status: "ok", grant: { accessToken: text(body.access_token), refreshToken: text(body.refresh_token), user } };
}
