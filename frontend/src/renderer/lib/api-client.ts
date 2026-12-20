import createClient from "openapi-fetch";
import type { components, paths } from "../../api/schema";
import type { DaemonStatus } from "../../shared/daemon-status";
import { daemonFailureMessage } from "./daemon-failure";
import { freshMachineSimActive, simulateFreshMachine } from "./fresh-machine-sim";
import { IS_DEV } from "./is-dev";
import { captureRendererEvent } from "./telemetry";
import { captureApiErrorToSentry } from "./sentry";
import { isExpectedTimeout, markApiError, withApiErrorOwnership } from "./reported-errors";

function devApiBaseUrl(): string {
	return typeof window === "undefined" ? "http://127.0.0.1:3001" : window.location.origin;
}

const explicitApiBaseUrl = import.meta.env.VITE_AO_API_BASE_URL;
const initialApiBaseUrl = explicitApiBaseUrl ?? (import.meta.env.DEV ? devApiBaseUrl() : "http://127.0.0.1:3001");

let runtimeApiBaseUrl: string | null = explicitApiBaseUrl ?? null;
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
	const normalized = (nextBaseUrl ?? explicitApiBaseUrl ?? null)?.replace(/\/+$/, "") ?? null;
	if (normalized === runtimeApiBaseUrl) return;
	runtimeApiBaseUrl = normalized;
	baseUrlListeners.forEach((listener) => listener());
}

export function getApiDaemonStatus(): DaemonStatus {
	return daemonStatus;
}

// The renderer records every supervisor status here so API requests made while
// no daemon URL is trusted can return the actual startup failure, not a generic
// availability message.
export function setApiDaemonStatus(nextStatus: DaemonStatus): void {
	daemonStatus = nextStatus;
	daemonServesIPv6Loopback = nextStatus.state === "ready" && nextStatus.ipv6Loopback === true;
}

