
import { CloudCpError } from "./errors";
import type { CloudCpClientEvent, CloudCpNotificationEvent, CloudCpSessionLive } from "./types";

export interface SubscribeNotificationEventsBridgedOptions {
	baseUrl: string;
	orgId: string;
	after?: number;
	onEvent: (event: CloudCpNotificationEvent) => void;
	onError?: (error: CloudCpError) => void;
	signal?: AbortSignal;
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
	/** Invoked on setup or mid-stream failure. Aborts via `signal` are silent. */
	onError?: (error: CloudCpError) => void;
	/** Aborting closes the stream and resolves the subscription promise. */
	signal?: AbortSignal;
	/** Bridge override for tests; defaults to the preload cloudCp bridge. */
}

/**
 * Subscribe to a session's live SSE stream through the main-process proxy.
 * Resolves when the stream ends (server close or abort); failures are
 * reported through `onError`, never as a rejection, so fire-and-forget
 * callers cannot leak unhandled rejections.
 */
export async function subscribeSessionEventsBridged(_options: SubscribeSessionEventsBridgedOptions): Promise<void> {
	_options.onError?.(new CloudCpError("Online services are unavailable.", { status: 410, code: "local_only" }));
}

/** The org-level durable notification stream, kept on the Electron proxy so
 * renderer code never sees the cloud bearer credential. */
export async function subscribeNotificationEventsBridged(_options: SubscribeNotificationEventsBridgedOptions): Promise<void> {
	_options.onError?.(new CloudCpError("Online services are unavailable.", { status: 410, code: "local_only" }));
}

export type SubscribeMyNotificationEventsBridgedOptions = Omit<SubscribeNotificationEventsBridgedOptions, "orgId">;

/**
 * The caller's notification events from every organization (a mentioned
 * guest's in other workspaces included), as the org stream delivers one
 * organization's. A control plane without the route answers 404, 405 or 501
 * through onError.
 */
export async function subscribeMyNotificationEventsBridged(_options: SubscribeMyNotificationEventsBridgedOptions): Promise<void> {
	_options.onError?.(new CloudCpError("Online services are unavailable.", { status: 410, code: "local_only" }));
}


export interface SubscribeSessionLiveBridgedOptions {
	baseUrl: string;
	orgId: string;
	sessionId: string;
	/** Invoked with each session.live frame; each replaces the last. */
	onLive: (live: CloudCpSessionLive) => void;
	onError?: (error: CloudCpError) => void;
	signal?: AbortSignal;
}

/**
 * Subscribe to a shared session's live state: who has it open and who holds
 * the composer. Opening the stream counts the caller as a viewer until it
 * closes. The types filter names no event type, so the stream carries only
 * session.live frames. Resolves when the stream ends; failures go to onError.
 */
export async function subscribeSessionLiveBridged(_options: SubscribeSessionLiveBridgedOptions): Promise<void> {
	_options.onError?.(new CloudCpError("Online services are unavailable.", { status: 410, code: "local_only" }));
}
