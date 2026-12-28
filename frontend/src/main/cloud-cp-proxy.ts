// Electron-main transport bridge for cloud control-plane (CP) calls.
//
// The CP (cloud/internal/httpapi) has no CORS, and the WorkOS access token
// lives only in the main process (cloud-auth.ts). The renderer therefore
// never talks to the CP directly: it hands a { baseUrl, path, ... } request
// to this proxy over IPC, main attaches `Authorization: Bearer <token>` via
// cloud-auth's refresh-aware accessor, performs the fetch, and returns the
// response (or forwards SSE chunks over a per-stream channel). The bearer
// token never crosses the context bridge in either direction — a renderer
// supplied Authorization header is discarded, and only status/headers/body
// travel back. The token goes only to the configured control plane (see
// cloud-control-plane-url.ts): a request whose baseUrl names any other server
// is refused before the token is read.

import { app, ipcMain, net } from "electron";
import { randomUUID } from "node:crypto";
import { getCloudAccessToken, getCloudCredential, signOutDeletedCloudAccount } from "./cloud-auth";
import { cloudCpRouteTemplate, isRepeatableCloudWrite } from "./cloud-cp-routes";
import { captureMainError, ExpectedIpcError } from "./main-error-capture";
import { withAppOrigin } from "./fetch-origin";
import { chromiumFetchError, isUnreachableFetchError } from "./network-unreachable";
import { sameControlPlaneUrl, type ControlPlaneUrlResolver } from "./cloud-control-plane-url";
import {
	CLOUD_CP_BINARY_ACCOUNT_CHANGED,
	CLOUD_CP_BINARY_TIMEOUT,
	CLOUD_CP_BINARY_TOO_LARGE,
	DEFAULT_CLOUD_CP_BINARY_TIMEOUT_MS,
	MAX_CLOUD_CP_BINARY_BYTES,
	MAX_CLOUD_CP_BINARY_TIMEOUT_MS,
} from "../shared/cloud-binary";

export const CLOUD_CP_REQUEST_CHANNEL = "cloudCp:request";
export const CLOUD_CP_CANCEL_REQUEST_CHANNEL = "cloudCp:cancelRequest";
export const CLOUD_CP_REQUEST_BINARY_CHANNEL = "cloudCp:requestBinary";
export const CLOUD_CP_CANCEL_BINARY_CHANNEL = "cloudCp:cancelBinary";
export const CLOUD_CP_OPEN_STREAM_CHANNEL = "cloudCp:openStream";
export const CLOUD_CP_CLOSE_STREAM_CHANNEL = "cloudCp:closeStream";

/** Per-stream renderer event channel; preload subscribes with this exact shape. */
export function cloudCpStreamChannel(streamId: string): string {
	return `cloudCp:stream:${streamId}`;
}

/** Only CP API paths may be proxied; anything else is rejected before fetch. */
const API_PREFIX = "/api/cloud/v1";

/**
 * Routes the control plane serves to anyone (security: [] in the contract):
 * read without a token, so they work signed out and a token is never sent
 * where none is needed. GET only.
 */
const PUBLIC_READ_ROUTES = [`${API_PREFIX}/public/free-cloud`, `${API_PREFIX}/public/plans`];

/** The share link routes, read-only through this proxy. */
const SHARE_LINKS_ROUTE = "/me/artifact-shares";
/** A cloud session's file is shared through POST .../sessions/{id}/artifacts/share. */
const SESSION_FILE_SHARE_ROUTE = /\/sessions\/[^/]+\/artifacts\/share\/?$/;

/** Upper bound on live SSE streams per renderer WebContents. */
export const MAX_STREAMS_PER_WEBCONTENTS = 8;

/**
 * openStream failures cross IPC as rejected promises, which only preserve the
 * message string. This marker + status prefix lets the renderer stream bridge
 * rebuild a typed error (401 → auth error) from the flattened message.
 */
export const CLOUD_CP_STREAM_ERROR_MARKER = "CLOUD_CP_STREAM_ERROR";

export interface CloudCpProxyRequestInit {
	baseUrl: string;
	path: string;
	method: string;
	headers?: Record<string, string>;
	body?: string;
	requestId?: string;
	/** As CloudCpProxyBinaryRequestInit.account: another account's sign-in answers 409, unsent. */
	account?: string;
}

export interface CloudCpProxyResponse {
	status: number;
	headers: Record<string, string>;
	body: string;
}

/**
 * A request whose body or response is bytes: a session attachment's upload or
 * download. The text channel above cannot carry binary.
 */
