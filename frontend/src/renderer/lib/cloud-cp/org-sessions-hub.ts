// One `/orgs/{orgId}/session-events` stream per Cloud organization, shared by
// every view of the organization's session list. The list is read when the
// stream says it changed, not on a timer. While the stream is down, or the
// control plane has no such stream, the list is read on a slow timer
// instead. While nobody can see the app nothing is read: the stream closes
// after a while, and the list is read once when someone is back.

import type { CloudCpError } from "./errors";
import { subscribeOrgSessionEventsBridged, type CloudCpStreamBridge } from "./stream-bridge";
import { appPresence, type PresenceSource } from "../app-presence";
import { computeSseRetryDelayMs } from "../sse-backoff";

/** Bounds and default of the fallback read interval; X-AO-Poll-Interval is clamped to them. */
export const SESSION_LIST_POLL_MIN_SECONDS = 15;
export const SESSION_LIST_POLL_MAX_SECONDS = 600;
export const SESSION_LIST_POLL_DEFAULT_SECONDS = 60;
/** How long nobody may see the app before its stream closes. */
export const SESSION_LIST_AWAY_CLOSE_MS = 5 * 60_000;
/** How long a control plane without the stream is read on the timer before the stream is tried again. */
export const SESSION_LIST_STREAM_RETRY_MS = 30 * 60_000;
/** How long a hub outlives its last reader, so a view that remounts keeps the stream. */
const LINGER_MS = 1_000;
/** Open failures that mean the control plane has no such stream. */
const UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

/**
 * Milliseconds until the next fallback read: the control plane's hint clamped
 * to [15, 600] seconds (60 without one), the minimum while a session is
 * starting unless the hint asks for slower than the default, then +-20%.
 */
export function sessionListPollMs(hintSeconds: number | undefined, starting: boolean, random: () => number = Math.random): number {
	const base = Math.min(Math.max(hintSeconds ?? SESSION_LIST_POLL_DEFAULT_SECONDS, SESSION_LIST_POLL_MIN_SECONDS), SESSION_LIST_POLL_MAX_SECONDS);
	const seconds = starting && base <= SESSION_LIST_POLL_DEFAULT_SECONDS ? SESSION_LIST_POLL_MIN_SECONDS : base;
	const jitter = 0.8 + Math.min(Math.max(random(), 0), 1) * 0.4;
	return Math.round(seconds * 1000 * jitter);
}

export interface OrgSessionsTarget {
	baseUrl: string;
	orgId: string;
}

export interface OrgSessionsReader {
	/** Reads the list now. Resolves once the read is over, whether it worked or not. */
	read: () => Promise<unknown>;
}

export interface OrgSessionsReadFacts {
	/** What beginOrgSessionsRead returned when the read started. */
	token: number;
	/** The control plane's X-AO-Poll-Interval in seconds, unclamped. */
	pollIntervalSeconds?: number;
	/** Whether a listed session is starting or waking. */
	starting: boolean;
}

type Timer = ReturnType<typeof setTimeout>;

interface Stream {
	controller: AbortController;
	/** The clock when the stream opened. */
	openedAt?: number;
	received: boolean;
	error?: CloudCpError;
}

interface Hub {
	key: string;
	target: OrgSessionsTarget;
	bridge?: CloudCpStreamBridge;
	presence: PresenceSource;
	stopPresence: () => void;
	readers: Set<OrgSessionsReader>;
	present: boolean;
	stream?: Stream;
	/** Connects in a row that ended before a frame arrived. */
	failures: number;
	/** Until when (Date.now()) the control plane is taken to have no stream. */
	unsupportedUntil: number;
	reconnectTimer?: Timer;
	pollTimer?: Timer;
	awayTimer?: Timer;
	lingerTimer?: Timer;
	/** The newest version the stream sent, and the clock when it first came. */
	seenVersion?: string;
	seenAt: number;
	/** The newest version a successful read covered. */
	syncedVersion?: string;
	/** The stream sent a version no successful read has covered yet. */
	behind: boolean;
	reading: boolean;
	readAgain: boolean;
	/** The clock when the newest successful read finished. */
	notedAt: number;
}

interface LastRead {
	token: number;
	hintSeconds?: number;
	starting: boolean;
}

