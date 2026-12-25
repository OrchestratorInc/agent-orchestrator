// SSE subscription over the Electron-main cloud-cp proxy. EventSource/fetch
// cannot be used renderer-side (no CORS on the CP, and only main holds the
// bearer token), so the stream is opened by main and its chunks arrive over
// aoBridge.cloudCp stream events. This module reassembles those chunks with
// the shared SSE frame parser and delivers the same CloudCpClientEvent
// payloads — and the same resolve/onError contract — as the typed client's
// subscribeSessionEvents.

import type { CloudCpProxyRequestInit, CloudCpStreamEvent } from "../../../main/cloud-cp-proxy";
import { aoBridge } from "../bridge";
import { CloudCpAuthError, CloudCpError } from "./errors";
import { createSseFrameParser, type CloudCpSseFrame } from "./sse";
import type {
	CloudCpClientEvent,
	CloudCpNotificationEvent,
	CloudCpOrgSessionsEvent,
	CloudCpSessionLive,
	CloudCpSideChatEvent,
} from "./types";

/** The slice of the preload cloudCp bridge this adapter needs. */
export interface CloudCpStreamBridge {
	openStream(init: CloudCpProxyRequestInit): Promise<{ streamId: string }>;
	closeStream(streamId: string): void;
	onStreamEvent(streamId: string, listener: (event: CloudCpStreamEvent) => void): () => void;
}

export interface SubscribeNotificationEventsBridgedOptions {
	baseUrl: string;
	orgId: string;
	after?: number;
	onEvent: (event: CloudCpNotificationEvent) => void;
	onError?: (error: CloudCpError) => void;
	signal?: AbortSignal;
	bridge?: CloudCpStreamBridge;
}

export interface SubscribeSessionEventsBridgedOptions {
	/** Control-plane origin, e.g. "https://cloud.example.com". A trailing slash is tolerated. */
	baseUrl: string;
	orgId: string;
	sessionId: string;
	/** Resume strictly after this sequence; omit to replay from the beginning. */
	after?: number;
	/**
	 * Lists the caller as a viewer of the session while the stream is open,
	 * and adds its session.live frames, delivered to `onLive`.
	 */
	live?: boolean;
	/** Only these client event types (the control plane's types filter). */
	types?: readonly string[];
	/** Invoked once per parsed event, in stream order. */
	onEvent: (event: CloudCpClientEvent) => void;
	/** Invoked with each session.live frame of a live stream; each replaces the last. */
	onLive?: (live: CloudCpSessionLive) => void;
	/** Invoked once the stream is open (the control plane accepted it), before any frame. */
	onOpen?: () => void;
	/** Invoked for every chunk the stream receives, keepalives included. */
	onActivity?: () => void;
	/** Invoked on setup or mid-stream failure. Aborts via `signal` are silent. */
	onError?: (error: CloudCpError) => void;
	/** Aborting closes the stream and resolves the subscription promise. */
	signal?: AbortSignal;
	/** Bridge override for tests; defaults to the preload cloudCp bridge. */
	bridge?: CloudCpStreamBridge;
}

// openStream failures cross IPC as flattened message strings; main tags them
// with this marker (see main/cloud-cp-proxy.ts) so the status, and a refusal's
// Retry-After in seconds, survive.
const STREAM_ERROR_MARKER = /CLOUD_CP_STREAM_ERROR (\d+) (?:retry-after=(\d+) )?([\s\S]*)/;

// Through a helper so TS does not narrow `signal.aborted` to `false` after an
// early-return check — the flag flips concurrently across awaits.
function isAborted(signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true;
}

function errorFromOpenFailure(error: unknown): CloudCpError {
	if (error instanceof CloudCpError) return error;
	const message = error instanceof Error ? error.message : String(error);
	const match = STREAM_ERROR_MARKER.exec(message);
	if (match !== null) {
		const status = Number(match[1]);
		const retryAfterMs = match[2] === undefined ? undefined : Number(match[2]) * 1000;
		const detail = match[3].trim() || `Cloud control plane stream failed with status ${status}.`;
		return status === 401
			? new CloudCpAuthError(detail, { status, cause: error })
			: new CloudCpError(detail, { status, retryAfterMs, cause: error });
	}
	return new CloudCpError(message, { status: 0, cause: error });
}

/**
 * Subscribe to a session's live SSE stream through the main-process proxy.
 * Resolves when the stream ends (server close or abort); failures are
 * reported through `onError`, never as a rejection, so fire-and-forget
 * callers cannot leak unhandled rejections.
 */
