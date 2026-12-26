import { readCookie } from "./http";

// The longest a browser keeps a cookie. The vault ends an idle session, so no later answer has to set or clear this one.
const SESSION_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
const SIGN_IN_MAX_AGE_SECONDS = 10 * 60;
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;

export type PendingSignIn = { state: string; verifier: string; returnTo: string };

function secure(request: Request): boolean {
	return new URL(request.url).protocol === "https:";
}

// __Host- keeps another subdomain from setting it; browsers take the prefix only over https.
function name(request: Request, base: string): string {
	return secure(request) ? `__Host-${base}` : base;
}

function cookie(request: Request, base: string, value: string, maxAgeSeconds: number): string {
	return [`${name(request, base)}=${value}`, "Path=/", `Max-Age=${maxAgeSeconds}`, "HttpOnly", "SameSite=Lax", ...(secure(request) ? ["Secure"] : [])].join("; ");
}

export function readSessionId(request: Request): string | null {
	const value = readCookie(request, name(request, "ao_session"));
	return value && TOKEN.test(value) ? value : null;
}

export function sessionCookie(request: Request, id: string): string {
	return cookie(request, "ao_session", id, SESSION_MAX_AGE_SECONDS);
}

export function clearSessionCookie(request: Request): string {
	return cookie(request, "ao_session", "", 0);
}

export function signInCookie(request: Request, pending: PendingSignIn): string {
	const value = [pending.verifier, encodeURIComponent(pending.returnTo)].join(".");
	return cookie(request, `ao_sign_in_${pending.state}`, value, SIGN_IN_MAX_AGE_SECONDS);
}

export function readSignIn(request: Request, state: string | null): PendingSignIn | null {
	if (!state || !TOKEN.test(state)) return null;
	const value = readCookie(request, name(request, `ao_sign_in_${state}`)) ?? "";
	const separator = value.indexOf(".");
	const verifier = value.slice(0, Math.max(separator, 0));
	if (!TOKEN.test(verifier)) return null;
	let returnTo = "/";
	try {
		returnTo = decodeURIComponent(value.slice(separator + 1));
	} catch {
		returnTo = "/";
	}
	return { state, verifier, returnTo: safeReturnPath(returnTo) };
}

export function clearSignInCookie(request: Request, state: string): string {
	return cookie(request, `ao_sign_in_${state}`, "", 0);
}

const RELATIVE_BASE = "https://app.invalid";

/** Read as a browser would: it drops tabs and takes a backslash for a slash, so "/\t/x" names another site. */
export function safeReturnPath(value: string | null): string {
	if (!value?.startsWith("/") || value.length > 2048) return "/";
	try {
		const url = new URL(value, RELATIVE_BASE);
		return url.origin === RELATIVE_BASE && !url.pathname.startsWith("//") ? `${url.pathname}${url.search}${url.hash}` : "/";
	} catch {
		return "/";
	}
}
