// One `/sessions/{id}/events` stream per Cloud session, shared by everything
// on screen that follows the session: its chat, its live state (who has it
// open, who holds the composer), its pull requests, its workspace review, its
// Setup log and its startup loader. Each used to open its own stream, so one
// open session held three or more, out of the eight a window may have. The
// stream opens with the first subscriber and closes with the last.

import { subscribeSessionEventsBridged, type CloudCpStreamBridge } from "./stream-bridge";
import type { CloudCpClientEvent, CloudCpSessionLive } from "./types";

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;
/** How often a connect looks again for a subscriber still loading what it holds. */
const RESUME_WAIT_STEP_MS = 250;
/** How long a connect waits for such a subscriber before it starts without it. */
const RESUME_WAIT_MAX_MS = 5_000;
/** How long an open stream may go without a byte before it counts as dead: three of the control plane's 15 s keepalives. */
export const STREAM_STALL_MS = 45_000;
const STALL_CHECK_MS = 5_000;

/** Whether the session's stream is up, and its latest live state (live streams only). */
export interface CloudSessionEventsState {
	open: boolean;
	live: CloudCpSessionLive | undefined;
}

export const CLOSED_CLOUD_SESSION_EVENTS: CloudSessionEventsState = Object.freeze({ open: false, live: undefined });

/**
 * Where a subscriber's events start: the newest sequence it already holds, so
 * the stream replays nothing older; "loading" while it is still reading what
 * it holds (the stream waits a little for it, then starts without it until it
 * has loaded, rather than replay the whole session); undefined when it takes
 * whatever the stream sends.
 */
export type CloudSessionEventsResume = number | "loading" | undefined;

