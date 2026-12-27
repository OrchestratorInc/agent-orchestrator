// How often the app reads AO Cloud's control plane on a timer, by presence
// (lib/app-presence): never while nobody can see the app (away), at most every
// 2 minutes while it is shown but nobody touched the computer (idle), and at
// most every 30 seconds while someone uses it, unless they are waiting on
// something they started (a checkout, a connection being prepared). Each wait
// is the interval +-20%, never under the floor, so apps that came back at the
// same moment drift apart. Coming back (from away, or from idle to active)
// reads what is due at once, and what changed while nobody was there.
// One read goes on while away, at the idle pace: what desktop alerts come from
// while their stream is refused (whileAway).
//
// A query paces its refetchInterval with cloudPoll(); a timer that reads the
// control plane shares a ticker (useCloudTicker). A lease or heartbeat keeps
// its own time while the app is shown (cloudPoll's lease option, or a timer
// that skips its beat while cloudReadsPaused()).
// cloud-poll-interval-guard.test.ts holds every cloud poller to this.

import { useEffect, useRef } from "react";
import { appPresence, type PresenceLevel, type PresenceSource } from "./app-presence";

/** While someone uses the app, no timed read comes sooner than this unless they wait on something they started. */
export const CLOUD_POLL_MIN_MS = 30_000;
/** While the app is shown but nobody touched the computer for 10 minutes, no timed read comes sooner than this. */
export const CLOUD_POLL_IDLE_MIN_MS = 120_000;
/** Each wait is the interval times a factor in [1 - this, 1 + this], then raised to the floor. */
export const CLOUD_POLL_JITTER = 0.2;

export interface CloudPollOptions {
	/**
	 * The person started something and waits for it (a checkout, a connection
	 * being prepared), so while they use the app the interval may be shorter
	 * than CLOUD_POLL_MIN_MS. Idle and away still apply.
	 */
	userDriven?: boolean;
	/**
	 * It renews something that lapses (an access grant) shortly before it does,
	 * so it keeps its own time, without floor or jitter, while the app is shown.
	 * Away still applies: coming back renews what lapsed.
	 */
	lease?: boolean;
	/**
	 * Someone has to hear of what it reads while nobody can see the app (a
	 * desktop alert), so it goes on while away, at the idle pace.
	 */
	whileAway?: boolean;
}

/** An interval in milliseconds; anything but a positive finite number means no timed read. */
export type CloudPollBase = number | false | null | undefined;

/**
 * Milliseconds until the next timed read, or undefined for none: none while
 * away, unless it goes on then (whileAway); a lease's own interval; otherwise
 * the interval raised to the level's floor, times a factor in [0.8, 1.2] from
 * `unit` in [0, 1], and never under the floor.
 */
export function cloudPollMs(level: PresenceLevel, base: CloudPollBase, options: CloudPollOptions = {}, unit = 0.5): number | undefined {
	if ((level === "away" && !options.whileAway) || typeof base !== "number" || !Number.isFinite(base) || base <= 0) return undefined;
	if (options.lease) return base;
	const floor = level !== "active" ? CLOUD_POLL_IDLE_MIN_MS : options.userDriven ? 0 : CLOUD_POLL_MIN_MS;
	return Math.max(jitteredMs(Math.max(base, floor), unit), floor);
}

/** `ms` times a factor in [0.8, 1.2] from `unit` in [0, 1]: a wait apps that started together do not share. */
export function jitteredMs(ms: number, unit: number = Math.random()): number {
	return Math.round(ms * (1 - CLOUD_POLL_JITTER + 2 * CLOUD_POLL_JITTER * Math.min(Math.max(unit, 0), 1)));
}

/** What pacing reads from, and does with, a TanStack query. */
export interface PacedQuery {
	readonly queryHash: string;
	readonly state: { readonly dataUpdatedAt: number; readonly errorUpdatedAt: number; readonly isInvalidated: boolean; readonly status: string; readonly fetchStatus: string; readonly data: unknown; readonly dataUpdateCount: number };
	readonly observers: ReadonlyArray<{ readonly options: unknown; setOptions(options: unknown): void }>;
	isActive(): boolean;
	invalidate(): void;
	fetch(options?: undefined, fetchOptions?: { cancelRefetch?: boolean }): Promise<unknown>;
}

