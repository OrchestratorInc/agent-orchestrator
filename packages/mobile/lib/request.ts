import { AoError } from "../../shared/telemetry/ao-error";
import { laneKey, requestLanes, requestPriority, type LanePlace } from "./requestLanes";

// Every network request the app makes goes through here (see
// request.source.test.ts for the few deliberate exceptions).
//
// React Native's networking has no timeout of its own: on Android its OkHttp
// client is built with zero (infinite) connect, read and write timeouts, so a
// request whose answer never comes (a stalled connection after a Wi-Fi to
// cellular switch, a peer that went to sleep mid-reply) waits forever, along
// with everything awaiting it. Here each request gets a deadline and honours
// its caller's cancel signal, and the caller is released when either fires even
// if the native request ignores the abort.

/** A request held until past its `sendBy`: it never went out. */
export class SendTooLateError extends AoError {
	constructor() { super("SEND_TOO_LATE", "Your machine took too long to answer."); }
}

/** How long a request may take unless its caller says otherwise. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/** A request, or other work run under a deadline, that took too long. Transient: try again later. */
export class TimeoutError extends Error {
	constructor(what = "Request", options?: ErrorOptions) {
		super(`${what} timed out`, options);
		this.name = "TimeoutError";
	}
}

export function isTimeoutError(error: unknown): error is TimeoutError {
	return error instanceof TimeoutError;
}

function abortError(): Error {
	// Named AbortError, the name callers (and fetch) use for a cancellation.
	return Object.assign(new AoError("REQUEST_CANCELLED", "Request cancelled"), { name: "AbortError" });
}

export function isAbortError(error: unknown): boolean {
	return (error as { name?: unknown } | null)?.name === "AbortError";
}

export type RequestOptions = RequestInit & {
	/** The whole request, reading its answer included. Defaults to DEFAULT_REQUEST_TIMEOUT_MS. */
	timeoutMs?: number;
	/** The fetch to send it with: expo/fetch for a streamed body, or a test's. Defaults to the global fetch. */
	fetch?: typeof fetch;
	/**
	 * The answer's body keeps streaming after `read` returns (an event stream):
	 * the caller's signal stays tied to it. Otherwise the request lets go of the
	 * signal once it is over. A stream stays out of the lanes unless `lanes` says
	 * otherwise: it would hold a slot for as long as it runs.
	 */
	stream?: boolean;
	/**
	 * Its place in its host's lane (requestLanes.ts). "action" (the default for
	 * anything but a read) has a slot kept for it and goes ahead of waiting
	 * reads; "background" (the default for a read; pass it for a POST the app
	 * makes on its own) can pass queued reads marked "prefetch", each of
	 * which yields once. "immediate" (the reconnect's own probes)
	 * goes out at once but is counted; "long" (a request that runs for minutes:
	 * a Setup, a device boot, a clone) runs only while a read and an action
	 * still have a connection beside it, and otherwise waits its turn; "upload"
	 * (a message with images) goes out at once, counted as long.
	 */
	lanePriority?: LanePlace | "immediate";
	/** False for a request that must not hold a slot: a long-lived stream, or one on its own native client. Defaults to !stream. */
	lanes?: boolean;
	/** The time (Date.now()) after which it must no longer go out, however long it waited or the app was paused. */
	sendBy?: number;
	/** Called when the request leaves its lane and goes out; its deadline runs from here. */
	onDispatch?: () => void;
};

/**
 * Fetch `input` and hand the response to `read`, all within one deadline. The
 * default `read` returns the Response unread; a caller that reads the body
 * itself afterwards is not covered by the deadline, so read it here.
 *
 * Waits first for a slot in its host's lane (requestLanes.ts): React Native's
 * native stack runs only a few requests per host and queues the rest out of
 * sight, so a user's message once waited behind a burst of reads and timed
 * out before it went out. The deadline runs from when the request goes out;
 * one whose caller gives up while it waits is never sent.
 *
 * Rejects with TimeoutError when the deadline passes, and with an AbortError
 * when the caller's signal aborts.
 */