// Route templates from the generated OpenAPI schema (frontend/src/api/schema.ts).
// Operation strings sent to telemetry must never contain raw IDs (project IDs
// are user-chosen strings), so we match each request path against these
// templates and report the template — collapsing `{param}` to `:id` — rather
// than guessing which segments are identifiers. Matching from the schema keeps
// static child routes (notifications/read-all, sessions/cleanup) intact and
// still normalizes IDs for every resource, including ones a segment heuristic
// would miss (orchestrators/{id}). Keep in sync with schema.ts.
const ROUTE_TEMPLATES = [
    "/api/v1/awake", "/api/v1/awake/sessions", "/api/v1/awake/stop", "/api/v1/awake/resume",
    "/api/v1/session-import",
	"/api/v1/agents",
	"/api/v1/attachment-uploads",
	"/api/v1/agents/install-jobs",
	"/api/v1/agents/auth-plans",
	"/api/v1/agents/installers",
	"/api/v1/agents/refresh",
	"/api/v1/agents/readiness",
	"/api/v1/agents/readiness/ensure",
	"/api/v1/agents/{agent}/auth",
	"/api/v1/agents/{agent}/endpoint",
	"/api/v1/agents/{agent}/auth/operations",
	"/api/v1/agents/{agent}/auth/operations/{operationId}",
	"/api/v1/agents/{agent}/auth/operations/{operationId}/code",
	"/api/v1/agents/{agent}/logout",
	"/api/v1/agents/{agent}/connect",
	"/api/v1/settings/harness-defaults/{agent}",
	"/api/v1/settings/cloud-skills/local", "/api/v1/settings/cloud-skills/local/{folder}/bundle",
	"/api/v1/agents/{agent}/install",
	"/api/v1/agents/codex/accounts",
	"/api/v1/agents/codex/accounts/{accountId}",
	"/api/v1/agents/codex/accounts/ensure",
	"/api/v1/agents/codex/accounts/{accountId}/login-terminal",
	"/api/v1/agents/codex/accounts/{accountId}/logout",
	"/api/v1/agents/codex/accounts/{accountId}/reset-credit/consume",
	"/api/v1/agents/codex/accounts/events",
	"/api/v1/agents/codex/accounts/login-terminal",
	"/api/v1/agents/codex/accounts/login-operations/{operationId}/verify",
	"/api/v1/agents/codex/accounts/login-operations/{operationId}/cancel",
	"/api/v1/agents/codex/account-switches",
	"/api/v1/agents/codex/account-switches/{switchId}",
	"/api/v1/agents/accounts",
	"/api/v1/agents/accounts/usage",
	"/api/v1/agents/accounts/login",
	"/api/v1/agents/accounts/login/{operationId}/verify",
	"/api/v1/agents/accounts/login/{operationId}/cancel",
	"/api/v1/agents/accounts/sessions/{sessionId}",
	"/api/v1/agents/accounts/{accountId}",
	"/api/v1/agents/accounts/{accountId}/default",
	"/api/v1/agents/accounts/{accountId}/reset-credit",
	"/api/v1/agents/{agent}/models",
	"/api/v1/agents/{agent}/models/refresh",
	"/api/v1/agents/{agent}/probe",
	"/api/v1/agents/{agent}/skills",
	"/api/v1/agents/{agent}/verify",
	"/api/v1/desktop/sessions/{sessionId}/workspace",
	"/api/v1/desktop/cloud-suggestions/sessions/{sessionId}/advice",
	"/api/v1/desktop/cloud-suggestions/sessions/{sessionId}/requests",
	"/api/v1/desktop/cloud-suggestions/state",
	"/api/v1/desktop/cloud-suggestions/requests",
	"/api/v1/desktop/cloud-suggestions/requests/{requestId}/outcome",
	"/api/v1/events",
	"/api/v1/import",
	"/api/v1/imports/prepare-git",
	"/api/v1/imports/validate",
	"/api/v1/notifications",
	"/api/v1/notifications/{id}",
	"/api/v1/notifications/read-all",
	"/api/v1/notifications/stream",
	"/api/v1/orchestrators",
	"/api/v1/orchestrators/{id}",
	"/api/v1/projects",
"/api/v1/projects/clone",
	"/api/v1/projects/clone/prepare",
	"/api/v1/projects/clone/prepare/stream",
	"/api/v1/projects/clone/check",
	"/api/v1/projects/clone/cleanup",
	"/api/v1/projects/initialize",
	"/api/v1/projects/{id}",
	"/api/v1/projects/{id}/config",
	"/api/v1/prs/{id}/merge",
	"/api/v1/prs/{id}/resolve-comments",
	"/api/v1/prs/{id}/state",
	"/api/v1/prs/{id}/comments",
	"/api/v1/prs/{id}/attachment-access",
	"/api/v1/prs/{id}/merge-access",
	"/api/v1/sessions",
	"/api/v1/sessions/background-tasks",
	"/api/v1/sessions/{sessionId}/background-tasks",
	"/api/v1/sessions/{sessionId}/background-tasks/{taskId}/output",
	"/api/v1/sessions/{sessionId}/background-tasks/{taskId}/stop",
	"/api/v1/sessions/{sessionId}",
	"/api/v1/sessions/{sessionId}/activity",
	"/api/v1/sessions/{sessionId}/canvas",
	"/api/v1/sessions/{sessionId}/canvas/comments",
	"/api/v1/sessions/{sessionId}/canvas/comments/resolve",
	"/api/v1/sessions/{sessionId}/canvas/comments/sent",
	"/api/v1/sessions/{sessionId}/canvas/events",
	"/api/v1/sessions/{sessionId}/canvas/export",
	"/api/v1/sessions/{sessionId}/canvas/frames",
	"/api/v1/sessions/{sessionId}/canvas/frames/delete",
	"/api/v1/sessions/{sessionId}/canvas/frames/{frameId}",
	"/api/v1/sessions/{sessionId}/canvas/frames/{frameId}/source",
	"/api/v1/sessions/{sessionId}/exit-agent",
	"/api/v1/sessions/{sessionId}/interface-transition",
	"/api/v1/sessions/{sessionId}/kill",
	"/api/v1/sessions/{sessionId}/media/{mediaId}/artifact",
	"/api/v1/sessions/{sessionId}/pr",
	"/api/v1/sessions/{sessionId}/pr/claim",
	"/api/v1/sessions/{sessionId}/preview",
	"/api/v1/sessions/{sessionId}/preview/files/*",
	"/api/v1/sessions/{sessionId}/preview/server",
	"/api/v1/sessions/{sessionId}/provider-switch",
	"/api/v1/sessions/{sessionId}/renders/{renderId}/artifact",
	"/api/v1/sessions/{sessionId}/resume-agent",
	"/api/v1/sessions/{sessionId}/restore",
	"/api/v1/sessions/{sessionId}/reviews",
	"/api/v1/sessions/{sessionId}/reviews/cancel",
	"/api/v1/sessions/{sessionId}/reviews/comments/resolve",
	"/api/v1/sessions/{sessionId}/reviews/submit",
	"/api/v1/sessions/{sessionId}/reviews/trigger",
	"/api/v1/sessions/{sessionId}/rollback",
	"/api/v1/sessions/{sessionId}/send",
	"/api/v1/sessions/{sessionId}/workspace/events",
	"/api/v1/sessions/{sessionId}/workspace/file",
	"/api/v1/sessions/{sessionId}/workspace/files",
	"/api/v1/sessions/cleanup",
] as const;