export async function subscribeSessionEventsBridged(options: SubscribeSessionEventsBridgedOptions): Promise<void> {
	const { baseUrl, orgId, sessionId, after, live, types, onEvent, onLive, onOpen, onActivity, onError, signal } = options;
	const bridge = options.bridge ?? aoBridge.cloudCp;
	if (isAborted(signal)) return;

	const fail = (error: CloudCpError): void => {
		if (isAborted(signal)) return;
		onError?.(error);
	};

	const params = [
		...(after === undefined ? [] : [`after=${encodeURIComponent(String(after))}`]),
		...(live ? ["live=1"] : []),
		...(types?.length ? [`types=${types.map(encodeURIComponent).join(",")}`] : []),
	];
	const query = params.length ? `?${params.join("&")}` : "";
	const path = `/api/cloud/v1/orgs/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(sessionId)}/events${query}`;

	let streamId: string;
	try {
		({ streamId } = await bridge.openStream({
			baseUrl: baseUrl.replace(/\/+$/, ""),
			path,
			method: "GET",
			headers: { Accept: "text/event-stream" },
		}));
	} catch (error) {
		fail(errorFromOpenFailure(error));
		return;
	}

	// Aborted while the stream was being opened: main already holds it open,
	// so close it instead of leaking a slot from the per-window stream cap.
	if (isAborted(signal)) {
		bridge.closeStream(streamId);
		return;
	}

	const parser = createSseFrameParser();
	await new Promise<void>((resolve) => {
		let settled = false;
		let removeAbortListener: () => void = () => undefined;
		let unsubscribe: () => void = () => undefined;

		// Subscribing synchronously in the same microtask as the openStream
		// resolution matters: main defers the first chunk to a later macrotask,
		// so this listener is guaranteed to be attached before any event lands.
		unsubscribe = bridge.onStreamEvent(streamId, (event) => {
			if (settled) return;
			if (event.type === "chunk") {
				onActivity?.();
				for (const frame of parser.push(event.data)) deliver(frame);
				return;
			}
			if (event.type === "end") {
				for (const frame of parser.flush()) deliver(frame);
				finish();
				return;
			}
			fail(new CloudCpError(event.message, { status: 0 }));
			finish();
		});
		onOpen?.();

		function finish(): void {
			if (settled) return;
			settled = true;
			unsubscribe();
			removeAbortListener();
			resolve();
		}

		function deliver(frame: CloudCpSseFrame): void {
			if (frame.event === "session.live") {
				try {
					const state = JSON.parse(frame.data) as CloudCpSessionLive;
					if (state?.type === "session.live") onLive?.(state);
				} catch {
					fail(new CloudCpError("The live stream sent a frame with malformed JSON.", { status: 200 }));
				}
				return;
			}
			let event: CloudCpClientEvent;
			try {
				event = JSON.parse(frame.data) as CloudCpClientEvent;
			} catch {
				fail(new CloudCpError("The event stream sent a frame with malformed JSON.", { status: 200 }));
				return;
			}
			onEvent(event);
		}

		if (signal !== undefined) {
			const onAbort = (): void => {
				bridge.closeStream(streamId);
				finish();
			};
			signal.addEventListener("abort", onAbort, { once: true });
			removeAbortListener = () => {
				signal.removeEventListener("abort", onAbort);
			};
			// Raced with the subscription setup above.
			if (isAborted(signal)) onAbort();
		}
	});
}

/** The org-level durable notification stream, kept on the Electron proxy so
 * renderer code never sees the cloud bearer credential. */
export async function subscribeNotificationEventsBridged(options: SubscribeNotificationEventsBridgedOptions): Promise<void> {
	const { orgId, ...stream } = options;
	await subscribeEventStream(`/api/cloud/v1/orgs/${encodeURIComponent(orgId)}/notification-events`, stream);
}

export type SubscribeMyNotificationEventsBridgedOptions = Omit<SubscribeNotificationEventsBridgedOptions, "orgId">;

/**
 * The caller's notification events from every organization (a mentioned
 * guest's in other workspaces included), as the org stream delivers one
 * organization's. A control plane without the route answers 404, 405 or 501
 * through onError.
 */
export async function subscribeMyNotificationEventsBridged(options: SubscribeMyNotificationEventsBridgedOptions): Promise<void> {
	await subscribeEventStream("/api/cloud/v1/me/notification-events", options);
}