export interface CloudPacer {
	/** A query's refetchInterval: `refetchInterval: (query) => cloudPoll(query, 60_000)`. */
	poll(query: PacedQuery, base: CloudPollBase, options?: CloudPollOptions): number | false;
	/** Runs every subscriber of `key` together on one paced timer. Returns the unsubscribe. */
	subscribeTicker(key: string, baseMs: number, run: () => void, options?: CloudPollOptions): () => void;
	/** Whether nobody can see the app, so a lease or heartbeat skips its beat. */
	readsPaused(): boolean;
	/** Keeps for the return that what `query` reads changed while nobody could see the app. */
	readOnReturn(query: PacedQuery): void;
}

/** A change heard while nobody could see the app. */
interface AwayChange {
	/**
	 * How often the query had been read when the change came: one success more
	 * is a read from after it. Unset while a read from before it may still end.
	 */
	successes: number | undefined;
	/** Whether its read on return is under way. */
	reading: boolean;
}

type Timer = ReturnType<typeof setTimeout>;

/** How many paced queries are remembered before those nothing observes are let go. */
const SWEEP_AT = 32;

interface Ticker {
	baseMs: number;
	options: CloudPollOptions;
	runs: Set<() => void>;
	/** Date.now() of the last tick, or of the first subscribe. */
	lastAt: number;
	timer?: Timer;
}

/** A number in [0, 1) from a string (FNV-1a). */
function unitOf(text: string): number {
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index++) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0) / 2 ** 32;
}

function lastReadAt(query: PacedQuery): number {
	return Math.max(query.state.dataUpdatedAt, query.state.errorUpdatedAt);
}

export function createCloudPacer({ presence = appPresence, random = Math.random }: { presence?: PresenceSource; random?: () => number } = {}): CloudPacer {
	// Apps differ here, so two apps whose reads finished at the same moment still wait differently.
	const salt = String(random());
	// Every query some view asked a pace for, even if that view does not poll it:
	// another view of the same query may, and each computes its own timer.
	const paced = new Set<PacedQuery>();
	/** While a query's views compute their timers again (onPresence), the wait of each that polls it. */
	let asked: { query: PacedQuery; waits: number[] } | undefined;
	/** What changed while away (readOnReturn), kept until a read that began after the change succeeds. */
	const changed = new Map<PacedQuery, AwayChange>();
	const tickers = new Map<string, Ticker>();
	let seen: PresenceLevel | undefined;

	/** Whether what is due should be read now, moving from `previous` to `next`. */
	const cameBack = (previous: PresenceLevel, next: PresenceLevel): boolean =>
		next !== "away" && (previous === "away" || (previous === "idle" && next === "active"));

	const arm = (ticker: Ticker): void => {
		if (ticker.timer !== undefined) clearTimeout(ticker.timer);
		ticker.timer = undefined;
		const ms = cloudPollMs(presence.level(), ticker.baseMs, ticker.options, random());
		if (ms === undefined) return;
		ticker.timer = setTimeout(() => tick(ticker), Math.max(0, ticker.lastAt + ms - Date.now()));
	};

	const tick = (ticker: Ticker): void => {
		ticker.timer = undefined;
		ticker.lastAt = Date.now();
		for (const run of [...ticker.runs]) {
			try {
				run();
			} catch (error) {
				// One subscriber's failure must not stop the others, nor stay unseen.
				setTimeout(() => {
					throw error;
				});
			}
		}
		if (ticker.runs.size > 0) arm(ticker);
	};

	/** Reads a query for a change it was not read for yet, whatever its age, backoff or pace. */
	const readChanged = async (query: PacedQuery, change: AwayChange): Promise<void> => {
		if (change.reading) return;
		change.reading = true;
		const read = (cancelRefetch: boolean) => query.fetch(undefined, { cancelRefetch }).catch(() => undefined);
		const covered = () => change.successes !== undefined && query.state.dataUpdateCount > change.successes;
		// TanStack only joins a first read, which has no data yet: the change is read after it.
		if (change.successes === undefined && query.state.fetchStatus !== "idle" && query.state.data === undefined) await read(false);
		if (!covered() && changed.get(query) === change && presence.level() !== "away") {
			const replace = change.successes === undefined;
			change.successes ??= query.state.dataUpdateCount;
			await read(replace);
		}
		change.reading = false;
		if (covered() && changed.get(query) === change) changed.delete(query);
	};

	const onPresence = (): void => {
		const next = presence.level();
		const previous = seen ?? next;
		seen = next;
		if (next === previous) return;
		const back = cameBack(previous, next);
		const now = Date.now();
		if (back) {
			for (const [query, change] of [...changed]) {
				if (query.isActive()) {
					void readChanged(query, change);
				} else {
					// Nothing shows it now: the next view that does reads it.
					changed.delete(query);
					query.invalidate();
				}
			}
		}
		for (const query of [...paced]) {
			if (query.observers.length === 0) {
				paced.delete(query);
				continue;
			}
			// Each observer computes its timer again for the new level; this starts no read.
			const waits: number[] = [];
			asked = { query, waits };
			try {
				for (const observer of [...query.observers]) observer.setOptions(observer.options);
			} finally {
				asked = undefined;
			}
			// Marked as changed while away, it is read whatever its age. A failed read sets the same mark, and keeps its backoff.
			const marked = query.state.isInvalidated && query.state.status !== "error";
			if (back && !changed.has(query) && waits.length > 0 && query.isActive() && (marked || now - lastReadAt(query) >= Math.min(...waits))) void query.fetch().catch(() => undefined);
		}
		for (const ticker of tickers.values()) {
			const due = cloudPollMs(next, ticker.baseMs, ticker.options);
			if (back && due !== undefined && now - ticker.lastAt >= due) tick(ticker);
			else arm(ticker);
		}
	};

	const listen = (): void => {
		if (seen !== undefined) return;
		seen = presence.level();
		// For the app's lifetime: every paced query and ticker follows it.
		presence.subscribe(onPresence);
		seen = presence.level();
	};

	return {
		poll(query, base, options = {}) {
			listen();
			// A query nothing observes any more is let go, so the cache can drop it.
			if (paced.size >= SWEEP_AT) for (const known of [...paced]) if (known.observers.length === 0) paced.delete(known);
			paced.add(query);
			// The same until the query is read again, so the observers' re-arming while a read runs keeps the wait.
			const unit = unitOf(`${salt}|${query.queryHash}|${query.state.dataUpdatedAt}|${query.state.errorUpdatedAt}`);
			const wait = cloudPollMs(presence.level(), base, options, unit);
			if (wait !== undefined && asked?.query === query) asked.waits.push(wait);
			return wait ?? false;
		},
		subscribeTicker(key, baseMs, run, options = {}) {
			listen();
			let ticker = tickers.get(key);
			if (!ticker) {
				ticker = { baseMs, options, runs: new Set(), lastAt: Date.now() };
				tickers.set(key, ticker);
				arm(ticker);
			}
			const current = ticker;
			current.runs.add(run);
			return () => {
				if (!current.runs.delete(run) || current.runs.size > 0) return;
				if (current.timer !== undefined) clearTimeout(current.timer);
				if (tickers.get(key) === current) tickers.delete(key);
			};
		},
		readsPaused() {
			listen();
			return presence.level() === "away";
		},
		readOnReturn(query) {
			listen();
			changed.set(query, { successes: query.state.fetchStatus === "idle" ? query.state.dataUpdateCount : undefined, reading: false });
		},
	};
}

