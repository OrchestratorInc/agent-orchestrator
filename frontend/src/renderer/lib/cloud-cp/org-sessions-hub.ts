// One `/orgs/{orgId}/session-events` stream per Cloud organization, shared by
// every view of the organization's session list. The list is read when the
// stream says it changed, not on a timer, and at most once every few seconds
// however often it changes. Until the stream delivers its first event, while
// it is down, and while the control plane cannot take another one, the list is
// read on a slow timer instead. A control plane that has no such stream has its
// list read every few seconds, as the app did before there was one, and so has
// the data that follows the list. A stream that sends nothing for a while, not
// even a keepalive, is taken for dead and opened again. After any failure no
// view, window or return opens a stream sooner than the backoff, or than the
// control plane asked (Retry-After). While the app is shown but nobody touched
// the computer for a while (idle), the stream stays and the list is read at
// most once a minute. While nobody can see the app
// (away) nothing is read: the stream closes after a while, and the list is
// read once when someone is back. A change that comes from time alone (a
// session going silent, a hold that resets) moves no stream version; the list
// says when the next one is due (X-AO-List-Changes-In) and is read again then.
// Reads of other data those changes reach, such as one session's own read,
// follow the list: after each read of the list, each is read again if a change
// came since its own newest read began, so it is as current as the list and
// its own timer is only a fallback.

import type { CloudCpError } from "./errors";
import { subscribeOrgSessionEventsBridged, type CloudCpStreamBridge } from "./stream-bridge";
import { appPresence, type PresenceLevel, type PresenceSource } from "../app-presence";
import { computeSseRetryDelayMs } from "../sse-backoff";

/** Bounds and default of the fallback read interval; X-AO-Poll-Interval is clamped to them. */
export const SESSION_LIST_POLL_MIN_SECONDS = 15;
export const SESSION_LIST_POLL_MAX_SECONDS = 600;
export const SESSION_LIST_POLL_DEFAULT_SECONDS = 60;
/** Least time between the starts of two reads the stream asks for while someone uses the app. */
export const SESSION_LIST_EVENT_READ_GAP_MS = 3_000;
/** The same while the app is shown but nobody touched the computer for 10 minutes. */
export const SESSION_LIST_IDLE_EVENT_READ_GAP_MS = 60_000;
/** The fallback read never comes sooner than this while idle. */
export const SESSION_LIST_IDLE_POLL_MIN_MS = 120_000;
/**
 * How often the list is read from a control plane that has no stream: what the
 * app did before there was one, active or idle, so nothing shows later than it
 * did. A hint slower than SESSION_LIST_POLL_DEFAULT_SECONDS still slows it.
 */
export const SESSION_LIST_NO_STREAM_POLL_MS = 5_000;
/** How long an open stream may go without a byte before it counts as dead: three of the control plane's 15 s keepalives. */
export const SESSION_LIST_STREAM_STALL_MS = 45_000;
/** On coming back (from sleep, a locked screen or a hidden window), a stream quiet for longer than one keepalive is opened again. */
export const SESSION_LIST_STREAM_RETURN_QUIET_MS = 20_000;
const STALL_CHECK_MS = 5_000;
/** How long nobody may see the app before its stream closes. */
export const SESSION_LIST_AWAY_CLOSE_MS = 5 * 60_000;
/** How long a control plane without the stream is read on the timer before the stream is tried again. */
export const SESSION_LIST_STREAM_RETRY_MS = 30 * 60_000;
/**
 * A refused stream (429 when the control plane cannot take another) is opened
 * again no sooner than its Retry-After, up to this share of it later, so apps
 * refused together do not all come back together. Retry-After counts up to
 * SESSION_LIST_STREAM_RETRY_MS.
 */
export const SESSION_LIST_STREAM_RETRY_AFTER_JITTER = 0.2;
/** X-AO-List-Changes-In is honoured up to this many seconds; reading sooner than the list changes costs one read. */
export const SESSION_LIST_CHANGES_IN_MAX_SECONDS = 24 * 60 * 60;
/** The read for a change by time alone comes up to this much after it, so apps do not read together. */
export const SESSION_LIST_CHANGES_IN_JITTER_MS = 2_000;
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
	return jittered(seconds * 1000, random);
}

