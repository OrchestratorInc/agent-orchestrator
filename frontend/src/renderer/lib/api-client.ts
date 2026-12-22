import createClient from "openapi-fetch";
import type { paths } from "../../api/schema";
import type { DaemonStatus } from "../../shared/daemon-status";
import { daemonFailureMessage } from "./daemon-failure";
import { freshMachineSimActive, simulateFreshMachine } from "./fresh-machine-sim";
import { IS_DEV } from "./is-dev";
import { markApiError, withApiErrorOwnership } from "./reported-errors";

const initialApiBaseUrl = "http://127.0.0.1:3001";
let runtimeApiBaseUrl: string | null = null;
let daemonStatus: DaemonStatus = { state: "stopped" };

const baseUrlListeners = new Set<() => void>();

export function getApiBaseUrl(): string {
	return runtimeApiBaseUrl ?? "";
}

// Chromium allows six HTTP/1.1 connections per host, and every EventSource
// holds one for its whole life. The renderer keeps three to five streams open
// on the daemon, which left two or three connections for every other request,
// so one slow request queued the rest (Settings among them). A *.localhost name
// resolves to loopback in Chromium but is a separate host, so streams opened on
// it get their own connections. Only the loopback daemon address is remapped.
//
// Chromium resolves a *.localhost name to ::1 first, and the daemon's main
// listener is 127.0.0.1, so another process on [::1] at the daemon's port (or
// on a dual-stack ::) would receive these streams. The name is used only while
// the daemon reports that it serves [::1] at its port too (ipv6Loopback in its
// status); otherwise streams stay on 127.0.0.1.
const eventStreamHostname = "ao-events.localhost";
// Chat photos and videos get a third host for the same reason. A <video> loads
// at low priority, so while a turn streams the API's own requests take every
// free connection first and a posted video waited, black, for its metadata; a
// paused video that has not read its whole file also keeps its connection.
const mediaHostname = "ao-media.localhost";
let daemonServesIPv6Loopback = false;

/** Moves the loopback daemon address to `hostname` on the same port while the daemon serves [::1]. */
function loopbackAliasBaseUrl(baseUrl: string, hostname: string, ipv6Loopback: boolean): string {
	try {
		const url = new URL(baseUrl);
		if (!ipv6Loopback || url.hostname !== "127.0.0.1") return baseUrl.replace(/\/+$/, "");
		url.hostname = hostname;
		return url.href.replace(/\/+$/, "");
	} catch {
		return baseUrl.replace(/\/+$/, "");
	}
}

/** The base URL a daemon EventSource connects to; see eventStreamHostname. */
export function eventStreamBaseUrl(baseUrl: string, ipv6Loopback = daemonServesIPv6Loopback): string {
	return loopbackAliasBaseUrl(baseUrl, eventStreamHostname, ipv6Loopback);
}

/** The base URL chat photos and videos load from; see mediaHostname. */
export function mediaBaseUrl(baseUrl: string, ipv6Loopback = daemonServesIPv6Loopback): string {
	return loopbackAliasBaseUrl(baseUrl, mediaHostname, ipv6Loopback);
}

export function hasTrustedApiBaseUrl(): boolean {
	return runtimeApiBaseUrl !== null;
}

/**
 * Subscribe to base-URL changes (useSyncExternalStore-compatible). Long-lived
 * connections bound to a specific port — the terminal mux WebSocket, the SSE
 * stream — use this to rebind when the daemon comes back on a different port.
 */
export function subscribeApiBaseUrl(listener: () => void): () => void {
	baseUrlListeners.add(listener);
	return () => {
		baseUrlListeners.delete(listener);
	};
}

export function setApiBaseUrl(nextBaseUrl: string | null): void {
	const normalized = nextBaseUrl && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/*$/.test(nextBaseUrl) ? nextBaseUrl.replace(/\/+$/, "") : null;
	if (normalized === runtimeApiBaseUrl) return;
	runtimeApiBaseUrl = normalized;
	baseUrlListeners.forEach((listener) => listener());
}

// The renderer records every supervisor status here so API requests made while
// no daemon URL is trusted can return the actual startup failure, not a generic
// availability message.
export function setApiDaemonStatus(nextStatus: DaemonStatus): void {
	daemonStatus = nextStatus;
	daemonServesIPv6Loopback = nextStatus.state === "ready" && nextStatus.ipv6Loopback === true;
}

// Agent prompts name the user's time zone. The daemon may run on a remote host
// in another zone, so the app reports its own. Only writes carry it: spawns are
// POSTs, and a custom header on GETs would add a CORS preflight per polled URL.
export const CLIENT_TIME_ZONE_HEADER = "X-AO-Client-Time-Zone";
let clientTimeZone: { value: string; at: number } | undefined;
function currentTimeZone(): string {
	const now = Date.now();
	if (!clientTimeZone || now - clientTimeZone.at > 60_000) {
		let value = "";
		try { value = Intl.DateTimeFormat().resolvedOptions().timeZone ?? ""; } catch { /* unsupported */ }
		clientTimeZone = { value, at: now };
	}
	return clientTimeZone.value;
}
export function tagClientTimeZone(input: Request): void {
	if (input.method === "GET" || input.method === "HEAD" || input.method === "OPTIONS") return;
	const zone = currentTimeZone();
	if (!zone || input.headers.has(CLIENT_TIME_ZONE_HEADER)) return;
	try { input.headers.set(CLIENT_TIME_ZONE_HEADER, zone); } catch { /* immutable headers: send without it */ }
}