export interface CloudCpProxyBinaryRequestInit {
	baseUrl: string;
	path: string;
	method: string;
	headers?: Record<string, string>;
	body?: Uint8Array;
	/** Names the request for cloudCp:cancelBinary; one the renderer chose. */
	requestId?: string;
	/** How long the request may take, at most MAX_CLOUD_CP_BINARY_TIMEOUT_MS. */
	timeoutMs?: number;
	/**
	 * The id of the account the work was started for. When set, the request is
	 * sent only with that account's token: a sign-in to another account since
	 * then answers 409 CLOUD_CP_BINARY_ACCOUNT_CHANGED, unsent.
	 */
	account?: string;
}

export interface CloudCpProxyBinaryResponse {
	status: number;
	headers: Record<string, string>;
	body: Uint8Array;
}

/** Bytes either way on the binary channel; the control plane takes attachments up to 25 MiB. */
export { MAX_CLOUD_CP_BINARY_BYTES };

export type CloudCpStreamEvent =
	| { type: "chunk"; data: string }
	| { type: "end" }
	| { type: "error"; message: string };

/**
 * Structural slice of Electron.WebContents the stream side needs. Kept
 * minimal so tests can drive streams with a plain object.
 */
export interface CloudCpStreamSender {
	readonly id: number;
	isDestroyed(): boolean;
	send(channel: string, event: CloudCpStreamEvent): void;
	once(event: "destroyed", listener: () => void): unknown;
}

export interface CloudCpProxy {
	/** internal is for the main process only: renderer requests never carry it. */
	request(init: unknown, internal?: { hostTokens: true; signal?: AbortSignal }, sender?: CloudCpBinarySender): Promise<CloudCpProxyResponse>;
	/** Abort one of a WebContents' text requests; another's is never touched. */
	cancelRequest(sender: Pick<CloudCpBinarySender, "id">, requestId: unknown): void;
	/** sender is the WebContents that asked: its requests end when it goes away. */
	requestBinary(init: unknown, sender?: CloudCpBinarySender): Promise<CloudCpProxyBinaryResponse>;
	/** Abort one of a WebContents' binary requests; another's is never touched. */
	cancelBinary(sender: Pick<CloudCpBinarySender, "id">, requestId: unknown): void;
	openStream(sender: CloudCpStreamSender, init: unknown): Promise<{ streamId: string }>;
	closeStream(sender: Pick<CloudCpStreamSender, "id">, streamId: unknown): void;
}

/** Structural slice of Electron.WebContents the binary side needs. */
export interface CloudCpBinarySender {
	readonly id: number;
	once(event: "destroyed", listener: () => void): unknown;
}

export interface CloudCpProxyOptions {
	/** The configured control plane, the only server the token is sent to. */
	controlPlaneUrl: ControlPlaneUrlResolver;
	/** Transport override for tests; defaults to the main-process global fetch. */
	fetchImpl?: typeof fetch;
	/** Transport for reads and deduplicated writes, which may send one twice; defaults to fetchImpl. */
	repeatableFetchImpl?: typeof fetch;
}

function invalid(detail: string): Error {
	return new Error(`Invalid cloud control-plane request: ${detail}`);
}

function streamError(status: number, detail: string): Error {
	const message = `${CLOUD_CP_STREAM_ERROR_MARKER} ${status} ${detail}`;
	return status === 401 ? new ExpectedIpcError(message) : new Error(message);
}

function isLoopbackHost(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1";
}

/** A renderer-supplied CP base URL: https, or http on loopback only. */
export function parseCloudBaseUrl(baseUrl: unknown): URL {
	if (typeof baseUrl !== "string" || baseUrl === "") throw invalid("baseUrl must be a non-empty string.");
	let base: URL;
	try {
		base = new URL(baseUrl);
	} catch {
		throw invalid(`baseUrl ${JSON.stringify(baseUrl)} is not a valid URL.`);
	}
	const httpsOk = base.protocol === "https:";
	const loopbackHttpOk = base.protocol === "http:" && isLoopbackHost(base.hostname);
	if (!httpsOk && !loopbackHttpOk) {
		throw invalid("baseUrl must use https (http is allowed only for localhost/127.0.0.1).");
	}
	if (base.username !== "" || base.password !== "" || base.search !== "" || base.hash !== "") {
		throw invalid("baseUrl must not carry credentials, a query string, or a fragment.");
	}
	return base;
}

function validateInit(init: unknown): CloudCpProxyRequestInit {
	const { body, requestId, account } = (typeof init === "object" && init !== null ? init : {}) as Record<string, unknown>;
	if (body !== undefined && typeof body !== "string") throw invalid("body must be a string when present.");
	if (requestId !== undefined && (typeof requestId !== "string" || !REQUEST_ID.test(requestId))) throw invalid("requestId must be a short token.");
	return {
		...(validateRequestTarget(init) as CloudCpProxyRequestInit),
		requestId: requestId as string | undefined,
		account: validateAccount(account),
	};
}

function validateAccount(account: unknown): string | undefined {
	if (account !== undefined && (typeof account !== "string" || account === "" || account.length > 256)) throw invalid("account must be an account id.");
	return account;
}