export async function request<T = Response>(
	input: string,
	options: RequestOptions = {},
	read: (response: Response) => Promise<T> = async (response) => response as unknown as T,
): Promise<T> {
	const { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, signal, stream = false, fetch: send = (url, sendInit) => fetch(url, sendInit), lanePriority: priority, lanes = !stream, onDispatch, sendBy, ...init } = options;
	if (signal?.aborted) throw abortError();
	let release = () => {};
	if (lanes) {
		const lane = laneKey(input);
		if (priority === "immediate") release = requestLanes.hold(lane);
		else {
			const place = priority ?? requestPriority(init.method);
			release = requestLanes.take(lane, place) ?? await requestLanes.wait(lane, place, signal, abortError);
			// A cancel between the slot being handed over and this line resuming
			// reached neither the lane nor the request: never send it.
			if (signal?.aborted) {
				release();
				throw abortError();
			}
		}
	}
	if (sendBy !== undefined && Date.now() > sendBy) {
		release();
		throw new SendTooLateError();
	}
	onDispatch?.();
	const controller = new AbortController();
	let timedOut = false;
	let released = false;
	let accepted = false;
	let settle!: (error: Error) => void;
	const stopped = new Promise<never>((_resolve, reject) => { settle = (error) => { released = true; reject(error); }; });
	// The request stops with its caller; a stream's body, still running after
	// `read` returned, keeps that tie for its whole life.
	const forward = () => controller.abort();
	signal?.addEventListener("abort", forward, { once: true });
	const cancel = () => settle(abortError());
	const timer = setTimeout(() => { timedOut = true; controller.abort(); settle(new TimeoutError()); }, timeoutMs);
	signal?.addEventListener("abort", cancel);
	try {
		return await Promise.race([stopped, (async () => {
			const response = await send(input, { ...init, signal: controller.signal });
			// Answered after the caller was released (a transport that ignored
			// the abort): nobody waits for it, so nothing reading it does may happen.
			if (released) {
				void response.body?.cancel().catch(() => {});
				throw abortError();
			}
			const result = await read(response);
			accepted = !released;
			return result;
		})()]);
	} catch (error) {
		if (signal?.aborted) throw abortError();
		if (timedOut) throw error instanceof TimeoutError ? error : new TimeoutError("Request", { cause: error });
		throw error;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", cancel);
		// Only an accepted stream keeps its tie to the caller.
		if (!(stream && accepted)) signal?.removeEventListener("abort", forward);
		release();
		// The losing branch of the race may still reject; nobody awaits it now.
		stopped.catch(() => {});
	}
}

/** `request` reading the answer as JSON. */
export function requestJson<T>(input: string, options: RequestOptions = {}): Promise<{ ok: boolean; status: number; body: T | undefined }> {
	return request(input, options, async (response) => {
		const text = await response.text();
		let body: T | undefined;
		try { body = text ? JSON.parse(text) as T : undefined; } catch { body = undefined; }
		return { ok: response.ok, status: response.status, body };
	});
}

/**
 * A drop-in for fetch whose deadline covers the whole body: it is read inside
 * `request` and handed back as an in-memory Response, so a caller written
 * against fetch (reading .json() or .text() later) can't wait on a stalled
 * body. For small answers only (tokens, codes), never streams or files.
 */
export function requestBuffered(input: string, options: RequestOptions = {}): Promise<Response> {
	return request(input, options, async (response) => {
		const text = await response.text();
		return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
	});
}

/**
 * Settle `work` within `ms`, for work that is not a request we make ourselves:
 * a native module (the Expo push token from FCM/APNs) or a promise someone else
 * started. The work itself is not cancelled; only the wait for it ends.
 */
export function withDeadline<T>(work: Promise<T>, ms: number, what = "Request"): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new TimeoutError(what)), ms); });
	return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
