import type { CloudCpClientEvent, CloudCpSessionLive } from "./types";

export interface CloudSessionEventsState {
	open: boolean;
	live: CloudCpSessionLive | undefined;
}

export const CLOSED_CLOUD_SESSION_EVENTS: CloudSessionEventsState = Object.freeze({ open: false, live: undefined });

/**
 * Where a subscriber's events start: the newest sequence it already holds, so
 * the stream replays nothing older; "loading" while it is still reading what
 * it holds (the stream waits a little for it); undefined when it takes
 * whatever the stream sends.
 */
export type CloudSessionEventsResume = number | "loading" | undefined;

export interface CloudSessionEventsSubscriber {
	/** Each client event, in stream order. It may repeat one already held. */
	onEvent?: (event: CloudCpClientEvent) => void;
	/** Lists this person as a viewer of the session while subscribed, and fills the state's `live`. */
	live?: boolean;
	/** Read when the stream (re)connects with nothing to resume from yet. */
	resumeAfter?: () => CloudSessionEventsResume;
	/** The stream opened, dropped or sent new live state. */
	onStateChange?: (state: CloudSessionEventsState) => void;
}

export interface CloudSessionEventsTarget {
	baseUrl: string;
	orgId: string;
	sessionId: string;
}

export function subscribeCloudSessionEvents(
	_target: CloudSessionEventsTarget,
	_subscriber: CloudSessionEventsSubscriber,
): () => void {
	return () => undefined;
}

export function cloudSessionEventsState(_target: CloudSessionEventsTarget): CloudSessionEventsState {
	return CLOSED_CLOUD_SESSION_EVENTS;
}