/** `ms` +-20%. */
function jittered(ms: number, random: () => number = Math.random): number {
	return Math.round(ms * (0.8 + Math.min(Math.max(random(), 0), 1) * 0.4));
}

export interface OrgSessionsTarget {
	baseUrl: string;
	orgId: string;
	/** Whose list it is: two people in one organization can see different sessions. */
	userId: string;
}

export interface OrgSessionsReader {
	/** Reads the list now. Resolves once the read is over, whether it worked or not. */
	read: () => Promise<unknown>;
}

export interface OrgSessionsFollower {
	/**
	 * Called after a read of the list. `changedBy` is the clock tick (see
	 * beginOrgSessionsRead) of the newest change the hub knows of: a version
	 * the stream sent, or a change by time alone that came due. A follower
	 * whose newest read began before it reads again; one that began after it
	 * already shows the change. `announced` is false while the control plane has
	 * no stream to announce changes: then every read of the list offers this,
	 * whether or not something changed.
	 */
	read: (changedBy: number, announced: boolean) => Promise<unknown>;
}

export interface OrgSessionsReadFacts {
	/** What beginOrgSessionsRead returned when the read started. */
	token: number;
	/** The control plane's X-AO-Poll-Interval in seconds, unclamped. */
	pollIntervalSeconds?: number;
	/** The control plane's X-AO-List-Changes-In: seconds until the list changes by time alone. */
	listChangesInSeconds?: number;
	/** Whether a listed session is starting or waking. */
	starting: boolean;
}

type Timer = ReturnType<typeof setTimeout>;

interface Stream {
	controller: AbortController;
	/** The clock when the control plane accepted the stream. */
	openedAt?: number;
	/** Date.now() of the last byte, a keepalive included, or of the accept. */
	activeAt: number;
	/** An event arrived: until then the stream keeps nothing current (a proxy may be holding it back). */
	received: boolean;
	watchdog?: ReturnType<typeof setInterval>;
	error?: CloudCpError;
}

/**
 * What is known of the control plane's stream for one list. It outlives the
 * hub, so a view that mounts later does not open a refused stream early.
 */
interface StreamHistory {
	/** Connects in a row that ended before an event arrived. */
	failures: number;
	/** Date.now() before which no stream is opened, set by every failure. */
	notBefore: number;
	/** The control plane last answered that it has no such stream. */
	missing: boolean;
}

interface Hub {
	key: string;
	target: OrgSessionsTarget;
	bridge?: CloudCpStreamBridge;
	presence: PresenceSource;
	stopPresence: () => void;
	readers: Set<OrgSessionsReader>;
	level: PresenceLevel;
	stream?: Stream;
	history: StreamHistory;
	reconnectTimer?: Timer;
	pollTimer?: Timer;
	/** The read that follows the stream's newest version once the gap since the last read has passed. */
	followTimer?: Timer;
	/** Fires when the newest read said the list changes by time alone (X-AO-List-Changes-In). */
	clockTimer?: Timer;
	awayTimer?: Timer;
	lingerTimer?: Timer;
	/** The newest version the stream sent, and the clock when it first came. */
	seenVersion?: string;
	seenAt: number;
	/** The newest version a successful read covered. */
	syncedVersion?: string;
	/** The stream sent a version no successful read has covered yet. */
	behind: boolean;
	/** The list changed by time alone since the newest successful read began, at clock tick clockDueAt. */
	clockDue: boolean;
	clockDueAt: number;
	reading: boolean;
	readAgain: boolean;
	/** Date.now() when the hub last started a read. */
	readStartedAt: number;
	/** The clock when the newest successful read finished. */
	notedAt: number;
}