export interface SubscribeSideChatEventsBridgedOptions extends Omit<SubscribeMyNotificationEventsBridgedOptions, "onEvent"> {
	orgId: string;
	sessionId: string;
	sideChatId: string;
	onEvent: (event: CloudCpSideChatEvent) => void;
	/** The control plane accepted the stream. One too old to stream answers its JSON page, then ends without an event. */
	onOpen?: () => void;
}

/** One side chat's events after a sequence, then live. */
export async function subscribeSideChatEventsBridged({ orgId, sessionId, sideChatId, ...stream }: SubscribeSideChatEventsBridgedOptions): Promise<void> {
	await subscribeEventStream(
		`/api/cloud/v1/orgs/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(sessionId)}/side-chats/${encodeURIComponent(sideChatId)}/events`, stream);
}

interface EventStreamOptions<T> extends Omit<SubscribeMyNotificationEventsBridgedOptions, "onEvent"> {
	onEvent: (event: T) => void;
	onOpen?: () => void;
}

async function subscribeEventStream<T>(basePath: string, options: EventStreamOptions<T>): Promise<void> {
	const { baseUrl, after, onEvent, onOpen, onError, signal } = options;
	const bridge = options.bridge ?? aoBridge.cloudCp;
	if (isAborted(signal)) return;
	const fail = (error: CloudCpError): void => { if (!isAborted(signal)) onError?.(error); };
	const query = after === undefined ? "" : `?after=${encodeURIComponent(String(after))}`;
	let streamId: string;
	try {
		({ streamId } = await bridge.openStream({ baseUrl: baseUrl.replace(/\/+$/, ""), path: `${basePath}${query}`, method: "GET", headers: { Accept: "text/event-stream" } }));
	} catch (error) { fail(errorFromOpenFailure(error)); return; }
	if (isAborted(signal)) { bridge.closeStream(streamId); return; }
	const parser = createSseFrameParser();
	await new Promise<void>((resolve) => {
		let settled = false;
		let unsubscribe: () => void = () => undefined;
		const finish = () => { if (settled) return; settled = true; unsubscribe(); signal?.removeEventListener("abort", abort); resolve(); };
		const abort = () => { bridge.closeStream(streamId); finish(); };
		function deliver(data: string): void {
			// An event earlier in the same chunk may have aborted the subscription: nothing after it goes out.
			if (settled) return;
			try { onEvent(JSON.parse(data) as T); } catch { fail(new CloudCpError("The event stream sent a frame with malformed JSON.", { status: 200 })); }
		}
		unsubscribe = bridge.onStreamEvent(streamId, (event) => {
			if (settled) return;
			if (event.type === "chunk") { for (const frame of parser.push(event.data)) deliver(frame.data); return; }
			if (event.type === "end") { for (const frame of parser.flush()) deliver(frame.data); finish(); return; }
			fail(new CloudCpError(event.message, { status: 0 })); finish();
		});
		onOpen?.();
		if (signal !== undefined) signal.addEventListener("abort", abort, { once: true });
	});
}

export interface SubscribeSessionLiveBridgedOptions {
	baseUrl: string;
	orgId: string;
	sessionId: string;
	/** Invoked with each session.live frame; each replaces the last. */
	onLive: (live: CloudCpSessionLive) => void;
	onError?: (error: CloudCpError) => void;
	signal?: AbortSignal;
	bridge?: CloudCpStreamBridge;
}

/**
 * Subscribe to a shared session's live state: who has it open and who holds
 * the composer. Opening the stream counts the caller as a viewer until it
 * closes. The types filter names no event type, so the stream carries only
 * session.live frames. Resolves when the stream ends; failures go to onError.
 */
export async function subscribeSessionLiveBridged(options: SubscribeSessionLiveBridgedOptions): Promise<void> {
	const { baseUrl, orgId, sessionId, onLive, onError, signal } = options;
	const bridge = options.bridge ?? aoBridge.cloudCp;
	if (isAborted(signal)) return;
	const fail = (error: CloudCpError): void => { if (!isAborted(signal)) onError?.(error); };
	const path = `/api/cloud/v1/orgs/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(sessionId)}/events?live=1&types=session.live`;
	let streamId: string;
	try {
		({ streamId } = await bridge.openStream({ baseUrl: baseUrl.replace(/\/+$/, ""), path, method: "GET", headers: { Accept: "text/event-stream" } }));
	} catch (error) { fail(errorFromOpenFailure(error)); return; }
	if (isAborted(signal)) { bridge.closeStream(streamId); return; }
	const parser = createSseFrameParser();
	await new Promise<void>((resolve) => {
		let settled = false;
		let unsubscribe: () => void = () => undefined;
		const finish = () => { if (settled) return; settled = true; unsubscribe(); signal?.removeEventListener("abort", abort); resolve(); };
		const abort = () => { bridge.closeStream(streamId); finish(); };
		function deliver(frame: CloudCpSseFrame): void {
			if (frame.event !== "session.live") return;
			try {
				const live = JSON.parse(frame.data) as CloudCpSessionLive;
				if (live?.type === "session.live") onLive(live);
			} catch {
				fail(new CloudCpError("The live stream sent a frame with malformed JSON.", { status: 200 }));
			}
		}
		unsubscribe = bridge.onStreamEvent(streamId, (event) => {
			if (settled) return;
			if (event.type === "chunk") { for (const frame of parser.push(event.data)) deliver(frame); return; }
			if (event.type === "end") { for (const frame of parser.flush()) deliver(frame); finish(); return; }
			fail(new CloudCpError(event.message, { status: 0 })); finish();
		});
		if (signal !== undefined) signal.addEventListener("abort", abort, { once: true });
	});
}