const REQUEST_ID = /^[\w-]{1,64}$/;

function validateBinaryInit(init: unknown): CloudCpProxyBinaryRequestInit {
	const { body, requestId, timeoutMs, account } = (typeof init === "object" && init !== null ? init : {}) as Record<string, unknown>;
	if (body !== undefined && !(body instanceof Uint8Array)) throw invalid("body must be bytes when present.");
	if (requestId !== undefined && (typeof requestId !== "string" || !REQUEST_ID.test(requestId))) throw invalid("requestId must be a short token.");
	if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
		throw invalid("timeoutMs must be a positive number.");
	}
	return {
		...(validateRequestTarget(init) as CloudCpProxyBinaryRequestInit),
		requestId: requestId as string | undefined,
		timeoutMs: timeoutMs as number | undefined,
		account: validateAccount(account),
	};
}

/** A binary response main makes itself, in the control plane's error envelope. */
function binaryError(status: number, code: string, message: string): CloudCpProxyBinaryResponse {
	return {
		status,
		headers: { "content-type": "application/json" },
		body: new TextEncoder().encode(JSON.stringify({ error: code, code, message })),
	};
}

const ACCOUNT_CHANGED_MESSAGE = "You signed in to another Orchestrator Cloud account since this started, so it was not sent.";

const MiB = 1024 * 1024;

function validateRequestTarget(init: unknown): CloudCpProxyRequestInit | CloudCpProxyBinaryRequestInit {
	if (typeof init !== "object" || init === null) {
		throw invalid("the request payload must be an object.");
	}
	const { baseUrl, path, method, headers, body } = init as Record<string, unknown>;
	parseCloudBaseUrl(baseUrl);
	if (typeof path !== "string") throw invalid("path must be a string.");
	if (typeof method !== "string" || !/^[A-Za-z]+$/.test(method)) {
		throw invalid("method must be an HTTP method token.");
	}
	if (headers !== undefined) {
		if (typeof headers !== "object" || headers === null || Array.isArray(headers)) {
			throw invalid("headers must be a plain record of strings.");
		}
		for (const value of Object.values(headers)) {
			if (typeof value !== "string") throw invalid("headers must be a plain record of strings.");
		}
	}

	if (!path.startsWith(API_PREFIX)) {
		throw invalid(`path must start with ${API_PREFIX}.`);
	}
	const boundary = path.charAt(API_PREFIX.length);
	if (boundary !== "" && boundary !== "/" && boundary !== "?") {
		throw invalid(`path must start with ${API_PREFIX}.`);
	}

	return {
		baseUrl: baseUrl as string,
		path,
		method,
		headers: headers as Record<string, string> | undefined,
		body: body as string | Uint8Array | undefined,
	} as CloudCpProxyRequestInit | CloudCpProxyBinaryRequestInit;
}

/**
 * Resolve the final URL and re-check it post-normalization: WHATWG URL
 * resolves dot segments (including percent-encoded ones) and backslashes, so
 * a raw-string prefix check alone would let "/api/cloud/v1/../../x" escape.
 */
function resolveTargetUrl(init: Pick<CloudCpProxyRequestInit, "baseUrl" | "path" | "method">): string {
	const base = new URL(init.baseUrl);
	const basePath = base.pathname.replace(/\/+$/, "");
	const target = new URL(base.origin + basePath + init.path);
	const expectedPrefix = `${basePath}${API_PREFIX}`;
	const inBounds =
		target.origin === base.origin &&
		(target.pathname === expectedPrefix || target.pathname.startsWith(`${expectedPrefix}/`));
	if (!inBounds) {
		throw invalid(`path must stay under ${API_PREFIX} after URL normalization.`);
	}
	// Share links are published, updated and revoked only through the main
	// process's cloudShare flow, which reads files only inside a session's
	// artifacts folder and publishes only what its inspection showed; through
	// this proxy the renderer may only read them.
	const sharePrefix = `${expectedPrefix}${SHARE_LINKS_ROUTE}`;
	const shareRoute = target.pathname === sharePrefix || target.pathname.startsWith(`${sharePrefix}/`) ||
		SESSION_FILE_SHARE_ROUTE.test(decodeURIComponent(target.pathname));
	if (shareRoute && !["GET", "HEAD"].includes(init.method.toUpperCase())) {
		throw invalid("share links can only be changed from the desktop's share flow.");
	}
	return target.toString();
}

const ACCOUNT_HOSTS_PATH = /\/api\/cloud\/v1\/me\/hosts(?:\/|$)/;

/** The account's machine directory, whose host tokens stay in the main process. */
function isAccountHostsUrl(url: string): boolean {
	const { pathname } = new URL(url);
	try {
		return ACCOUNT_HOSTS_PATH.test(decodeURIComponent(pathname));
	} catch {
		return ACCOUNT_HOSTS_PATH.test(pathname);
	}
}