interface LastRead {
	token: number;
	hintSeconds?: number;
	starting: boolean;
	/** Date.now() when the list it read changes by time alone, jitter included. */
	changesAt?: number;
}

// A logical clock orders reads against stream events exactly, where two
// Date.now() readings may be equal.
let clock = 0;
const tick = (): number => ++clock;
const hubs = new Map<string, Hub>();
const lastReads = new Map<string, LastRead>();
const histories = new Map<string, StreamHistory>();
/** By hub key: what is offered a read after each read of that list (followOrgSessions). */
const followers = new Map<string, Set<OrgSessionsFollower>>();

function hubKey(target: OrgSessionsTarget): string {
	return `${target.baseUrl.replace(/\/+$/, "")}|${target.orgId}|${target.userId}`;
}

function clear(timer: Timer | undefined): undefined {
	if (timer !== undefined) clearTimeout(timer);
	return undefined;
}

/** Whether the stream keeps the list current: it is up and has delivered an event. */
function streamOpen(hub: Hub): boolean {
	return hub.stream?.received === true;
}

/**
 * Offers every follower of the organization a read for the newest change,
 * made by clock tick `changedBy`. Offered only after a read of the list, so
 * the stream's changes reach followers at the list's pace: at most one read
 * per gap, none while away (a read of the list may still end then): coming back
 * reads the list, which offers the change again.
 */
function readFollowers(hub: Hub, changedBy: number, announced = true): void {
	if (hub.level === "away") return;
	for (const follower of [...(followers.get(hub.key) ?? [])]) void follower.read(changedBy, announced).catch(() => undefined);
}

/** How long until the next fallback read, at the level someone is present now. */
function fallbackPollMs(hub: Hub): number {
	const last = lastReads.get(hub.key);
	const slowed = (last?.hintSeconds ?? 0) > SESSION_LIST_POLL_DEFAULT_SECONDS;
	if (hub.history.missing && !slowed) return jittered(SESSION_LIST_NO_STREAM_POLL_MS);
	const ms = sessionListPollMs(last?.hintSeconds, last?.starting ?? false);
	return hub.level === "idle" ? Math.max(ms, SESSION_LIST_IDLE_POLL_MIN_MS) : ms;
}

/** Arms the fallback read while someone can see the app and the stream does not keep the list current. */
function schedulePoll(hub: Hub): void {
	hub.pollTimer = clear(hub.pollTimer);
	if (hub.level === "away" || hub.readers.size === 0 || (streamOpen(hub) && !hub.behind && !hub.clockDue)) return;
	hub.pollTimer = setTimeout(() => {
		hub.pollTimer = undefined;
		read(hub);
	}, fallbackPollMs(hub));
}

/**
 * Reads for the stream's newest version, or for a change by time alone: now
 * if the gap since the hub last started a read has passed, else when it has.
 * Changes that come meanwhile share that read, so the newest one is always
 * read, once.
 */
function follow(hub: Hub): void {
	hub.followTimer = clear(hub.followTimer);
	if (!(hub.behind || hub.clockDue) || hub.reading || hub.level === "away") return;
	const gap = hub.level === "idle" ? SESSION_LIST_IDLE_EVENT_READ_GAP_MS : SESSION_LIST_EVENT_READ_GAP_MS;
	const wait = hub.readStartedAt + gap - Date.now();
	if (wait <= 0) {
		read(hub);
		return;
	}
	hub.followTimer = setTimeout(() => {
		hub.followTimer = undefined;
		follow(hub);
	}, wait);
}

/**
 * Arms the read for the newest list's change by time alone, if it has one:
 * not while away (coming back reads the list anyway) or without a reader.
 */
function armClock(hub: Hub): void {
	hub.clockTimer = clear(hub.clockTimer);
	const at = lastReads.get(hub.key)?.changesAt;
	if (at === undefined || hub.level === "away" || hub.readers.size === 0) return;
	hub.clockTimer = setTimeout(() => {
		hub.clockTimer = undefined;
		if (hub.level === "away") return;
		// A read must start after this moment; one under way is followed by another.
		hub.clockDue = true;
		hub.clockDueAt = tick();
		follow(hub);
	}, Math.max(0, at - Date.now()));
}