export interface CloudSessionEventsSubscriber {
	/** Each client event, in stream order. It may repeat one already held. */
	onEvent?: (event: CloudCpClientEvent) => void;
	/** The only event types `onEvent` needs; every type when left out. */
	types?: readonly string[];
	/** Events of `types` may have been skipped: the stream moved on to what another subscriber holds. */
	onSkip?: () => void;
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

interface Connection {
	controller: AbortController;
	live: boolean;
	events: boolean;
	types: readonly string[] | undefined;
	after: number | undefined;
	openedAt?: number;
	/** When the stream last sent anything, a keepalive included. */
	activeAt?: number;
	received: boolean;
	watchdog?: ReturnType<typeof setInterval>;
}

interface Hub {
	key: string;
	target: CloudSessionEventsTarget;
	bridge?: CloudCpStreamBridge;
	subscribers: Set<CloudSessionEventsSubscriber>;
	state: CloudSessionEventsState;
	connection?: Connection;
	timer?: ReturnType<typeof setTimeout>;
	delay: number;
	/** The newest sequence the stream delivered: a reconnect resumes after it. */
	lastSequence?: number;
	/** The types the stream that set lastSequence asked for: it skipped the others. */
	lastTypes?: readonly string[];
	waitingSince?: number;
	/** Subscribers the stream started without: still loading when the wait ran out. */
	late: Set<CloudSessionEventsSubscriber>;
	lateTimer?: ReturnType<typeof setInterval>;
	/** Subscribers that joined since the connection was last brought in line. */
	joined: CloudSessionEventsSubscriber[];
}

const hubs = new Map<string, Hub>();

function hubKey(target: CloudSessionEventsTarget): string {
	return `${target.baseUrl.replace(/\/+$/, "")}|${target.orgId}|${target.sessionId}`;
}

function wantsLive(hub: Hub): boolean {
	for (const subscriber of hub.subscribers) if (subscriber.live) return true;
	return false;
}

function wantsEvents(hub: Hub): boolean {
	for (const subscriber of hub.subscribers) if (subscriber.onEvent && !hub.late.has(subscriber)) return true;
	return false;
}

/** The event types the subscribers need between them, or undefined for every type. */
function wantedTypes(hub: Hub): readonly string[] | undefined {
	const types = new Set<string>();
	for (const subscriber of hub.subscribers) {
		if (!subscriber.onEvent || hub.late.has(subscriber)) continue;
		if (!subscriber.types) return undefined;
		for (const type of subscriber.types) types.add(type);
	}
	return [...types].sort();
}

function covers(served: readonly string[] | undefined, wanted: readonly string[] | undefined): boolean {
	return !served || Boolean(wanted?.every((type) => served.includes(type)));
}

function publish(hub: Hub, state: CloudSessionEventsState): void {
	if (hub.state.open === state.open && hub.state.live === state.live) return;
	hub.state = state.open || state.live ? state : CLOSED_CLOUD_SESSION_EVENTS;
	for (const subscriber of [...hub.subscribers]) subscriber.onStateChange?.(hub.state);
}

function clearTimer(hub: Hub): void {
	if (hub.timer !== undefined) clearTimeout(hub.timer);
	hub.timer = undefined;
}

/** Leaves out the subscribers still loading, and brings each back in once it has loaded. */
function startWithoutLoading(hub: Hub): void {
	for (const subscriber of hub.subscribers) {
		if (subscriber.onEvent && subscriber.resumeAfter?.() === "loading") hub.late.add(subscriber);
	}
	hub.lateTimer ??= setInterval(() => {
		for (const subscriber of hub.late) {
			const resume = subscriber.resumeAfter?.();
			if (resume === "loading") continue;
			hub.late.delete(subscriber);
			hub.joined.push(subscriber);
			// The stream passed events this one was never sent: go back for them.
			if (typeof resume === "number" && hub.lastSequence !== undefined && resume < hub.lastSequence && covers(hub.lastTypes, subscriber.types)) {
				hub.lastSequence = resume;
				if (hub.connection?.events) restart(hub, resume);
			}
			scheduleSettle(hub);
		}
		if (hub.late.size === 0) clearLateTimer(hub);
	}, RESUME_WAIT_STEP_MS);
}

function clearLateTimer(hub: Hub): void {
	clearInterval(hub.lateTimer);
	hub.lateTimer = undefined;
}

/** Where a new connection starts: after the newest delivered event, else after what every subscriber holds. */
function resumePoint(hub: Hub, from: number | undefined, types: readonly string[] | undefined): { after: number | undefined } | "wait" | "late" {
	if (from !== undefined) return { after: from };
	if (hub.lastSequence !== undefined && covers(hub.lastTypes, types)) return { after: hub.lastSequence };
	const known: number[] = [];
	let loading = false;
	for (const subscriber of hub.subscribers) {
		if (!subscriber.onEvent || hub.late.has(subscriber)) continue;
		const resume = subscriber.resumeAfter?.();
		if (resume === "loading") loading = true;
		else if (typeof resume === "number") known.push(resume);
	}
	if (loading) {
		hub.waitingSince ??= Date.now();
		return Date.now() - hub.waitingSince < RESUME_WAIT_MAX_MS ? "wait" : "late";
	}
	return { after: known.length ? Math.min(...known) : hub.lastSequence };
}

function connect(hub: Hub, from?: number): void {
	clearTimer(hub);
	hub.joined = [];
	const live = wantsLive(hub);
	const events = wantsEvents(hub);
	// Nobody left wants a stream, so none is open: a listener that only reads
	// the state must not be told one still is.
	if (!live && !events) {
		publish(hub, CLOSED_CLOUD_SESSION_EVENTS);
		return;
	}
	const types = events ? wantedTypes(hub) : ["session.live"];
	const resume = events ? resumePoint(hub, from, types) : { after: undefined };
	if (resume === "wait") {
		publish(hub, { open: false, live: hub.state.live });
		hub.timer = setTimeout(() => connect(hub), RESUME_WAIT_STEP_MS);
		return;
	}
	hub.waitingSince = undefined;
	if (resume === "late") {
		startWithoutLoading(hub);
		connect(hub);
		return;
	}
	if (events) {
		if (!covers(hub.lastTypes, types)) {
			// Told to read again rather than sent the events in between, which can be a whole chat.
			if ((resume.after ?? 0) > (hub.lastSequence ?? 0)) for (const subscriber of [...hub.subscribers]) subscriber.onSkip?.();
			hub.lastSequence = resume.after;
		} else if (from !== undefined) {
			// A replay from here: a drop before it catches up resumes where it got to.
			hub.lastSequence = from;
		}
		hub.lastTypes = types;
	}
	// Counted from the connect, so one that hangs before the control plane answers reconnects too.
	const connection: Connection = { controller: new AbortController(), live, events, types, after: resume.after, received: false, activeAt: Date.now() };
	hub.connection = connection;
	const { baseUrl, orgId, sessionId } = hub.target;
	void subscribeSessionEventsBridged({
		baseUrl,
		orgId,
		sessionId,
		after: resume.after,
		live,
		// A stream only for live state asks for no client events, so nothing is replayed.
		types,
		signal: connection.controller.signal,
		bridge: hub.bridge,
		onOpen: () => {
			connection.openedAt = Date.now();
			connection.activeAt = connection.openedAt;
			publish(hub, { open: true, live: hub.state.live });
		},
		onActivity: () => {
			connection.activeAt = Date.now();
		},
		onLive: (state) => {
			connection.received = true;
			publish(hub, { open: true, live: state });
		},
		onEvent: (event) => {
			connection.received = true;
			if (typeof event.sequence === "number") {
				hub.lastSequence = Math.max(hub.lastSequence ?? 0, event.sequence);
			}
			// One that wants more than this stream carries, or is still left out, would take a partial stream for a complete one.
			for (const subscriber of [...hub.subscribers]) {
				if (!hub.late.has(subscriber) && covers(types, subscriber.types)) subscriber.onEvent?.(event);
			}
		},
	}).then(() => {
		clearInterval(connection.watchdog);
		if (connection.controller.signal.aborted || hub.connection !== connection) return;
		// The ended stream's signal is spent; nothing it started outlives it.
		connection.controller.abort();
		hub.connection = undefined;
		publish(hub, CLOSED_CLOUD_SESSION_EVENTS);
		// A stream that delivered something, or stayed open a while, was
		// healthy: reconnect soon. One refused or cut at once backs off.
		const healthy = connection.received || (connection.openedAt !== undefined && Date.now() - connection.openedAt >= RECONNECT_MAX_MS);
		hub.delay = healthy ? RECONNECT_MIN_MS : Math.min(hub.delay * 2, RECONNECT_MAX_MS);
		hub.timer = setTimeout(() => connect(hub), hub.delay);
	});
	// A silently dropped connection (sleep, network change) never ends on its own.
	connection.watchdog = setInterval(() => {
		if (hub.connection !== connection) {
			clearInterval(connection.watchdog);
			return;
		}
		if (Date.now() - (connection.activeAt ?? 0) < STREAM_STALL_MS) return;
		clearInterval(connection.watchdog);
		hub.connection = undefined;
		connection.controller.abort();
		publish(hub, CLOSED_CLOUD_SESSION_EVENTS);
		clearTimer(hub);
		hub.delay = RECONNECT_MIN_MS;
		hub.timer = setTimeout(() => connect(hub), hub.delay);
	}, STALL_CHECK_MS);
}

/** Drops what the stream last said and reads it again now, without the pause before a next try. */
export function reconnectCloudSessionEvents(target: CloudSessionEventsTarget): void {
	const hub = hubs.get(hubKey(target));
	if (!hub) return;
	clearInterval(hub.connection?.watchdog);
	hub.connection?.controller.abort();
	hub.connection = undefined;
	publish(hub, CLOSED_CLOUD_SESSION_EVENTS);
	hub.delay = RECONNECT_MIN_MS;
	connect(hub);
}

/** Closes the open connection and opens one that fits the current subscribers. */
function restart(hub: Hub, from?: number): void {
	const previous = hub.connection;
	hub.connection = undefined;
	previous?.controller.abort();
	if (!wantsLive(hub) && hub.state.live) publish(hub, { open: hub.state.open, live: undefined });
	connect(hub, from);
}

/** Brings the connection in line with the current subscribers. */
function settle(hub: Hub): void {
	const connection = hub.connection;
	const joined = hub.joined;
	hub.joined = [];
	if (!connection) {
		connect(hub);
		return;
	}
	const events = wantsEvents(hub);
	if (connection.live !== wantsLive(hub) || connection.events !== events || (events && !covers(connection.types, wantedTypes(hub)))) {
		restart(hub);
		return;
	}
	// One that needs events older than the open stream started from restarts it from there.
	let need: number | undefined;
	for (const subscriber of joined) {
		const resume = subscriber.onEvent && hub.subscribers.has(subscriber) ? subscriber.resumeAfter?.() : undefined;
		if (typeof resume === "number") need = Math.min(need ?? resume, resume);
	}
	if (need !== undefined && connection.after !== undefined && need < connection.after) restart(hub, need);
}

/**
 * Settles the connection once the components mounting or unmounting together
 * have all joined or left, so a session view that mounts its chat, header and
 * inspector at once opens one stream rather than one and then another. A
 * pending reconnect or resume wait settles with the subscribers it finds.
 */
function scheduleSettle(hub: Hub): void {
	if (hub.timer !== undefined) return;
	hub.timer = setTimeout(() => {
		hub.timer = undefined;
		settle(hub);
	}, 0);
}

/**
 * Follows a Cloud session's event stream, sharing one connection with every
 * other subscriber to the same session. It resumes after the newest event it
 * delivered when it reconnects, and reconnects with backoff when it drops.
 * Returns the unsubscribe; the last one out closes the stream.
 */
export function subscribeCloudSessionEvents(
	target: CloudSessionEventsTarget,
	subscriber: CloudSessionEventsSubscriber,
	options: { bridge?: CloudCpStreamBridge } = {},
): () => void {
	const key = hubKey(target);
	let hub = hubs.get(key);
	if (!hub) {
		hub = { key, target, bridge: options.bridge, subscribers: new Set(), state: CLOSED_CLOUD_SESSION_EVENTS, delay: RECONNECT_MIN_MS, joined: [], late: new Set() };
		hubs.set(key, hub);
	}
	const current = hub;
	current.subscribers.add(subscriber);
	current.joined.push(subscriber);
	scheduleSettle(current);
	let subscribed = true;
	return () => {
		if (!subscribed) return;
		subscribed = false;
		current.subscribers.delete(subscriber);
		current.late.delete(subscriber);
		if (current.subscribers.size > 0) {
			scheduleSettle(current);
			return;
		}
		clearTimer(current);
		clearLateTimer(current);
		current.connection?.controller.abort();
		current.connection = undefined;
		if (hubs.get(key) === current) hubs.delete(key);
	};
}

/** Tells the session's subscribers that the stream may have started past events they need. */
export function skipCloudSessionEvents(target: CloudSessionEventsTarget): void {
	for (const subscriber of [...(hubs.get(hubKey(target))?.subscribers ?? [])]) subscriber.onSkip?.();
}

/** The session stream's current state, for a subscriber that joins an open stream. */
export function cloudSessionEventsState(target: CloudSessionEventsTarget): CloudSessionEventsState {
	return hubs.get(hubKey(target))?.state ?? CLOSED_CLOUD_SESSION_EVENTS;
}