function withoutHostTokens(body: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return body;
	}
	if (typeof parsed !== "object" || parsed === null) return body;
	const record = parsed as { token?: unknown; hosts?: unknown };
	delete record.token;
	if (Array.isArray(record.hosts)) for (const host of record.hosts) if (typeof host === "object" && host !== null) delete (host as { token?: unknown }).token;
	return JSON.stringify(record);
}

/** A GET of a public route: no token is read or sent for it. */
function isPublicRead(url: string, method: string): boolean {
	if (method.toUpperCase() !== "GET") return false;
	const { pathname } = new URL(url);
	return PUBLIC_READ_ROUTES.some((route) => pathname.endsWith(route));
}

function buildHeaders(requested: Record<string, string> | undefined, token: string | undefined): Headers {
	const headers = new Headers();
	for (const [name, value] of Object.entries(requested ?? {})) {
		const lower = name.toLowerCase();
		// The main process owns credentials on this connection; a renderer can
		// never smuggle its own Authorization/Cookie/Host through the proxy.
		if (lower === "authorization" || lower === "cookie" || lower === "host") continue;
		headers.set(name, value);
	}
	if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
	headers.set("X-AO-Client", `desktop/${app.getVersion()}`);
	return headers;
}

function accountChangedResponse(): CloudCpProxyResponse {
	return { status: 409, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: CLOUD_CP_BINARY_ACCOUNT_CHANGED, code: CLOUD_CP_BINARY_ACCOUNT_CHANGED, message: ACCOUNT_CHANGED_MESSAGE }) };
}

function unauthorizedResponse(): CloudCpProxyResponse {
	return {
		status: 401,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			error: "unauthorized",
			code: "no_token",
			message: "No Orchestrator Cloud session is available. Sign in and try again.",
		}),
	};
}

async function envelopeMessage(response: Response): Promise<string> {
	const fallback = `Cloud control plane stream request failed with status ${response.status}.`;
	try {
		const body = (await response.json()) as { message?: unknown; error?: unknown } | null;
		if (typeof body?.message === "string" && body.message !== "") return body.message;
		if (typeof body?.error === "string" && body.error !== "") return body.error;
	} catch {
		// Non-JSON or empty body: keep the status-derived message.
	}
	return fallback;
}

interface ActiveStream {
	controller: AbortController;
	sender: CloudCpStreamSender;
	channel: string;
	closed: boolean;
}

/**
 * The request's URL on the configured control plane. A renderer names its
 * baseUrl, but only the configured one is ever dialed: any other is refused.
 */
export async function pinnedTargetUrl(
	init: Pick<CloudCpProxyRequestInit, "baseUrl" | "path" | "method">,
	controlPlaneUrl: ControlPlaneUrlResolver,
): Promise<string> {
	const configured = await controlPlaneUrl();
	if (!configured) throw new ExpectedIpcError(invalid("no Orchestrator Cloud control plane is configured.").message);
	parseCloudBaseUrl(configured);
	if (!sameControlPlaneUrl(init.baseUrl, configured)) {
		throw invalid("baseUrl is not the configured Orchestrator Cloud control plane.");
	}
	return resolveTargetUrl({ baseUrl: configured, path: init.path, method: init.method });
}

function waitForSetup<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return pending;
	return new Promise<T>((resolve, reject) => {
		const stop = () => reject(new ExpectedIpcError("fetch failed", { cause: signal.reason }));
		pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
		if (signal.aborted) return stop();
		signal.addEventListener("abort", stop, { once: true });
	});
}