// Resource collections whose next path segment is an identifier. Only used as a
// defensive fallback for paths not covered by ROUTE_TEMPLATES; keeps IDs out of
// telemetry for known collections even if a route is ever missed above.
const RESOURCE_SEGMENTS = new Set([
	"agents",
	"projects",
	"sessions",
	"notifications",
	"workspaces",
	"prs",
	"media",
	"orchestrators",
]);

// Match a path against one template. `{param}` matches any single segment
// (reported as `:id`), a trailing `*` matches the remaining path, and every
// other segment must match literally. Returns the normalized template plus a
// score = number of literal segments matched, so the most specific template
// wins when several match (e.g. `read-all` beats `{id}`).
function matchRouteTemplate(pathname: string, template: string): { normalized: string; score: number } | null {
	const pathSegs = pathname.split("/");
	const tmplSegs = template.split("/");
	const out: string[] = [];
	let score = 0;
	for (let i = 0; i < tmplSegs.length; i += 1) {
		const t = tmplSegs[i];
		if (t === "*") {
			out.push("*");
			return { normalized: out.join("/"), score };
		}
		const p = pathSegs[i];
		if (p === undefined) return null;
		if (t.startsWith("{") && t.endsWith("}")) {
			out.push(":id");
		} else if (t === p) {
			out.push(t);
			score += 1;
		} else {
			return null;
		}
	}
	if (pathSegs.length !== tmplSegs.length) return null;
	return { normalized: out.join("/"), score };
}

function fallbackNormalize(pathname: string): string {
	const segments = pathname.split("/");
	// A remote host's path starts with its proxy's secret, which may hold no digit.
	if (segments[1] && segments[2] === "api") segments[1] = ":id";
	for (let i = 0; i < segments.length - 1; i += 1) {
		if (segments[i] === "received-skills") {
			// A computer's id, then a skill's folder, which the person named.
			segments.fill(":id", i + 1);
			break;
		}
		if (RESOURCE_SEGMENTS.has(segments[i]) && segments[i + 1]) {
			segments[i + 1] = ":id";
			i += 1;
		}
	}
	// Route words never contain a digit, apart from the API version; any other
	// segment with one is an identifier (a side-chat UUID, a shell terminal ID).
	return segments.map((segment) => (/\d/.test(segment) && !/^v\d+$/.test(segment) ? ":id" : segment)).join("/");
}

export function normalizeApiOperation(method: string, pathname: string): string {
	let best: { normalized: string; score: number } | null = null;
	for (const template of ROUTE_TEMPLATES) {
		const match = matchRouteTemplate(pathname, template);
		if (match && (best === null || match.score > best.score)) best = match;
	}
	return `${method.toUpperCase()} ${best?.normalized ?? fallbackNormalize(pathname)}`;
}

type ApiErrorCategory = "daemon_unavailable" | "network_error" | "http_4xx" | "http_5xx";