// A logical clock orders reads against stream events exactly, where two
// Date.now() readings may be equal.
let clock = 0;
const tick = (): number => ++clock;
const hubs = new Map<string, Hub>();
const lastReads = new Map<string, LastRead>();

function hubKey(target: OrgSessionsTarget): string {
	return `${target.baseUrl.replace(/\/+$/, "")}|${target.orgId}`;
}

function clear(timer: Timer | undefined): undefined {
	if (timer !== undefined) clearTimeout(timer);
	return undefined;
}

function streamOpen(hub: Hub): boolean {
	return hub.stream?.openedAt !== undefined;
}

/** Arms the fallback read while someone can see the app and the stream does not keep the list current. */
function schedulePoll(hub: Hub): void {
	hub.pollTimer = clear(hub.pollTimer);
	if (!hub.present || hub.readers.size === 0 || (streamOpen(hub) && !hub.behind)) return;
	const last = lastReads.get(hub.key);
	hub.pollTimer = setTimeout(() => {
		hub.pollTimer = undefined;
		read(hub);
	}, sessionListPollMs(last?.hintSeconds, last?.starting ?? false));
}

/**
 * Reads the list through one reader, joining a read already under way. A read
 * that worked but started before the newest version came is followed by one
 * more; one that failed is retried on the fallback timer.
 */
function read(hub: Hub): void {
	if (!hub.present) return;
	if (hub.reading) {
		hub.readAgain = true;
		return;
	}
	const reader = hub.readers.values().next().value;
	if (!reader) return;
	hub.reading = true;
	hub.readAgain = false;
	hub.pollTimer = clear(hub.pollTimer);
	const since = tick();
	void reader.read().catch(() => undefined).then(() => {
		hub.reading = false;
		if (hub.readAgain || (hub.behind && hub.notedAt > since)) read(hub);
		else schedulePoll(hub);
	});
}

function onVersion(hub: Hub, stream: Stream, version: string): void {
	const first = !stream.received;
	stream.received = true;
	if (version !== hub.seenVersion) {
		hub.seenVersion = version;
		hub.seenAt = tick();
	}
	// A read that started after the stream opened already shows the version it opened with.
	const covered = version === hub.syncedVersion
		|| (first && stream.openedAt !== undefined && (lastReads.get(hub.key)?.token ?? 0) > stream.openedAt);
	if (covered) {
		hub.syncedVersion = version;
		hub.behind = false;
		schedulePoll(hub);
		return;
	}
	hub.behind = true;
	// A read under way finishes first and is followed by one more if it started too early.
	if (!hub.reading) read(hub);
}

function connect(hub: Hub): void {
	hub.reconnectTimer = clear(hub.reconnectTimer);
	if (hub.stream || !hub.present || hub.readers.size === 0) return;
	if (hub.pollTimer === undefined) schedulePoll(hub);
	const wait = hub.unsupportedUntil - Date.now();
	if (wait > 0) {
		hub.reconnectTimer = setTimeout(() => connect(hub), wait);
		return;
	}
	const stream: Stream = { controller: new AbortController(), received: false };
	hub.stream = stream;
	void subscribeOrgSessionEventsBridged({
		baseUrl: hub.target.baseUrl,
		orgId: hub.target.orgId,
		bridge: hub.bridge,
		signal: stream.controller.signal,
		onOpen: () => {
			stream.openedAt = tick();
			schedulePoll(hub);
		},
		onEvent: (event) => {
			if (hub.stream === stream) onVersion(hub, stream, event.version);
		},
		onError: (error) => {
			stream.error = error;
		},
	}).then(() => {
		if (hub.stream !== stream) return;
		hub.stream = undefined;
		stream.controller.abort();
		const status = stream.error?.status;
		let delay: number;
		if (status !== undefined && UNSUPPORTED_STATUSES.has(status)) {
			hub.failures = 0;
			hub.unsupportedUntil = Date.now() + SESSION_LIST_STREAM_RETRY_MS;
			delay = SESSION_LIST_STREAM_RETRY_MS;
		} else {
			hub.failures = stream.received ? 1 : hub.failures + 1;
			delay = Math.max(computeSseRetryDelayMs(hub.failures), stream.error?.retryAfterMs ?? 0);
		}
		// Keep a timer already counting: reconnects may fail more often than it fires.
		if (hub.pollTimer === undefined) schedulePoll(hub);
		hub.reconnectTimer = setTimeout(() => connect(hub), delay);
	});
}