export async function reportingFetch(input: Request): Promise<Response> {
	const url = new URL(input.url);
	if (url.origin !== runtimeApiBaseUrl || url.username || url.password) throw new Error("Local daemon is unavailable");
	tagClientTimeZone(input);
	try {
		return await fetch(input, { redirect: "error" });
	} catch (error) {
		markApiError(error);
		throw error;
	}
}

async function runtimeFetch(input: Request): Promise<Response> {
	tagClientTimeZone(input);
	const baseUrl = runtimeApiBaseUrl;
	const send = async (): Promise<Response> => {
		if (!baseUrl) {
			return fetch(input, { redirect: "error" });
		}

		const url = new URL(input.url);
		const target = new URL(baseUrl);
		target.pathname = url.pathname;
		target.search = url.search;
		target.hash = url.hash;
		if (target.href === input.url) {
			return fetch(input, { redirect: "error" });
		}

		// Rebase onto the runtime base URL by copying fields explicitly and
		// buffering the body. `new Request(target, input)` reads the source
		// request's `duplex` getter, which Electron's Chromium lacks — it throws
		// "The duplex member must be specified" for any request with a body, so
		// every POST would fail in the packaged app. API bodies are small JSON;
		// buffering sidesteps streaming-duplex semantics entirely.
		const body = input.method === "GET" || input.method === "HEAD" ? undefined : await input.arrayBuffer();
		return fetch(target, {
			method: input.method,
			headers: input.headers,
			body,
			signal: input.signal,
			credentials: input.credentials,
			cache: input.cache,
			redirect: "error",
			referrerPolicy: input.referrerPolicy,
			integrity: input.integrity,
			keepalive: input.keepalive,
		});
	};

	// Dev builds with Developer mode on can simulate a new machine for walking
	// first-run onboarding (fresh-machine-sim). Ahead of the daemon check, so
	// the browser preview, which has no daemon, is answered too. IS_DEV folds
	// to false in production, which strips this.
	if (IS_DEV && freshMachineSimActive()) {
		const simulated = await simulateFreshMachine(input, send);
		if (simulated) return simulated;
	}

	if (baseUrl === null) {
		return new Response(JSON.stringify({ message: daemonFailureMessage(daemonStatus), code: daemonStatus.code }), {
			status: 503,
			headers: { "Content-Type": "application/json" },
		});
	}

	try {
		return await send();
	} catch (error) {
		markApiError(error);
		throw error;
	}
}

export const apiClient = withApiErrorOwnership(createClient<paths>({
	baseUrl: initialApiBaseUrl,
	fetch: runtimeFetch,
}));

// Build each request against the daemon's current address, so runtimeFetch
// passes it straight to fetch. Rebasing a request built against the
// placeholder base has to buffer its body asynchronously, which held every
// POST back behind whatever React rendered in the same click (a new terminal
// waited ~20 ms for its own tab to render). runtimeFetch still rebases a
// request built before the daemon's address changed.
type RequestInit = { baseUrl?: string } | undefined;
const withRuntimeBase = (init: RequestInit): RequestInit =>
	runtimeApiBaseUrl && !init?.baseUrl ? { ...init, baseUrl: runtimeApiBaseUrl } : init;
const HTTP_METHODS = ["GET", "PUT", "POST", "DELETE", "OPTIONS", "HEAD", "PATCH", "TRACE"] as const;
// The client's methods are generic over every path; this untyped view only
// forwards their arguments, so callers keep the client's own signatures.
const clientMethods = apiClient as unknown as Record<
	(typeof HTTP_METHODS)[number],
	(url: unknown, init?: RequestInit) => unknown
> & { request: (method: unknown, url: unknown, init?: RequestInit) => unknown };
for (const method of HTTP_METHODS) {
	const send = clientMethods[method];
	clientMethods[method] = (url, init) => send(url, withRuntimeBase(init));
}
const sendRequest = clientMethods.request;
clientMethods.request = (method, url, init) => sendRequest(method, url, withRuntimeBase(init));

/**
 * Human-readable message from an openapi-fetch `error` value. The daemon's
 * error body is `{ error, code, message, requestId }` (backend apierr) — a
 * plain object, so `String(error)` renders "[object Object]". Falls back
 * through Error instances and strings.
 */
export function apiErrorCode(error: unknown): string | undefined {
	if (typeof error === "object" && error !== null) {
		const body = error as { code?: unknown };
		if (typeof body.code === "string" && body.code !== "") return body.code;
	}
	return undefined;
}

/** Structured recovery metadata from the daemon's stable error envelope. */
export function apiErrorDetails(error: unknown): Record<string, unknown> | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const details = (error as { details?: unknown }).details;
	return typeof details === "object" && details !== null && !Array.isArray(details)
		? (details as Record<string, unknown>)
		: undefined;
}

/** Correlation id from the daemon's stable error envelope. */
export function apiErrorRequestId(error: unknown): string | undefined {
	if (typeof error === "object" && error !== null) {
		const body = error as { requestId?: unknown };
		if (typeof body.requestId === "string" && body.requestId !== "") return body.requestId;
	}
	return undefined;
}

export function apiErrorMessage(error: unknown, fallback = "Request failed"): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string" && error !== "") return error;
	if (typeof error === "object" && error !== null) {
		const body = error as { code?: unknown; message?: unknown; error?: unknown };
		if (typeof body.error === "object" && body.error !== null) {
			return apiErrorMessage(body.error, fallback);
		}
		if (typeof body.message === "string" && body.message !== "") {
			return body.message;
		}
		if (typeof body.error === "string" && body.error !== "") return body.error;
	}
	return fallback;
}