// One event per (operation, category, status) per window: a daemon outage
// makes every polling query fail at once and on every retry — the failure
// signal matters, the storm does not.
const API_ERROR_DEDUPE_MS = 30_000;
// These codes are the successful or expected outcome of a probe: Codex is not
// wired in this process, or a shell the user already closed. Other 401 and
// 404 responses still report, including an expired GitHub token.
const EXPECTED_API_ERROR_CODES = new Set([
	"UPSTREAM_UNAVAILABLE",
	"HOST_IDENTITY_UNVERIFIED",
	"CODEX_ACCOUNT_MANAGEMENT_UNAVAILABLE",
	"SHELL_TERMINAL_NOT_FOUND",
	// A page or pull request its host would not return to a link hover. The
	// daemon keeps these 502s out of its own Sentry too.
	"LINK_PREVIEW_FETCH_FAILED",
	"PR_PREVIEW_FETCH_FAILED",
	"LINK_PREVIEW_NOT_FOUND",
	// The move banner's poll while the agent has not asked to move.
	"NO_MOVE_REQUEST",
	"REMOTE_ACCESS_OFF",
	// The suggestion hook retries or drops these on its own.
	"CHAT_PROMPT_SUGGESTION_STALE",
	"CHAT_PROMPT_SUGGESTION_BUSY",
	// The Files view rereads a snapshot that moved under it.
	"WORKSPACE_SNAPSHOT_STALE",
	// The update dialog lists the sessions to end first.
	"HARNESS_ACTIVE",
	// A remote host paired with a device token; the reporter stops asking it.
	"ATTENTION_REQUIRES_DESKTOP",
	// The composer rereads background tasks every 5 s; the agent was busy or gone.
	"BACKGROUND_TASKS_UNAVAILABLE",
	// The person cancelled a move, or did so after its session had moved.
	"MOVE_CANCELLED",
	"MOVE_TOO_LATE",
]);

// Codes that are an expected state only on one route.
const RESUME_STATE_CODES = new Set(["SESSION_OPEN_ELSEWHERE", "AGENT_NOT_EXITED", "AGENT_RESUME_IN_PROGRESS"]);
const EXPECTED_OPERATION_CODES = new Map<string, ReadonlySet<string>>([
	["POST /api/v1/sessions/:id/resume-agent", RESUME_STATE_CODES],
	["POST /:id/api/v1/sessions/:id/resume-agent", RESUME_STATE_CODES],
	// A host older than skill sharing, one with view only access, and a skill a
	// host does not take: Settings says each of them.
	["GET /:id/api/v1/received-skills/:id", new Set(["ROUTE_NOT_FOUND"])],
	["PUT /:id/api/v1/received-skills/:id/:id", new Set([
		"VIEW_ONLY", "SKILL_FOLDER_INVALID", "SKILL_NAME_RESERVED", "SKILL_LIBRARY_FULL", "SKILL_TOO_LARGE", "SKILL_HASH_MISMATCH", "SKILL_INVALID",
		"SKILL_UNREADABLE", "SKILL_WITHDRAWN",
	])],
	["DELETE /:id/api/v1/received-skills/:id/:id", new Set(["VIEW_ONLY"])],
	["DELETE /:id/api/v1/received-skills/:id", new Set(["VIEW_ONLY"])],
]);

function expectedApiErrorCode(operation: string, code?: string): boolean {
	if (!code) return false;
	if (EXPECTED_API_ERROR_CODES.has(code) || EXPECTED_OPERATION_CODES.get(operation)?.has(code)) return true;
	// A connected computer's routes normalize to /:id/...; an older host lacks some of them.
	return code === "ROUTE_NOT_FOUND" && operation.slice(operation.indexOf(" ") + 1).startsWith("/:id/");
}

// Conversation probes that 409 while the chat controller is not ready.
// Exact normalized operations only, so a later 409 on another skills or
// models route still reports.
const EXPECTED_PROBE_CONFLICTS = new Set([
	"POST /api/v1/sessions/:id/workspace/diffs",
	"GET /api/v1/sessions/:id/conversation/config-options",
	"GET /api/v1/sessions/:id/conversation/models",
	"GET /api/v1/sessions/:id/conversation/skills",
	"GET /api/v1/sessions/:id/conversation/goal",
	// A remote host older than the new chat page's skill scan answers 404; the
	// page keeps the list a session last reported.
	"GET /api/v1/agents/:id/skills",
]);