export function createCloudCpProxy(getDataDir: () => string, options: CloudCpProxyOptions): CloudCpProxy {
	// Wrap the default so the global fetch is never invoked detached from its
	// realm (Chromium/Node throw "Illegal invocation" for a bare reference).
	const fetchImpl: typeof fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
	// Offline, or Cloud unreachable: still a rejection with fetch's own text
	// (the renderer reads "fetch failed" as a network failure), but not an app
	// fault for the IPC capture to report.
	const doFetch = async (input: string, init: RequestInit, transport = fetchImpl): Promise<Response> => {
		try {
			return await transport(input, init);
		} catch (error) {
			if (isUnreachableFetchError(error)) throw new ExpectedIpcError((error as Error).message, { cause: error });
			throw withAppOrigin(error);
		}
	};

	// An account deleted elsewhere (another device) is signed out here too,
	// once the control plane refuses its token for that reason.
	function signOutIfDeleted(token: string, body: string): void {
		let code: unknown;
		try {
			code = (JSON.parse(body) as { code?: unknown } | null)?.code;
		} catch {
			return;
		}
		if (code === "account_deleted") void signOutDeletedCloudAccount(getDataDir(), token);
	}

	const streams = new Map<string, ActiveStream>();
	const streamIdsBySender = new Map<number, Set<string>>();

	function teardown(streamId: string, stream: ActiveStream): void {
		stream.closed = true;
		streams.delete(streamId);
		streamIdsBySender.get(stream.sender.id)?.delete(streamId);
		stream.controller.abort();
	}

	function emit(stream: ActiveStream, event: CloudCpStreamEvent): void {
		if (stream.closed || stream.sender.isDestroyed()) return;
		stream.sender.send(stream.channel, event);
	}

	function trackSender(sender: CloudCpStreamSender): Set<string> {
		let ids = streamIdsBySender.get(sender.id);
		if (ids === undefined) {
			ids = new Set();
			streamIdsBySender.set(sender.id, ids);
			sender.once("destroyed", () => {
				const orphaned = streamIdsBySender.get(sender.id);
				streamIdsBySender.delete(sender.id);
				for (const streamId of orphaned ?? []) {
					const stream = streams.get(streamId);
					if (stream !== undefined) teardown(streamId, stream);
				}
			});
		}
		return ids;
	}

	async function pump(streamId: string, stream: ActiveStream, body: ReadableStream<Uint8Array>): Promise<void> {
		const reader = body.getReader();
		const decoder = new TextDecoder();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (value !== undefined) {
					const data = decoder.decode(value, { stream: true });
					if (data !== "") emit(stream, { type: "chunk", data });
				}
				if (done) break;
			}
			const tail = decoder.decode();
			if (tail !== "") emit(stream, { type: "chunk", data: tail });
			emit(stream, { type: "end" });
		} catch (error) {
			emit(stream, {
				type: "error",
				message: error instanceof Error ? error.message : String(error),
			});
		} finally {
			teardown(streamId, stream);
			reader.releaseLock();
		}
	}

	function isInsufficientResourcesError(error: unknown): boolean {
		const normalized = chromiumFetchError(error);
		return normalized instanceof TypeError &&
			(normalized.cause as { code?: unknown } | undefined)?.code === "ERR_INSUFFICIENT_RESOURCES";
	}

	let openRequests = 0;
	let rendererFallbacks = 0;
	let fallbackBodyBytes = 0;
	const activeFallbacks = new Map<number | undefined, number>();
	const waitingFallbacks = new Map<() => void, number | undefined>();

	function hasFallbackSlot(senderId: number | undefined): boolean {
		const active = activeFallbacks.get(senderId) ?? 0;
		if (senderId === undefined) return active < MAIN_FALLBACK_SLOTS;
		return rendererFallbacks < RENDERER_FALLBACK_SLOTS && active < FALLBACK_SLOTS_PER_WINDOW;
	}

	function releaseFallback(senderId: number | undefined): void {
		const remaining = (activeFallbacks.get(senderId) ?? 1) - 1;
		if (remaining > 0) activeFallbacks.set(senderId, remaining);
		else activeFallbacks.delete(senderId);
		if (senderId !== undefined) rendererFallbacks--;
		for (const [start, owner] of waitingFallbacks) {
			if (!hasFallbackSlot(owner)) continue;
			start();
			break;
		}
	}

	async function acquireFallback(senderId: number | undefined, signal: AbortSignal): Promise<void> {
		if (signal.aborted) throw new ExpectedIpcError("fetch failed", { cause: signal.reason });
		await new Promise<void>((resolve, reject) => {
			const start = () => {
				waitingFallbacks.delete(start);
				signal.removeEventListener("abort", cancel);
				activeFallbacks.set(senderId, (activeFallbacks.get(senderId) ?? 0) + 1);
				if (senderId !== undefined) rendererFallbacks++;
				resolve();
			};
			const cancel = () => {
				waitingFallbacks.delete(start);
				reject(new ExpectedIpcError("fetch failed", { cause: signal.reason }));
			};
			if (hasFallbackSlot(senderId)) return start();
			if (waitingFallbacks.size >= MAX_WAITING_FALLBACKS ||
				Array.from(waitingFallbacks.values()).filter((owner) => owner === senderId).length >= MAX_WAITING_PER_SENDER) {
				reject(new ExpectedIpcError("fetch failed"));
				return;
			}
			waitingFallbacks.set(start, senderId);
			signal.addEventListener("abort", cancel, { once: true });
		});
	}

	type RequestTable = Map<number, Map<string, AbortController>>;
	const inFlightRequests: RequestTable = new Map();
	const binaryRequests: RequestTable = new Map();

	function trackRequest(table: RequestTable, sender: CloudCpBinarySender | undefined, requestId: string | undefined, controller: AbortController): () => void {
		if (sender === undefined || requestId === undefined) return () => undefined;
		const senderId = sender.id;
		const requests = table.get(senderId) ?? new Map<string, AbortController>();
		if (!table.has(senderId)) {
			table.set(senderId, requests);
			sender.once("destroyed", () => {
				for (const pending of requests.values()) pending.abort();
				table.delete(senderId);
			});
		}
		requests.get(requestId)?.abort();
		requests.set(requestId, controller);
		return () => {
			if (requests.get(requestId) === controller) requests.delete(requestId);
		};
	}

	function cancelRequest(sender: Pick<CloudCpBinarySender, "id">, requestId: unknown): void {
		if (typeof requestId !== "string") return;
		inFlightRequests.get(sender.id)?.get(requestId)?.abort();
	}

	async function request(init: unknown, internal?: { hostTokens: true; signal?: AbortSignal }, sender?: CloudCpBinarySender): Promise<CloudCpProxyResponse> {
		const valid = validateInit(init);
		const cancelled = sender && valid.requestId ? new AbortController() : undefined;
		const untrack = cancelled && trackRequest(inFlightRequests, sender, valid.requestId, cancelled);
		const signal = internal?.signal && cancelled
			? AbortSignal.any([internal.signal, cancelled.signal])
			: cancelled?.signal ?? internal?.signal;
		try {
			return await sendRequest(valid, internal?.hostTokens === true, signal, untrack, sender?.id);
		} catch (error) {
			if (cancelled?.signal.aborted) throw new ExpectedIpcError("fetch failed", { cause: error });
			throw error;
		} finally {
			untrack?.();
		}
	}

	async function sendRequest(valid: CloudCpProxyRequestInit, hostTokens: boolean, signal?: AbortSignal, untrack?: () => void, senderId?: number): Promise<CloudCpProxyResponse> {
		const url = await waitForSetup(pinnedTargetUrl(valid, options.controlPlaneUrl), signal);
		signal?.throwIfAborted();
		const redact = !hostTokens && isAccountHostsUrl(url);
		// A public route is read signed out too, and never carries the token.
		const publicRead = isPublicRead(url, valid.method);
		const credential = publicRead ? null : await waitForSetup(getCloudCredential(getDataDir()), signal);
		signal?.throwIfAborted();
		let token = credential?.token;
		// 401-shaped without touching the network, so the renderer client's
		// standard auth-error path handles signed-out exactly like a server 401.
		if (!publicRead && (token === null || token === undefined || token === "")) return unauthorizedResponse();
		if (!publicRead && valid.account !== undefined && credential?.userId !== valid.account) {
			return accountChangedResponse();
		}
		const method = valid.method.toUpperCase();
		const requestHeaders = buildHeaders(valid.headers, token ?? undefined);
		const path = () => new URL(url).pathname.slice(new URL(valid.baseUrl).pathname.replace(/\/+$/, "").length);
		const repeatable = method === "GET" || method === "HEAD" ||
			(method === "POST" && !!requestHeaders.get("Idempotency-Key") && isRepeatableCloudWrite(path()));
		const chromium = repeatable ? options.repeatableFetchImpl : undefined;
		const timeout = chromium && AbortSignal.timeout(CHROMIUM_REQUEST_LIMIT_MS);
		const reqInit: RequestInit = {
			method, headers: requestHeaders, body: valid.body,
			signal: timeout && signal ? AbortSignal.any([signal, timeout]) : timeout ?? signal,
		};
		let fallback = false;
		let reservedBytes = 0;
		openRequests++;
		try {
			let response: Response;
			try {
				response = await doFetch(url, reqInit, chromium);
			} catch (error) {
				if (!chromium || !reqInit.signal || reqInit.signal.aborted || !isInsufficientResourcesError(error)) throw error;
				captureMainError({
					category: "ipc",
					reason: "handler",
					detail: "channel:cloudCp:request",
					error: chromiumFetchError(error),
					route: cloudCpRouteTemplate(method, path()),
					openRequests,
				});
				const bytes = Buffer.byteLength(valid.body ?? "");
				if (bytes > MAX_FALLBACK_BODY_BYTES - fallbackBodyBytes) throw new ExpectedIpcError("fetch failed");
				fallbackBodyBytes += bytes;
				reservedBytes = bytes;
				await acquireFallback(senderId, reqInit.signal);
				fallback = true;
				if (reqInit.signal.aborted) throw new ExpectedIpcError("fetch failed", { cause: reqInit.signal.reason });
				await waitForSetup(pinnedTargetUrl(valid, options.controlPlaneUrl), reqInit.signal);
				if (!publicRead && !reqInit.signal.aborted) {
					const current = await waitForSetup(getCloudCredential(getDataDir()), reqInit.signal);
					if (reqInit.signal.aborted) throw new ExpectedIpcError("fetch failed", { cause: reqInit.signal.reason });
					if (!current?.token) return unauthorizedResponse();
					if (current.userId !== credential?.userId) return accountChangedResponse();
					token = current.token;
					requestHeaders.set("Authorization", `Bearer ${token}`);
				}
				if (reqInit.signal.aborted) throw new ExpectedIpcError("fetch failed", { cause: reqInit.signal.reason });
				response = await doFetch(url, reqInit);
			}
			// A 401 body can sign out a deleted account even after the renderer leaves.
			if (response.status === 401 && token) untrack?.();
			const headers: Record<string, string> = {};
			response.headers.forEach((value, key) => {
				headers[key] = value;
			});
			let body: string;
			try {
				body = await response.text();
			} catch (error) {
				// An abort nobody here asked for is the transport's own time limit.
				if ((error as Error).name === "AbortError" && !signal?.aborted) throw new ExpectedIpcError("fetch failed", { cause: error });
				const normalized = chromiumFetchError(error);
				if (isUnreachableFetchError(normalized)) throw new ExpectedIpcError((normalized as Error).message, { cause: normalized });
				throw withAppOrigin(normalized);
			}
			if (response.status === 401 && token) signOutIfDeleted(token, body);
			return { status: response.status, headers, body: redact ? withoutHostTokens(body) : body };
		} finally {
			fallbackBodyBytes -= reservedBytes;
			if (fallback) releaseFallback(senderId);
			openRequests--;
		}
	}

	function cancelBinary(sender: Pick<CloudCpBinarySender, "id">, requestId: unknown): void {
		if (typeof requestId !== "string") return;
		binaryRequests.get(sender.id)?.get(requestId)?.abort();
	}

	async function requestBinary(init: unknown, sender?: CloudCpBinarySender): Promise<CloudCpProxyBinaryResponse> {
		const valid = validateBinaryInit(init);
		const timeoutMs = Math.min(valid.timeoutMs ?? DEFAULT_CLOUD_CP_BINARY_TIMEOUT_MS, MAX_CLOUD_CP_BINARY_TIMEOUT_MS);
		const cancelled = new AbortController();
		let timeout: AbortSignal | undefined;
		const untrack = trackRequest(binaryRequests, sender, valid.requestId, cancelled);
		try {
			const url = await waitForSetup(pinnedTargetUrl(valid, options.controlPlaneUrl), cancelled.signal);
			cancelled.signal.throwIfAborted();
			if (isAccountHostsUrl(url)) throw invalid("the account's machines are read through cloudCp:request.");
			// Over the channel's limit is a refusal with a message the person can
			// read, not a request.
			if (valid.body !== undefined && valid.body.byteLength > MAX_CLOUD_CP_BINARY_BYTES) {
				return binaryError(413, CLOUD_CP_BINARY_TOO_LARGE,
					`The file is larger than ${MAX_CLOUD_CP_BINARY_BYTES / MiB} MiB, the most the app sends to Orchestrator Cloud at once.`);
			}
			const credential = await waitForSetup(getCloudCredential(getDataDir()), cancelled.signal);
			cancelled.signal.throwIfAborted();
			const token = credential?.token ?? null;
			if (token === null || token === "") {
				const unauthorized = unauthorizedResponse();
				return { ...unauthorized, body: new TextEncoder().encode(unauthorized.body) };
			}
			if (valid.account !== undefined && credential?.userId !== valid.account) {
				return binaryError(409, CLOUD_CP_BINARY_ACCOUNT_CHANGED, ACCOUNT_CHANGED_MESSAGE);
			}
			timeout = AbortSignal.timeout(timeoutMs);
			const response = await doFetch(url, {
				method: valid.method.toUpperCase(),
				headers: buildHeaders(valid.headers, token),
				// A Uint8Array over IPC may view a SharedArrayBuffer-typed buffer; copy
				// into a plain ArrayBuffer that fetch accepts as a body.
				body: valid.body === undefined ? undefined : new Uint8Array(valid.body).buffer,
				signal: AbortSignal.any([cancelled.signal, timeout]),
			});
			if (response.status === 401) untrack();
			const headers: Record<string, string> = {};
			response.headers.forEach((value, key) => {
				headers[key] = value;
			});
			const tooLarge = () => binaryError(413, CLOUD_CP_BINARY_TOO_LARGE,
				`The file is larger than ${MAX_CLOUD_CP_BINARY_BYTES / MiB} MiB, the most the app takes from Orchestrator Cloud at once.`);
			const declared = Number(response.headers.get("content-length"));
			if (Number.isFinite(declared) && declared > MAX_CLOUD_CP_BINARY_BYTES) {
				await response.body?.cancel().catch(() => undefined);
				return tooLarge();
			}
			const body = new Uint8Array(await response.arrayBuffer());
			if (body.byteLength > MAX_CLOUD_CP_BINARY_BYTES) return tooLarge();
			if (response.status === 401) signOutIfDeleted(token, new TextDecoder().decode(body));
			return { status: response.status, headers, body };
		} catch (error) {
			if (cancelled.signal.aborted) throw new ExpectedIpcError("fetch failed", { cause: error });
			if (timeout?.aborted) {
				return binaryError(504, CLOUD_CP_BINARY_TIMEOUT,
					`Orchestrator Cloud did not answer within ${Math.round(timeoutMs / 1000)} seconds. Try again.`);
			}
			throw error;
		} finally {
			untrack();
		}
	}

	async function openStream(sender: CloudCpStreamSender, init: unknown): Promise<{ streamId: string }> {
		const valid = validateInit(init);
		const url = await pinnedTargetUrl(valid, options.controlPlaneUrl);
		if (isAccountHostsUrl(url)) throw invalid("the account's machines are read through cloudCp:request.");
		const ids = trackSender(sender);
		if (ids.size >= MAX_STREAMS_PER_WEBCONTENTS) {
			throw streamError(429, `This window already has ${MAX_STREAMS_PER_WEBCONTENTS} open cloud streams.`);
		}
		const token = await getCloudAccessToken(getDataDir());
		if (token === null || token === "") {
			throw streamError(401, "No Orchestrator Cloud session is available. Sign in and try again.");
		}
		const controller = new AbortController();
		const response = await doFetch(url, {
			method: valid.method.toUpperCase(),
			headers: buildHeaders(valid.headers, token),
			body: valid.body,
			signal: controller.signal,
		});
		if (!response.ok) {
			throw streamError(response.status, await envelopeMessage(response));
		}
		if (response.body === null) {
			throw streamError(response.status, "The event stream response has no body.");
		}

		const streamId = randomUUID();
		const stream: ActiveStream = {
			controller,
			sender,
			channel: cloudCpStreamChannel(streamId),
			closed: false,
		};
		streams.set(streamId, stream);
		ids.add(streamId);
		const body = response.body;
		// Start pumping on the next macrotask: the invoke reply for openStream is
		// dispatched from the handler's promise chain (microtasks), so deferring
		// guarantees the renderer learns the streamId — and subscribes — before
		// the first chunk event can be sent.
		setImmediate(() => {
			void pump(streamId, stream, body);
		});
		return { streamId };
	}

	function closeStream(sender: Pick<CloudCpStreamSender, "id">, streamId: unknown): void {
		if (typeof streamId !== "string") return;
		const stream = streams.get(streamId);
		// Only the WebContents that opened a stream may close it.
		if (stream === undefined || stream.sender.id !== sender.id) return;
		teardown(streamId, stream);
	}

	return { request, cancelRequest, requestBinary, cancelBinary, openStream, closeStream };
}