/**
 * Reads the list through one reader, joining a read already under way. A read
 * that worked but started before the newest version came is followed by one
 * more after the gap; one that failed is retried on the fallback timer.
 */
function read(hub: Hub): void {
	if (hub.level === "away") return;
	if (hub.reading) {
		hub.readAgain = true;
		return;
	}
	const reader = hub.readers.values().next().value;
	if (!reader) return;
	hub.reading = true;
	hub.readAgain = false;
	hub.readStartedAt = Date.now();
	hub.pollTimer = clear(hub.pollTimer);
	hub.followTimer = clear(hub.followTimer);
	const since = tick();
	void reader.read().catch(() => undefined).then(() => {
		hub.reading = false;
		if (hub.readAgain) read(hub);
		else if ((hub.behind || hub.clockDue) && hub.notedAt > since) follow(hub);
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
		// A read that began after the stream opened again took in what changed
		// while it was down, before anyone knew it had: its followers have not.
		const moved = hub.syncedVersion !== undefined && version !== hub.syncedVersion;
		hub.syncedVersion = version;
		hub.behind = false;
		schedulePoll(hub);
		if (moved) readFollowers(hub, hub.seenAt);
		return;
	}
	hub.behind = true;
	// A read under way finishes first and is followed by one more if it started too early.
	follow(hub);
}

/** How long to wait before opening a stream the control plane refused with a Retry-After: that, plus jitter. */
function retryAfterDelayMs(retryAfterMs: number | undefined): number {
	if (retryAfterMs === undefined || !(retryAfterMs > 0)) return 0;
	const asked = Math.min(retryAfterMs, SESSION_LIST_STREAM_RETRY_MS);
	return Math.round(asked * (1 + Math.min(Math.max(Math.random(), 0), 1) * SESSION_LIST_STREAM_RETRY_AFTER_JITTER));
}

function connect(hub: Hub): void {
	hub.reconnectTimer = clear(hub.reconnectTimer);
	if (hub.stream || hub.level === "away" || hub.readers.size === 0) return;
	if (hub.pollTimer === undefined) schedulePoll(hub);
	// Never longer than the longest wait a failure sets, should the computer's clock be set back.
	const wait = Math.min(hub.history.notBefore - Date.now(), SESSION_LIST_STREAM_RETRY_MS * (1 + SESSION_LIST_STREAM_RETRY_AFTER_JITTER));
	if (wait > 0) {
		hub.reconnectTimer = setTimeout(() => connect(hub), wait);
		return;
	}
	const stream: Stream = { controller: new AbortController(), activeAt: Date.now(), received: false };
	hub.stream = stream;
	void subscribeOrgSessionEventsBridged({
		baseUrl: hub.target.baseUrl,
		orgId: hub.target.orgId,
		bridge: hub.bridge,
		signal: stream.controller.signal,
		onOpen: () => {
			if (hub.stream !== stream) return;
			stream.openedAt = tick();
			stream.activeAt = Date.now();
			hub.history.missing = false;
			// A connection dropped silently (sleep, network change), or held back by a proxy, never ends on its own.
			stream.watchdog = setInterval(() => {
				if (Date.now() - stream.activeAt >= SESSION_LIST_STREAM_STALL_MS) ended(hub, stream);
			}, STALL_CHECK_MS);
		},
		onActivity: () => {
			stream.activeAt = Date.now();
		},
		onEvent: (event) => {
			if (hub.stream === stream) onVersion(hub, stream, event.version);
		},
		onError: (error) => {
			stream.error = error;
		},
	}).then(() => ended(hub, stream));
}

/** The stream ended, was refused, or went silent: says when the next one may open, and opens it then. */
function ended(hub: Hub, stream: Stream): void {
	if (hub.stream !== stream) return;
	dropStream(hub);
	const { history } = hub;
	const status = stream.error?.status;
	const wasMissing = history.missing;
	let delay: number;
	if (status !== undefined && UNSUPPORTED_STATUSES.has(status)) {
		history.failures = 0;
		history.missing = true;
		delay = SESSION_LIST_STREAM_RETRY_MS;
	} else {
		// Refused for now: there is a stream to come back to. Without a
		// Retry-After it was this window's own limit, which says nothing of the control plane.
		if (status === 429 && stream.error?.retryAfterMs !== undefined) history.missing = false;
		history.failures = stream.received ? 1 : history.failures + 1;
		delay = Math.max(computeSseRetryDelayMs(history.failures), retryAfterDelayMs(stream.error?.retryAfterMs));
	}
	history.notBefore = Date.now() + delay;
	// Keep a timer already counting, unless its pace changed: reconnects may fail more often than it fires.
	if (hub.pollTimer === undefined || history.missing !== wasMissing) schedulePoll(hub);
	connect(hub);
}

/** Closes the stream, if one is open or opening, without counting it as a failure. */
function dropStream(hub: Hub): void {
	const stream = hub.stream;
	if (!stream) return;
	hub.stream = undefined;
	if (stream.watchdog !== undefined) clearInterval(stream.watchdog);
	stream.controller.abort();
}

function closeStream(hub: Hub): void {
	hub.reconnectTimer = clear(hub.reconnectTimer);
	dropStream(hub);
}

function onPresence(hub: Hub): void {
	const level = hub.presence.level();
	if (level === hub.level) return;
	const wasAway = hub.level === "away";
	hub.level = level;
	hub.awayTimer = clear(hub.awayTimer);
	if (level === "away") {
		hub.pollTimer = clear(hub.pollTimer);
		hub.followTimer = clear(hub.followTimer);
		hub.clockTimer = clear(hub.clockTimer);
		hub.awayTimer = setTimeout(() => {
			hub.awayTimer = undefined;
			closeStream(hub);
		}, SESSION_LIST_AWAY_CLOSE_MS);
		return;
	}
	if (hub.readers.size === 0) return;
	if (wasAway) {
		// The computer may have slept or changed networks meanwhile: a connection
		// that missed a keepalive is not trusted, and its replacement is no failure.
		if (hub.stream?.openedAt !== undefined && Date.now() - hub.stream.activeAt > SESSION_LIST_STREAM_RETURN_QUIET_MS) dropStream(hub);
		connect(hub);
		read(hub);
		return;
	}
	// Between active and idle the stream stays; the pending reads take the new pace.
	follow(hub);
	if (!hub.reading) schedulePoll(hub);
}

function historyOf(key: string): StreamHistory {
	let history = histories.get(key);
	if (!history) {
		history = { failures: 0, notBefore: 0, missing: false };
		histories.set(key, history);
	}
	return history;
}

function teardown(hub: Hub): void {
	closeStream(hub);
	hub.pollTimer = clear(hub.pollTimer);
	hub.followTimer = clear(hub.followTimer);
	hub.clockTimer = clear(hub.clockTimer);
	hub.awayTimer = clear(hub.awayTimer);
	hub.lingerTimer = clear(hub.lingerTimer);
	hub.stopPresence();
	if (hubs.get(hub.key) === hub) hubs.delete(hub.key);
}

/**
 * Keeps an organization's session list current while a reader is subscribed:
 * reads it when the stream says it changed (at most once per gap), or on the
 * fallback timer while the stream is down. Every reader of the organization
 * shares one stream and one timer, and one read runs at a time. Returns the
 * unsubscribe.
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
			level: presence.level(),
			history: historyOf(key),
			seenAt: 0,
			behind: false,
			clockDue: false,
			clockDueAt: 0,
			reading: false,
			readAgain: false,
			readStartedAt: Number.NEGATIVE_INFINITY,
			notedAt: 0,
		};
		created.stopPresence = presence.subscribe(() => onPresence(created));
		hubs.set(key, created);
		hub = created;
	}
	const current = hub;
	current.lingerTimer = clear(current.lingerTimer);
	const unread = current.readers.size === 0;
	current.readers.add(reader);
	connect(current);
	// A change that came after the last view closed had nobody to read it.
	if (unread) follow(current);
	// A change by time alone an earlier read named, if it is still ahead.
	if (current.clockTimer === undefined && (lastReads.get(key)?.changesAt ?? 0) > Date.now()) armClock(current);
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

/**
 * Call when a read of the list starts, whoever starts it, and pass the result
 * to noteOrgSessionsRead; a follower calls it when its own read starts, to
 * compare with the tick its read() is given.
 */
export function beginOrgSessionsRead(): number {
	return tick();
}

/**
 * Records a successful read of the list: what it covered, the poll hint,
 * whether a session is starting, and when the list changes by time alone.
 * The newest read replaces the time an older one named; one without it
 * cancels it.
 */
export function noteOrgSessionsRead(target: OrgSessionsTarget, facts: OrgSessionsReadFacts): void {
	const key = hubKey(target);
	const previous = lastReads.get(key);
	const newest = previous === undefined || facts.token >= previous.token;
	if (newest) {
		const seconds = facts.listChangesInSeconds;
		const changesAt = seconds === undefined
			? undefined
			: Date.now() + Math.min(seconds, SESSION_LIST_CHANGES_IN_MAX_SECONDS) * 1000 + Math.round(Math.random() * SESSION_LIST_CHANGES_IN_JITTER_MS);
		lastReads.set(key, { token: facts.token, hintSeconds: facts.pollIntervalSeconds, starting: facts.starting, changesAt });
	}
	const hub = hubs.get(key);
	if (!hub) return;
	hub.notedAt = tick();
	if (hub.seenVersion !== undefined && facts.token > hub.seenAt) {
		hub.syncedVersion = hub.seenVersion;
		hub.behind = false;
		hub.followTimer = clear(hub.followTimer);
	}
	if (hub.clockDue && facts.token > hub.clockDueAt) hub.clockDue = false;
	if (newest) armClock(hub);
	// The fallback timer counts from the newest read, whoever made it.
	if (!hub.reading) schedulePoll(hub);
	// Without a stream nothing says what changed: what follows the list is read with it, as it was before there was one.
	if (hub.history.missing) {
		readFollowers(hub, facts.token, false);
		return;
	}
	// A follower read that starts now shows every change seen so far, even one
	// that came after this read of the list began: while the list changes every
	// second, no read of it catches up with the newest version.
	const changedBy = Math.max(hub.seenAt, hub.clockDueAt);
	if (changedBy > 0) readFollowers(hub, changedBy);
}

/**
 * After each read of the organization's session list, offers `follower` a
 * read for the newest change the stream announced (or one by time alone):
 * data those changes reach (one session's own read, an orchestrator's
 * children) is then as current as the list, read at the list's pace. A
 * follower opens no stream and is offered reads only while a view of the list
 * keeps the organization's; its own timer is the fallback. Returns the
 * unfollow.
 */
export function followOrgSessions(target: OrgSessionsTarget, follower: OrgSessionsFollower): () => void {
	const key = hubKey(target);
	let set = followers.get(key);
	if (!set) {
		set = new Set();
		followers.set(key, set);
	}
	const current = set;
	current.add(follower);
	return () => {
		current.delete(follower);
		if (current.size === 0 && followers.get(key) === current) followers.delete(key);
	};
}

/** Whether the organization's session list stream is up and delivering, so the cached list is current. */
export function orgSessionsStreamOpen(target: OrgSessionsTarget): boolean {
	const hub = hubs.get(hubKey(target));
	return hub !== undefined && streamOpen(hub);
}

/** Closes every stream and forgets every hub and read. For tests. */
export function resetOrgSessionsHubsForTests(): void {
	for (const hub of [...hubs.values()]) teardown(hub);
	lastReads.clear();
	histories.clear();
	followers.clear();
}