function expectedProbeConflict(operation: string, status?: number): boolean {
	return status === 409 && EXPECTED_PROBE_CONFLICTS.has(operation);
}
const lastApiErrorAt = new Map<string, number>();

function reportApiError(
	operation: string,
	category: ApiErrorCategory,
	status?: number,
	code?: string,
	requestId?: string,
	message?: string,
): void {
	const key = `${operation}|${category}|${status ?? ""}`;
	const now = Date.now();
	const last = lastApiErrorAt.get(key);
	if (last !== undefined && now - last < API_ERROR_DEDUPE_MS) return;
	lastApiErrorAt.set(key, now);
	void captureRendererEvent("ao.requests.failed", {
		operation,
		error_category: category,
		status,
		error_code: code,
	});
	if (category !== "daemon_unavailable" && !(status !== undefined && status >= 400 && status < 500 && EXPECTED_PROBE_CONFLICTS.has(operation))) {
		captureApiErrorToSentry(operation, category, status, code, requestId, message);
	}
}

// Reads the daemon error envelope's `code` (via a clone so the caller still
// gets an unconsumed body) and reports the failure unless it is expected.
async function reportResponseError(operation: string, response: Response): Promise<void> {
	let code: string | undefined;
	let requestId: string | undefined;
	let message: string | undefined;
	try {
		const body = (await response.clone().json()) as Partial<components["schemas"]["APIError"]>;
		if (typeof body?.code === "string" && body.code !== "") code = body.code;
		if (typeof body?.message === "string") message = body.message;
		if (typeof body?.requestId === "string" && body.requestId !== "") requestId = body.requestId;
	} catch {
		// Non-JSON or empty body: fall back to status-only classification.
	}
	if (!expectedApiErrorCode(operation, code) && !expectedProbeConflict(operation, response.status)) reportApiError(
		operation,
		response.status >= 500 ? "http_5xx" : "http_4xx",
		response.status,
		code,
		requestId,
		message,
	);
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

// A fetch for clients that talk to a daemon directly (a connected remote host)
// rather than through runtimeFetch's rebasing. Failures are reported the same
// way the local client reports them; they used to be invisible.
export async function reportingFetch(input: Request): Promise<Response> {
	tagClientTimeZone(input);
	const operation = normalizeApiOperation(input.method, new URL(input.url).pathname);
	let response: Response;
	try {
		response = await fetch(input);
	} catch (error) {
		markApiError(error);
		if (!(error instanceof DOMException && error.name === "AbortError")) reportApiError(operation, "network_error");
		throw error;
	}
	if (!response.ok) await reportResponseError(operation, response);
	return response;
}

async function runtimeFetch(input: Request): Promise<Response> {
	tagClientTimeZone(input);
	const operation = normalizeApiOperation(input.method, new URL(input.url).pathname);
	const baseUrl = runtimeApiBaseUrl;
	const send = async (): Promise<Response> => {
		if (!baseUrl) {
			return fetch(input);
		}

		const url = new URL(input.url);
		const target = new URL(url.pathname + url.search + url.hash, baseUrl);
		if (target.href === input.url) {
			return fetch(input);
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
			redirect: input.redirect,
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
		if (daemonStatus.state !== "starting") reportApiError(operation, "daemon_unavailable", 503);
		return new Response(JSON.stringify({ message: daemonFailureMessage(daemonStatus), code: daemonStatus.code }), {
			status: 503,
			headers: { "Content-Type": "application/json" },
		});
	}

	let response: Response;
	try {
		response = await send();
	} catch (error) {
		markApiError(error);
		// Caller-initiated aborts (unmounted components cancelling queries) are not
		// failures, nor is a deadline the caller set and shows (Try again).
		if (!(error instanceof DOMException && error.name === "AbortError") && !isExpectedTimeout(error)) {
			reportApiError(operation, "network_error");
		}
		throw error;
	}
	if (!response.ok) await reportResponseError(operation, response);
	return response;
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