export interface SubscribeOrgSessionEventsBridgedOptions {
	baseUrl: string;
	orgId: string;
	/** Invoked with each `sessions` event's data, in stream order. */
	onEvent: (event: CloudCpOrgSessionsEvent) => void;
	/** Invoked once the control plane accepted the stream, before any event. */
	onOpen?: () => void;
	/** Invoked whenever bytes arrive, keepalives included: a stream silent for long is dead. */
	onActivity?: () => void;
	/**
	 * Setup or mid-stream failure; a control plane without the route reports 404
	 * or 501 here, and one that cannot take another stream 429 with retryAfterMs.
	 */
	onError?: (error: CloudCpError) => void;
	signal?: AbortSignal;
	bridge?: CloudCpStreamBridge;
}

/**
 * Follows when the organization's session list changes. Each `sessions` event
 * carries an opaque version; any other event is ignored. Resolves when the
 * stream ends; failures go to onError.
 */
export async function subscribeOrgSessionEventsBridged(options: SubscribeOrgSessionEventsBridgedOptions): Promise<void> {
	const { baseUrl, orgId, onEvent, onOpen, onActivity, onError, signal } = options;
	const bridge = options.bridge ?? aoBridge.cloudCp;
	if (isAborted(signal)) return;
	const fail = (error: CloudCpError): void => { if (!isAborted(signal)) onError?.(error); };
	const path = `/api/cloud/v1/orgs/${encodeURIComponent(orgId)}/session-events`;
	let streamId: string;
	try {
		({ streamId } = await bridge.openStream({ baseUrl: baseUrl.replace(/\/+$/, ""), path, method: "GET", headers: { Accept: "text/event-stream" } }));
	} catch (error) { fail(errorFromOpenFailure(error)); return; }
	if (isAborted(signal)) { bridge.closeStream(streamId); return; }
	const parser = createSseFrameParser();
	await new Promise<void>((resolve) => {
		let settled = false;
		let unsubscribe: () => void = () => undefined;
		const finish = () => { if (settled) return; settled = true; unsubscribe(); signal?.removeEventListener("abort", abort); resolve(); };
		const abort = () => { bridge.closeStream(streamId); finish(); };
		function deliver(frame: CloudCpSseFrame): void {
			if (settled || frame.event !== "sessions") return;
			let event: CloudCpOrgSessionsEvent;
			try {
				event = JSON.parse(frame.data) as CloudCpOrgSessionsEvent;
			} catch {
				fail(new CloudCpError("The session list stream sent a frame with malformed JSON.", { status: 200 }));
				return;
			}
			if (typeof event?.version !== "string") {
				fail(new CloudCpError("The session list stream sent an event without a version.", { status: 200 }));
				return;
			}
			// A subscriber that throws loses this event, not the ones after it nor the stream's end.
			try { onEvent(event); } catch (error) { fail(new CloudCpError(error instanceof Error ? error.message : String(error), { status: 0, cause: error })); }
		}
		unsubscribe = bridge.onStreamEvent(streamId, (event) => {
			if (settled) return;
			if (event.type === "chunk") { onActivity?.(); for (const frame of parser.push(event.data)) deliver(frame); return; }
			if (event.type === "end") { for (const frame of parser.flush()) deliver(frame); finish(); return; }
			fail(new CloudCpError(event.message, { status: 0 })); finish();
		});
		// Before onOpen, which may abort: the stream is then closed, not left open unheard.
		signal?.addEventListener("abort", abort, { once: true });
		onOpen?.();
	});
}