function closeStream(hub: Hub): void {
	hub.reconnectTimer = clear(hub.reconnectTimer);
	const stream = hub.stream;
	hub.stream = undefined;
	stream?.controller.abort();
}

function onPresence(hub: Hub): void {
	const present = hub.presence.present();
	if (present === hub.present) return;
	hub.present = present;
	hub.awayTimer = clear(hub.awayTimer);
	if (!present) {
		hub.pollTimer = clear(hub.pollTimer);
		hub.awayTimer = setTimeout(() => {
			hub.awayTimer = undefined;
			closeStream(hub);
		}, SESSION_LIST_AWAY_CLOSE_MS);
		return;
	}
	if (hub.readers.size === 0) return;
	connect(hub);
	read(hub);
}

function teardown(hub: Hub): void {
	closeStream(hub);
	hub.pollTimer = clear(hub.pollTimer);
	hub.awayTimer = clear(hub.awayTimer);
	hub.lingerTimer = clear(hub.lingerTimer);
	hub.stopPresence();
	if (hubs.get(hub.key) === hub) hubs.delete(hub.key);
}

/**
 * Keeps an organization's session list current while a reader is subscribed:
 * reads it when the stream says it changed, or on the fallback timer while
 * the stream is down. Every reader of the organization shares one stream and
 * one timer, and one read runs at a time. Returns the unsubscribe.
 */
export function subscribeOrgSessions(
	target: OrgSessionsTarget,
	reader: OrgSessionsReader,
	options: { bridge?: CloudCpStreamBridge; presence?: PresenceSource } = {},
): () => void {
	const key = hubKey(target);
	let hub = hubs.get(key);
	if (!hub) {
		const presence = options.presence ?? appPresence;
		const created: Hub = {
			key,
			target,
			bridge: options.bridge,
			presence,
			stopPresence: () => undefined,
			readers: new Set(),
			present: presence.present(),
			failures: 0,
			unsupportedUntil: 0,
			seenAt: 0,
			behind: false,
			reading: false,
			readAgain: false,
			notedAt: 0,
		};
		created.stopPresence = presence.subscribe(() => onPresence(created));
		hubs.set(key, created);
		hub = created;
	}
	const current = hub;
	current.lingerTimer = clear(current.lingerTimer);
	current.readers.add(reader);
	connect(current);
	let subscribed = true;
	return () => {
		if (!subscribed) return;
		subscribed = false;
		current.readers.delete(reader);
		if (current.readers.size > 0) return;
		current.lingerTimer = clear(current.lingerTimer);
		current.lingerTimer = setTimeout(() => teardown(current), LINGER_MS);
	};
}

/** Call when a read of the list starts, whoever starts it; pass the result to noteOrgSessionsRead. */
export function beginOrgSessionsRead(): number {
	return tick();
}

/** Records a successful read of the list: what it covered, the poll hint, and whether a session is starting. */
export function noteOrgSessionsRead(target: OrgSessionsTarget, facts: OrgSessionsReadFacts): void {
	const key = hubKey(target);
	const previous = lastReads.get(key);
	if (previous === undefined || facts.token >= previous.token) {
		lastReads.set(key, { token: facts.token, hintSeconds: facts.pollIntervalSeconds, starting: facts.starting });
	}
	const hub = hubs.get(key);
	if (!hub) return;
	hub.notedAt = tick();
	if (hub.seenVersion !== undefined && facts.token > hub.seenAt) {
		hub.syncedVersion = hub.seenVersion;
		hub.behind = false;
	}
	// The fallback timer counts from the newest read, whoever made it.
	if (!hub.reading) schedulePoll(hub);
}

/** Whether the organization's session list stream is open, so the cached list is current. */
export function orgSessionsStreamOpen(target: OrgSessionsTarget): boolean {
	const hub = hubs.get(hubKey(target));
	return hub !== undefined && streamOpen(hub);
}

/** Closes every stream and forgets every hub and read. For tests. */
export function resetOrgSessionsHubsForTests(): void {
	for (const hub of [...hubs.values()]) teardown(hub);
	lastReads.clear();
}
