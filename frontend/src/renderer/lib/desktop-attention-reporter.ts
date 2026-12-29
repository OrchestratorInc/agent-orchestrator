import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { Attention } from "../../shared/attention";

/**
 * Tells every daemon this desktop is connected to (this computer's and each
 * remote host) whether the person is at this computer, and whether they are
 * using the app, so each holds back phone pushes the desktop already shows them.
 *
 * The daemon keeps a lease for ATTENTION_TTL_SECONDS. While the person is there,
 * it is renewed every ATTENTION_HEARTBEAT_MS; when they leave, every daemon is
 * told at once. If the app quits or loses the connection without
 * saying so, the lease runs out on its own.
 *
 * Each report also says which of that daemon's notifications this desktop
 * shows, following its notification settings, so a daemon holds back only
 * those: one muted here still reaches the phone.
 */

/** How often a lease is renewed. */
export const ATTENTION_HEARTBEAT_MS = 30_000;
/** How long a lease lasts without renewal; long enough to survive one missed heartbeat. */
export const ATTENTION_TTL_SECONDS = 75;

/**
 * How long one report or forget may take. Requests to a daemon go one at a
 * time, so one that is never answered would hold up every later one; well
 * under the lease, so a stall cannot outlast it.
 */
export const ATTENTION_REQUEST_TIMEOUT_MS = 10_000;

/** Statuses from a daemon too old to have the attention route, or one that refuses this connection's credential for it. */
const UNSUPPORTED_STATUSES = new Set([403, 404, 405, 501]);

/** Which of a daemon's notifications this desktop shows. */
export type AttentionNotifications = {
	/** False when it shows none: notifications are off, or this daemon's machine is muted. */
	enabled: boolean;
	/** Kinds it does not show. */
	mutedKinds: string[];
};

export type AttentionReport = {
	/** Using Orchestrator itself. An older daemon knows only this. */
	attended: boolean;
	atComputer: boolean;
	ttlSeconds: number;
	/** Omitted when the desktop shows every notification. */
	notifications?: AttentionNotifications;
};

export type AttentionTarget = {
	/** Changes when the target is a different daemon or address, so it is told afresh. */
	key: string;
	/** What this desktop shows of the daemon's notifications now; undefined when it shows every one. */
	notifications?: () => AttentionNotifications | undefined;
	/** Sends the report; resolves with the HTTP status, or undefined when no response came. */
	report: (body: AttentionReport) => Promise<number | undefined>;
	/** Ends this desktop's lease, best effort. */
	forget: () => Promise<unknown>;
};

export type AttentionReporterDeps = {
	getAttention: () => Promise<Attention>;
	onAttentionChange: (listener: (attention: Attention) => void) => () => void;
	targets: () => AttentionTarget[];
	onTargetsChange: (listener: () => void) => () => void;
	/** Called when what the desktop shows changes, such as a kind muted in Settings. */
	onNotificationsChange?: (listener: () => void) => () => void;
	setInterval?: (callback: () => void, ms: number) => unknown;
	clearInterval?: (handle: unknown) => void;
};

/**
 * Runs one request with a signal that aborts it after `ms`, and settles by
 * then whether or not the request honours the signal.
 */
export async function withAttentionDeadline<T>(
	send: (signal: AbortSignal) => Promise<T>,
	ms = ATTENTION_REQUEST_TIMEOUT_MS,
): Promise<T> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			// No reason: an AbortError is not reported as a failed request.
			controller.abort();
			reject(new AoError("ATTENTION_REQUEST_TIMEOUT", "attention request timed out"));
		}, ms);
	});
	try {
		return await Promise.race([send(controller.signal), expired]);
	} finally {
		clearTimeout(timer);
	}
}

/** Starts reporting; returns a function that stops and ends every lease. */
export function startAttentionReporter(deps: AttentionReporterDeps): () => void {
	let attention: Attention = "away";
	let heardChange = false;
	let stopped = false;
	// Daemons that answered as too old. Skipped until they reconnect, so an old
	// remote host is not sent (and does not report) a failed request every heartbeat.
	const unsupported = new Set<string>();
	// Each connection to a daemon is one generation of its key. A key that goes
	// away and comes back is a new connection: answers from the old one must not
	// mark it unsupported, and its requests must not wait behind the old ones.
	const generations = new Map<string, number>();
	// The last request queued for each key's current connection. Requests to one
	// daemon go out one at a time, in order, so a late "attended" can never land
	// after the "not attended" that followed it and revive the lease.
	const tails = new Map<string, Promise<void>>();
	let known = new Set(deps.targets().map((target) => target.key));

	const enqueue = (key: string, send: (generation: number) => Promise<void>) => {
		const generation = generations.get(key) ?? 0;
		const next = (tails.get(key) ?? Promise.resolve()).then(() => send(generation)).catch(() => undefined);
		tails.set(key, next);
	};
	const reportTo = (target: AttentionTarget) => {
		if (stopped || unsupported.has(target.key)) return;
		// The body is fixed now, in the order the changes happened.
		const notifications = target.notifications?.();
		const body: AttentionReport = { attended: attention === "app", atComputer: attention !== "away", ttlSeconds: ATTENTION_TTL_SECONDS, ...(notifications ? { notifications } : {}) };
		enqueue(target.key, async (generation) => {
			const status = await target.report(body);
			const current = (generations.get(target.key) ?? 0) === generation;
			if (current && status !== undefined && UNSUPPORTED_STATUSES.has(status)) unsupported.add(target.key);
		});
	};
	const reportToAll = () => {
		for (const target of deps.targets()) reportTo(target);
	};
	const setAttention = (next: Attention) => {
		if (next === attention) return;
		attention = next;
		reportToAll();
	};

	const offChange = deps.onAttentionChange((next) => {
		heardChange = true;
		setAttention(next);
	});
	void deps.getAttention().then(
		(initial) => {
			// A change event is newer than this answer.
			if (!heardChange) setAttention(initial);
		},
		() => undefined,
	);

	const offTargets = deps.onTargetsChange(() => {
		const targets = deps.targets();
		const next = new Set(targets.map((target) => target.key));
		for (const key of known) {
			if (next.has(key)) continue;
			// Gone: whatever comes back under this key is a new connection.
			unsupported.delete(key);
			tails.delete(key);
			generations.set(key, (generations.get(key) ?? 0) + 1);
		}
		// A daemon newly connected learns at once; one that was reported to
		// before is renewed on the next heartbeat.
		if (attention !== "away") for (const target of targets) if (!known.has(target.key)) reportTo(target);
		known = next;
	});

	// A daemon holding this desktop's lease learns at once, so a kind just muted
	// here reaches the phone from the next notification.
	const offNotifications = deps.onNotificationsChange?.(() => {
		if (attention !== "away") reportToAll();
	});

	const startTimer = deps.setInterval ?? ((callback, ms) => setInterval(callback, ms));
	const stopTimer = deps.clearInterval ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
	const timer = startTimer(() => {
		if (attention !== "away") reportToAll();
	}, ATTENTION_HEARTBEAT_MS);

	return () => {
		if (stopped) return;
		stopTimer(timer);
		offChange();
		offTargets();
		offNotifications?.();
		if (attention !== "away") {
			// Queued behind any report still in flight, so the lease ends last.
			for (const target of deps.targets()) {
				if (!unsupported.has(target.key)) enqueue(target.key, async () => void (await target.forget()));
			}
		}
		stopped = true;
	};
}
