import type { ConversationRowsEnvelope, ConversationRowsFrame } from "./chatRows";

export type ConversationEvent = {
	seq: number;
	projectId: string;
	sessionId?: string;
	type: string;
	payload?: { conversationId?: string; [key: string]: unknown };
	createdAt: string;
};

export type ConversationEventRegistry = {
	/**
	 * `onRows` takes the session's pushed chat rows (see chatRows.ts): a chat
	 * that can apply them to its pages. A session whose every listener takes
	 * them is one the stream follows.
	 */
	subscribe(hostId: string, sessionId: string, listener: (event: ConversationEvent) => void, onRows?: ConversationRowsListener): () => void;
	publish(hostId: string, event: ConversationEvent): void;
	/** One chat_rows frame, with the page fields the frames before it described. */
	publishRows(hostId: string, frame: ConversationRowsFrame, prior: ConversationRowsEnvelope | undefined): void;
	/** Whether any session has a listener, i.e. whether payloads are worth parsing. */
	hasListeners(hostId: string): boolean;
	/**
	 * The chats a host's stream should follow: the open ones that take rows, then
	 * those closed within CHAT_ROWS_FOLLOW_GRACE_MS, up to the daemon's cap.
	 */
	followed(hostId: string): string[];
	/** Calls `onChange` whenever a host's listeners change. */
	watch(hostId: string, onChange: () => void): () => void;
	/** The chats the host's current stream pushes rows for, or undefined when it pushes none. */
	setPushed(hostId: string, sessions: ReadonlySet<string> | undefined): void;
	isPushed(hostId: string, sessionId: string): boolean;
};

export type ConversationRowsListener = (frame: ConversationRowsFrame, prior: ConversationRowsEnvelope | undefined) => void;

/**
 * How long after the last listener leaves the stream keeps taking payloads.
 *
 * A skipped payload is unrecoverable: the cursor advances past it and the
 * stream never resends it. Skipping is right for a cold start with no chat
 * open, but a chat screen re-subscribing — which a network change causes, since
 * the config changes and effects re-run — leaves a gap in which live events
 * would be dropped. The reply then never appears until the screen is closed and
 * reopened. The grace covers that gap while still letting a genuinely idle app
 * skip a large backlog.
 */
export const LISTENER_GRACE_MS = 30_000;

/**
 * How long a closed chat stays followed. Every change to what a stream follows
 * reopens it, and going back to the list and into the same chat again is
 * common; a chat closed for longer stops costing its frames.
 */
export const CHAT_ROWS_FOLLOW_GRACE_MS = LISTENER_GRACE_MS;

/** The most chats one stream follows: the daemon's own cap. */
export const CHAT_ROWS_MAX_SESSIONS = 8;

type Subscription = { listener: (event: ConversationEvent) => void; onRows?: ConversationRowsListener };

export function createConversationEventRegistry(
	now: () => number = Date.now,
): ConversationEventRegistry {
	const listeners = new Map<string, Map<string, Set<Subscription>>>();
	// 0 means nothing has ever subscribed, so a cold start still skips.
	const lastListenerAt = new Map<string, number>();
	// When each chat that took rows lost its last listener.
	const closedAt = new Map<string, Map<string, number>>();
	const watchers = new Map<string, Set<() => void>>();
	const pushed = new Map<string, ReadonlySet<string>>();
	const changed = (hostId: string) => {
		for (const watcher of [...(watchers.get(hostId) ?? [])]) watcher();
	};
	return {
		subscribe(hostId, sessionId, listener, onRows) {
			const hostListeners = listeners.get(hostId) ?? new Map();
			const sessionListeners = hostListeners.get(sessionId) ?? new Set();
			const subscription: Subscription = { listener, onRows };
			sessionListeners.add(subscription);
			hostListeners.set(sessionId, sessionListeners);
			listeners.set(hostId, hostListeners);
			lastListenerAt.set(hostId, now());
			closedAt.get(hostId)?.delete(sessionId);
			changed(hostId);
			return () => {
				if (!sessionListeners.delete(subscription)) return;
				if (sessionListeners.size === 0) {
					hostListeners.delete(sessionId);
					if (onRows) {
						const closed = closedAt.get(hostId) ?? new Map<string, number>();
						closed.set(sessionId, now());
						closedAt.set(hostId, closed);
					}
				}
				if (hostListeners.size === 0) listeners.delete(hostId);
				lastListenerAt.set(hostId, now());
				changed(hostId);
			};
		},
		hasListeners(hostId) {
			if (listeners.has(hostId)) return true;
			const last = lastListenerAt.get(hostId) ?? 0;
			return last !== 0 && now() - last < LISTENER_GRACE_MS;
		},
		publish(hostId, event) {
			if (!event.sessionId) return;
			for (const { listener } of [...(listeners.get(hostId)?.get(event.sessionId) ?? [])]) listener(event);
		},
		publishRows(hostId, frame, prior) {
			for (const { onRows } of [...(listeners.get(hostId)?.get(frame.sessionId) ?? [])]) onRows?.(frame, prior);
		},
		followed(hostId) {
			const chats: string[] = [];
			const hostListeners = listeners.get(hostId);
			// A session some listener reads without rows (a review chat reads its
			// worker's notices) is left on notices, which a followed chat goes without.
			for (const [sessionId, subscriptions] of hostListeners ?? []) {
				if (chats.length < CHAT_ROWS_MAX_SESSIONS && [...subscriptions].every((subscription) => subscription.onRows)) chats.push(sessionId);
			}
			const closed = closedAt.get(hostId);
			const at = now();
			for (const [sessionId, when] of closed ?? []) {
				if (at - when >= CHAT_ROWS_FOLLOW_GRACE_MS) closed!.delete(sessionId);
				else if (!hostListeners?.has(sessionId) && chats.length < CHAT_ROWS_MAX_SESSIONS) chats.push(sessionId);
			}
			return chats;
		},
		watch(hostId, onChange) {
			const hostWatchers = watchers.get(hostId) ?? new Set();
			hostWatchers.add(onChange);
			watchers.set(hostId, hostWatchers);
			return () => {
				hostWatchers.delete(onChange);
				if (hostWatchers.size === 0) watchers.delete(hostId);
			};
		},
		setPushed(hostId, sessions) {
			if (sessions) pushed.set(hostId, sessions);
			else pushed.delete(hostId);
		},
		isPushed(hostId, sessionId) {
			return Boolean(pushed.get(hostId)?.has(sessionId));
		},
	};
}

