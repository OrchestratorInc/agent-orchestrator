import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect } from "react";
import { isConfigured, machineIdentity, type ServerConfig } from "../config";
import { CHAT_INITIAL_PAGE_SIZE, streamGlobalConversationEvents } from "./api";
import { nextRowsEnvelope, type ConversationRowsEnvelope } from "./chatRows";
import { eventCursorKey, initialCursorFor } from "./eventCursor";
import {
	CHAT_ROWS_FOLLOW_GRACE_MS,
	createConversationEventRegistry,
	createCursorPersister,
	type ConversationEvent,
	type ConversationEventRegistry,
	type ConversationRowsListener,
} from "./sse";

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;
/** How long a change in the open chats waits before the stream reopens to follow them. */
export const CHAT_ROWS_REOPEN_DEBOUNCE_MS = 300;
const registry = createConversationEventRegistry();

/**
 * `onRows` takes the chat's pushed rows: a chat that passes it is followed by
 * the stream, which then sends its changed rows in place of notices.
 */
export function subscribeConversationEvents(
	cfg: ServerConfig,
	sessionId: string,
	listener: (event: ConversationEvent) => void,
	onRows?: ConversationRowsListener,
): () => void {
	return registry.subscribe(machineIdentity(cfg), sessionId, listener, onRows);
}

/** Whether the stream now open pushes this chat's rows, so its notices are not needed. */
export function conversationRowsPushed(cfg: ServerConfig, sessionId: string): boolean {
	return registry.isPushed(machineIdentity(cfg), sessionId);
}

/** Own the daemon's global CDC stream for the lifetime of the configured app. */
export function useConversationEventTransport(cfg: ServerConfig | null): void {
	useEffect(() => {
		if (!cfg || !isConfigured(cfg)) return;
		return startConversationEventTransport(cfg);
	}, [cfg]);
}

export type ConversationEventTransportDeps = {
	registry: ConversationEventRegistry;
	stream: typeof streamGlobalConversationEvents;
	readCursor(): Promise<string | null>;
	writeCursor(cursor: number): void | Promise<void>;
};

/**
 * Keeps one machine's event stream open until the returned stop is called,
 * reconnecting with backoff. The stream follows the chats open on the phone
 * (see ConversationEventRegistry.followed); when those change, a stream whose
 * daemon pushes rows reopens to follow them, resuming after the last event it
 * delivered so nothing is missed or read again.
 */
export function startConversationEventTransport(cfg: ServerConfig, deps?: Partial<ConversationEventTransportDeps>): () => void {
	const hostId = machineIdentity(cfg);
	const cursorKey = eventCursorKey(cfg);
	const events = deps?.registry ?? registry;
	const stream = deps?.stream ?? streamGlobalConversationEvents;
	const readCursor = deps?.readCursor ?? (() => AsyncStorage.getItem(cursorKey));
	const cursorPersister = createCursorPersister(deps?.writeCursor ?? ((cursor) => AsyncStorage.setItem(cursorKey, String(cursor))));
	let stopped = false;
	let controller: AbortController | undefined;
	// The stream now open: the chats it asked to follow, and the ones the daemon
	// pushes rows for once its ready frame says so.
	let current: { requested: string[]; pushed?: Set<string> } | undefined;
	let reopening = false;
	let planTimer: ReturnType<typeof setTimeout> | undefined;
	let graceTimer: ReturnType<typeof setTimeout> | undefined;

	// Reopens the stream when the chats it should follow changed, once the open
	// chats settle. Only a stream that pushes rows is worth reopening; until its
	// ready frame (and on a daemon that sends none), notices keep every chat current.
	const planFollow = () => {
		if (planTimer !== undefined) return;
		planTimer = setTimeout(() => {
			planTimer = undefined;
			const open = current;
			if (stopped || !open?.pushed) return;
			const wanted = events.followed(hostId);
			if (wanted.length === open.requested.length && wanted.every((sessionId) => open.requested.includes(sessionId))) return;
			reopening = true;
			controller?.abort();
		}, CHAT_ROWS_REOPEN_DEBOUNCE_MS);
	};
	// A closed chat stops being followed once its grace ends, also one closed before this transport started.
	const followAfterGrace = () => {
		if (graceTimer !== undefined) clearTimeout(graceTimer);
		graceTimer = setTimeout(() => {
			graceTimer = undefined;
			planFollow();
		}, CHAT_ROWS_FOLLOW_GRACE_MS + 1);
	};
	const unwatch = events.watch(hostId, () => {
		planFollow();
		followAfterGrace();
	});
	followAfterGrace();

	const run = async () => {
		// Missing or unusable starts at head, not zero: a fresh client has no
		// reason to replay the whole change log to reach the live tail.
		let cursor = initialCursorFor(await readCursor());
		let delay = RECONNECT_MIN_MS;
		while (!stopped) {
			const signal = (controller = new AbortController()).signal;
			const open: { requested: string[]; pushed?: Set<string> } = { requested: events.followed(hostId) };
			current = open;
			// The page fields each chat's frames on this stream described.
			const envelopes = new Map<string, ConversationRowsEnvelope>();
			try {
				cursor = await stream(
					cfg,
					cursor,
					signal,
					(event) => {
						cursor = Math.max(cursor, event.seq);
						cursorPersister.update(cursor);
						events.publish(hostId, event);
					},
					(resetCursor) => {
						cursor = resetCursor;
						cursorPersister.replace(resetCursor);
					},
					{
						// Only the chat screen currently on top subscribes, so most frames
						// have no reader — and during a cold-start replay, when no chat is
						// open at all, none of them do. Those only need to move the cursor.
						wantsPayload: () => events.hasListeners(hostId),
						onCursorAdvance: (seq) => {
							cursor = Math.max(cursor, seq);
							cursorPersister.update(cursor);
						},
						chatRows: {
							sessions: open.requested,
							// The page the chat screen reads, so a pushed page matches a read.
							pageSize: CHAT_INITIAL_PAGE_SIZE,
							onReady: (sessions) => {
								open.pushed = new Set(sessions);
								events.setPushed(hostId, open.pushed);
								// The open chats may have changed while the stream connected.
								planFollow();
							},
							onFrame: (frame) => {
								// A chat the daemon stopped following goes back to notices.
								if (frame.mode === "error") open.pushed?.delete(frame.sessionId);
								const prior = envelopes.get(frame.sessionId);
								const next = nextRowsEnvelope(prior, frame);
								if (next) envelopes.set(frame.sessionId, next);
								else envelopes.delete(frame.sessionId);
								events.publishRows(hostId, frame, prior);
							},
						},
					},
				);
				delay = RECONNECT_MIN_MS;
			} catch {
				if (stopped || (signal.aborted && !reopening)) return;
			} finally {
				if (current === open) current = undefined;
				// Stopping already cleared it, and a transport started since may own it now.
				if (!stopped) events.setPushed(hostId, undefined);
			}
			if (stopped) return;
			if (reopening) {
				// A planned reopen: straight back, from the last event delivered.
				reopening = false;
				continue;
			}
			await wait(delay);
			delay = Math.min(RECONNECT_MAX_MS, delay * 2);
		}
	};
	void run();
	return () => {
		stopped = true;
		controller?.abort();
		cursorPersister.flush();
		unwatch();
		if (planTimer !== undefined) clearTimeout(planTimer);
		if (graceTimer !== undefined) clearTimeout(graceTimer);
		events.setPushed(hostId, undefined);
	};
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