const pacer = createCloudPacer();

/**
 * The refetchInterval of a query that reads the control plane:
 * `refetchInterval: (query) => cloudPoll(query, 60_000)`. `base` may depend on
 * the query; false (or undefined) means no timed read.
 */
export function cloudPoll(query: PacedQuery, base: CloudPollBase, options?: CloudPollOptions): number | false {
	return pacer.poll(query, base, options);
}

/** Whether nobody can see the app: a lease or heartbeat that writes to the control plane skips its beat. */
export function cloudReadsPaused(): boolean {
	return pacer.readsPaused();
}

/**
 * For a change heard while cloudReadsPaused(): reads the query once when
 * someone is back, whatever its age, a failure or a stopped poll.
 */
export function cloudReadOnReturn(query: PacedQuery): void {
	pacer.readOnReturn(query);
}

/** Runs every subscriber of `key` together on one paced timer. Returns the unsubscribe. */
export function subscribeCloudTicker(key: string, baseMs: number, run: () => void, options?: CloudPollOptions): () => void {
	return pacer.subscribeTicker(key, baseMs, run, options);
}

/**
 * Calls `run` on a paced timer while `key` is set. Hooks that pass the same key
 * share one timer: every one of them runs on each tick, so a read they share
 * (see useRemoteHosts) happens once.
 */
export function useCloudTicker(key: string | undefined, baseMs: number, run: () => void, options: CloudPollOptions = {}): void {
	const latest = useRef(run);
	latest.current = run;
	const userDriven = options.userDriven ?? false;
	const lease = options.lease ?? false;
	useEffect(() => {
		if (key === undefined) return;
		return subscribeCloudTicker(key, baseMs, () => latest.current(), { userDriven, lease });
	}, [baseMs, key, lease, userDriven]);
}