const CURSOR_PERSIST_DELAY_MS = 500;

/**
 * Events after which progress commits regardless of the debounce timer.
 *
 * The timer alone is not enough. A large cold-start replay keeps the JS thread
 * busy, and `setTimeout` is a macrotask — so under exactly the conditions where
 * saving progress matters most, the debounce never fires. A replay interrupted
 * before its first commit then restarts from the same cursor on the next launch,
 * forever. Counting events is immune to that, because it runs inline.
 */
export const CURSOR_PERSIST_EVENTS = 256;

export function createCursorPersister(
	persist: (cursor: number) => void | Promise<void>,
): { update(cursor: number): void; replace(cursor: number): void; flush(): void } {
	let latest = 0;
	let persisted = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let sinceCommit = 0;

	const save = (cursor: number) => {
		try {
			const result = persist(cursor);
			if (result) void result.catch(() => {});
		} catch {
			// Cursor persistence is an optimization. Durable replay remains authoritative.
		}
	};
	const commit = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
		sinceCommit = 0;
		if (latest <= persisted) return;
		persisted = latest;
		save(latest);
	};

	return {
		update(cursor) {
			latest = Math.max(latest, cursor);
			// Whichever comes first: a quiet moment (the debounce) or enough events
			// that we refuse to risk losing the progress (the count).
			if (++sinceCommit >= CURSOR_PERSIST_EVENTS) {
				commit();
				return;
			}
			if (!timer) timer = setTimeout(commit, CURSOR_PERSIST_DELAY_MS);
		},
		replace(cursor) {
			if (timer) clearTimeout(timer);
			timer = undefined;
			sinceCommit = 0;
			latest = cursor;
			persisted = cursor;
			save(cursor);
		},
		flush() {
			commit();
		},
	};
}

/** Pull complete LF or CRLF SSE frames while preserving an incomplete tail. */
export function takeSseFrames(buffer: string): { frames: string[]; remainder: string } {
	const frames: string[] = [];
	let remainder = buffer;
	let boundary = /\r?\n\r?\n/.exec(remainder);
	while (boundary) {
		frames.push(remainder.slice(0, boundary.index));
		remainder = remainder.slice(boundary.index + boundary[0].length);
		boundary = /\r?\n\r?\n/.exec(remainder);
	}
	return { frames, remainder };
}

/**
 * A frame's `id:` and `event:` lines, without touching its `data:`.
 *
 * Advancing the cursor is all a frame is worth when nothing is subscribed to its
 * session, and that is the common case: the app subscribes only to the chat it
 * currently has open. Parsing the payload anyway is what makes a large replay
 * expensive, so this is the cheap path. The event name says whether a frame is
 * the stream's own (pushed chat rows) or a change notice, and the id moves the
 * cursor whatever the frame carries: the daemon sends an id with no data when
 * notices it left out moved it.
 */
export function readSseFrameHead(frame: string): { seq?: number; event?: string } {
	const head: { seq?: number; event?: string } = {};
	let start = 0;
	while (start < frame.length) {
		let end = frame.indexOf("\n", start);
		if (end < 0) end = frame.length;
		if (frame.startsWith("id:", start) || frame.startsWith("event:", start)) {
			const line = frame.slice(start, end).replace(/\r$/, "");
			if (line.startsWith("id:")) {
				const seq = Number(line.slice(3).trim());
				if (Number.isFinite(seq)) head.seq = seq;
			} else {
				head.event = line.slice(6).trim();
			}
		}
		start = end + 1;
	}
	return head;
}

/** A frame's `data:` as JSON, or undefined when it has none or it does not parse. */
export function readSseFrameData(frame: string): unknown {
	const data: string[] = [];
	for (const raw of frame.replace(/\r/g, "").split("\n")) if (raw.startsWith("data:")) data.push(raw.slice(5).trimStart());
	if (data.length === 0) return undefined;
	try {
		return JSON.parse(data.join("\n"));
	} catch {
		return undefined;
	}
}

export function parseSseFrame(frame: string): ConversationEvent | undefined {
	let id = 0;
	const data: string[] = [];
	for (const raw of frame.replace(/\r/g, "").split("\n")) {
		if (raw.startsWith("id:")) id = Number(raw.slice(3).trim());
		else if (raw.startsWith("data:")) data.push(raw.slice(5).trimStart());
	}
	if (data.length === 0) return undefined;
	try {
		const event = JSON.parse(data.join("\n")) as ConversationEvent;
		if (!Number.isFinite(event.seq)) event.seq = id;
		return event;
	} catch {
		return undefined;
	}
}