const CHROMIUM_REQUEST_LIMIT_MS = 300_000;
const MAIN_FALLBACK_SLOTS = 4;
const RENDERER_FALLBACK_SLOTS = 28;
const FALLBACK_SLOTS_PER_WINDOW = 16;
const MAX_WAITING_FALLBACKS = 128;
const MAX_WAITING_PER_SENDER = 64;
const MAX_FALLBACK_BODY_BYTES = 32 * MiB;

// Chromium keeps one HTTP/2 connection open for these; Node's fetch drops an idle
// one after 4 s, so most requests paid for a new one. Chromium may resend a request
// when a reused connection dies, and caps HTTP/1.1 at 6 connections a host, so
// unrepeatable writes and streams stay on Node's fetch. Chromium sets no time
// limit of its own; this is the one Node's fetch has.
const chromiumFetch: typeof fetch = async (input, init) => {
	try {
		return await net.fetch(String(input), { ...init, cache: "no-store", credentials: "omit" });
	} catch (error) {
		throw chromiumFetchError(error);
	}
};

export function installCloudCpProxy(getDataDir: () => string, controlPlaneUrl: ControlPlaneUrlResolver): CloudCpProxy {
	const proxy = createCloudCpProxy(getDataDir, { controlPlaneUrl, repeatableFetchImpl: chromiumFetch });
	ipcMain.handle(CLOUD_CP_REQUEST_CHANNEL, (event, init: unknown) => proxy.request(init, undefined, event.sender));
	ipcMain.on(CLOUD_CP_CANCEL_REQUEST_CHANNEL, (event, requestId: unknown) => {
		proxy.cancelRequest(event.sender, requestId);
	});
	ipcMain.handle(CLOUD_CP_REQUEST_BINARY_CHANNEL, (event, init: unknown) => proxy.requestBinary(init, event.sender));
	ipcMain.on(CLOUD_CP_CANCEL_BINARY_CHANNEL, (event, requestId: unknown) => {
		proxy.cancelBinary(event.sender, requestId);
	});
	ipcMain.handle(CLOUD_CP_OPEN_STREAM_CHANNEL, (event, init: unknown) => proxy.openStream(event.sender, init));
	ipcMain.on(CLOUD_CP_CLOSE_STREAM_CHANNEL, (event, streamId: unknown) => {
		proxy.closeStream(event.sender, streamId);
	});
	return proxy;
}
