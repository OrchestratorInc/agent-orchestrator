import type { BrowserDialog, BrowserDownload, BrowserFrame, BrowserTransport, BrowserViewState, NoticeOptions } from "./browserTransport";

/** How often a host sends its heartbeat: the daemon's `/browser/live` message, Cloud's pong. */
export const HEARTBEAT_INTERVAL_MS = 2_000;
/** Heartbeats a host may miss before its stream counts as gone: a slow frame or a busy JS thread costs one or two. */
export const MISSED_HEARTBEATS_LIMIT = 3;
/** No message for this long, from a host that sends a heartbeat, means the stream is gone. */
export const SILENCE_LIMIT_MS = HEARTBEAT_INTERVAL_MS * MISSED_HEARTBEATS_LIMIT;
/** A stream open this long has proved itself: the backoff starts over, even without a frame yet. */
export const STABLE_OPEN_MS = 5_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 15_000;
// A failed transport may still be asking why (the local probe gives up after
// 5 s); it is closed after this, so its own listeners don't outlive it.
const RETIRE_AFTER_MS = 6_000;

/** Wait before reconnect attempt `failures` (0-based): 1 s, doubling, capped at 15 s. */
export function reconnectDelayMs(failures: number): number {
	return Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, failures), MAX_RETRY_MS);
}

/**
 * How long a stream its transport holds (holdsInBackground) stays open in the
 * background: a system picker sends the app there while the page's file
 * chooser waits, and the host keeps the chooser for that connection.
 */
export const BACKGROUND_HOLD_MAX_MS = 5 * 60_000;

export type SupervisedStatus = "connecting" | "open" | "reconnecting" | "error";

export type SupervisorEvents = {
	onStatus(status: SupervisedStatus, message?: string): void;
	onState(state: BrowserViewState): void;
	onFrame(frame: BrowserFrame): void;
	onDialog?(dialog: BrowserDialog): void;
	onDialogClosed?(): void;
	onDownload?(download: BrowserDownload): void;
	/** For the person, from any of this supervisor's streams, the replaced ones included. */
	onNotice?(text: string, options?: NoticeOptions): void;
	/** The host stopped the stream for good; `reason` says why when it isn't "sharing is off". */
	onDisabled?(reason?: string): void;
	/** Whether the last frame on screen may be out of date: the stream went quiet or is reconnecting. */
	onStale(stale: boolean): void;
};

export type SupervisorDeps = {
	/** A new transport for every (re)connect. */
	create(): BrowserTransport;
	/** React Native AppState changes: "active", "background", "inactive". */
	subscribeAppState?(listener: (state: string) => void): () => void;
	/** The app state now. A pane mounted while the app goes to the background must not connect. */
	currentAppState?(): string;
	/** Whether the phone has a network, on every change. */
	subscribeNetwork?(listener: (connected: boolean) => void): () => void;
	/**
	 * Whether "sharing is off" from this stream ends it for good (the default).
	 * False when the stream runs through another of the host's addresses than
	 * the one it last opened on: that address may not serve the browser, so its
	 * answer is a failure to retry, not the host's choice.
	 */
	disabledIsFinal?: boolean;
	/** The stream was open before (on another address): failures read as reconnecting. */
	resumed?: boolean;
	/**
	 * False for an attempt the person started by hand after the host stopped
	 * the stream: until it opens, a failure waits for them (no timer, no
	 * network retry) rather than retrying on its own.
	 */
	retryBeforeOpen?: boolean;
};

/**
 * Keeps one browser stream alive while the app is in front, and none while
 * it isn't. It reconnects with backoff after a failure, at once when the
 * network comes back or the app returns, and treats a heartbeat host's
 * silence as a failure. In the background it closes the stream and leaves no
 * timer running, so neither the desktop nor a Cloud sandbox is kept awake.
 */
export class BrowserStreamSupervisor {
	private transport: BrowserTransport | null = null;
	private generation = 0;
	private failures = 0;
	private retry: ReturnType<typeof setTimeout> | null = null;
	private watchdog: ReturnType<typeof setInterval> | null = null;
	private stable: ReturnType<typeof setTimeout> | null = null;
	private lastAlive = 0;
	private heartbeat = false;
	private healthy = false;
	private stale = false;
	private everOpen = false;
	// This supervisor's own stream opened: its address is now where the stream
	// lives, so a "sharing is off" from it is the host's answer.
	private openedHere = false;
	private running = false;
	// The connection now running has already failed: its error and the close
	// that follows count once.
	private failed = false;
	private away = false;
	// Away, but the stream is kept for its transport (holdsInBackground) until
	// the hold ends or BACKGROUND_HOLD_MAX_MS passes.
	private holding: ReturnType<typeof setTimeout> | null = null;
	private offline = false;
	private disabled = false;
	private unsubscribes: Array<() => void> = [];
	private retired = new Map<BrowserTransport, ReturnType<typeof setTimeout>>();

	constructor(private readonly deps: SupervisorDeps, private readonly events: SupervisorEvents) {
		this.everOpen = deps.resumed === true;
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		const app = this.deps.subscribeAppState?.((state) => {
			if (state === "background") this.goAway();
			else if (state === "active" && this.away) this.comeBack();
		});
		const net = this.deps.subscribeNetwork?.((connected) => {
			const wasOffline = this.offline;
			this.offline = !connected;
			// Only coming back online is a reason to dial now: any other network
			// event would cut a handshake in flight. The backoff keeps its place.
			if (!connected || !wasOffline || this.away || this.disabled || this.waitsForPerson()) return;
			if (this.transport && !this.failed) return;
			this.connect();
		});
		this.unsubscribes = [app, net].filter((fn): fn is () => void => Boolean(fn));
		// A background event before the listener above existed would be missed.
		if (this.deps.currentAppState?.() === "background") {
			this.away = true;
			return;
		}
		this.connect();
	}

	stop(): void {
		this.running = false;
		this.clearHold();
		for (const unsubscribe of this.unsubscribes) unsubscribe();
		this.unsubscribes = [];
		this.drop();
		this.closeRetired();
	}

	private retire(transport: BrowserTransport): void {
		this.transport = null;
		this.retired.set(transport, setTimeout(() => {
			this.retired.delete(transport);
			transport.close();
		}, RETIRE_AFTER_MS));
	}

	private closeRetired(): void {
		for (const [transport, timer] of this.retired) {
			clearTimeout(timer);
			transport.close();
		}
		this.retired.clear();
	}

	/** The stream running now, if any: commands go to it. */
	get current(): BrowserTransport | null {
		return this.transport;
	}

	/** Reconnect at once, as the person's "Check again" does. */
	reconnectNow(): void {
		if (!this.running || this.disabled || this.away) return;
		this.failures = 0;
		this.connect();
	}

	private goAway(): void {
		this.away = true;
		if (this.transport && !this.failed && this.transport.holdsInBackground?.()) {
			this.holding ??= setTimeout(() => this.leave(), BACKGROUND_HOLD_MAX_MS);
			return;
		}
		this.leave();
	}

	// Away for good: no stream, no timer.
	private leave(): void {
		this.clearHold();
		if (!this.away) return;
		this.drop();
		this.closeRetired();
	}

	private clearHold(): void {
		if (this.holding) clearTimeout(this.holding);
		this.holding = null;
	}

	private comeBack(): void {
		this.away = false;
		// A stream held through the trip is still the one to use: it carries
		// what the page's file chooser waits for.
		const held = this.holding !== null;
		this.clearHold();
		if (held && this.transport && !this.failed) return;
		this.reconnectNow();
	}

	private drop(): void {
		this.generation++;
		this.clearRetry();
		this.stopWatchdog();
		this.clearStableTimer();
		this.healthy = false;
		const transport = this.transport;
		this.transport = null;
		transport?.close();
	}

	private connect(): void {
		// A transport that already failed has a dead socket. It is let go, not
		// closed: the local one may still be asking the daemon why it failed.
		if (this.failed && this.transport) this.retire(this.transport);
		this.drop();
		if (!this.running || this.disabled || this.away) return;
		const generation = this.generation;
		const live = () => generation === this.generation;
		this.heartbeat = false;
		this.failed = false;
		this.lastAlive = Date.now();
		const transport = this.deps.create();
		this.transport = transport;
		this.events.onStatus(this.everOpen ? "reconnecting" : "connecting");
		transport.connect({
			onStatus: (status, message) => {
				if (!live()) return;
				if (status === "open") {
					this.everOpen = true;
					this.openedHere = true;
					this.lastAlive = Date.now();
					this.startWatchdog();
					this.startStableTimer();
					this.events.onStatus("open", message);
				} else if (status === "error" || status === "closed") {
					this.fail(message);
				}
			},
			onState: (state) => { if (live()) { this.markAlive(false); this.events.onState(state); } },
			onFrame: (frame) => {
				if (!live()) return;
				// A frame, not just a heartbeat, proves the failed stream is back:
				// a retry now would replace a working stream.
				if (this.failed) this.recover();
				// A real frame proves the stream works: the backoff starts over.
				this.failures = 0;
				this.markAlive(false);
				this.events.onFrame(frame);
			},
			onDialog: (dialog) => { if (live()) this.events.onDialog?.(dialog); },
			onDialogClosed: () => { if (live()) this.events.onDialogClosed?.(); },
			onDownload: (download) => { if (live()) this.events.onDownload?.(download); },
			// Not gated on live(): a replaced stream's upload can still fail the person.
			onNotice: (text, options) => { if (this.running) this.events.onNotice?.(text, options); },
			// Held through a trip to the background: that can end now.
			onHoldEnded: () => { if (live() && this.away && this.holding) this.leave(); },
			// Sharing being off is the host's answer, not one socket's: it counts
			// even from a connection a retry has replaced.
			onDisabled: (reason) => {
				if (!this.running || this.away || this.disabled) return;
				if (this.deps.disabledIsFinal === false && !this.openedHere) {
					this.fail("Reconnecting to this machine…");
					return;
				}
				this.disabled = true;
				this.drop();
				this.closeRetired();
				this.events.onDisabled?.(reason);
			},
			onAlive: ({ heartbeat }) => { if (live()) this.markAlive(heartbeat); },
		});
	}

	private recover(): void {
		this.failed = false;
		this.clearRetry();
		this.startWatchdog();
		this.events.onStatus("open");
	}

	private markAlive(heartbeat: boolean): void {
		this.lastAlive = Date.now();
		if (heartbeat) this.heartbeat = true;
		// Any message proves the socket is up, not that the stream works: a host
		// that answers and then sends a fatal error must not reset the backoff.
		this.healthy = true;
		this.setStale(false);
	}

	/**
	 * The connection failed. A transport that errored is kept until the retry
	 * replaces it: the local one asks the daemon why its handshake failed, and a
	 * "sharing is off" answer must still reach onDisabled. A stream that went
	 * silent is closed at once (`close`).
	 */
	private fail(message?: string, close = false): void {
		if (close) this.drop();
		if (this.failed && !close) return;
		this.failed = true;
		this.clearRetry();
		this.stopWatchdog();
		this.clearStableTimer();
		this.healthy = false;
		if (this.disabled || this.away) return;
		this.setStale(true);
		if (this.waitsForPerson()) {
			this.events.onStatus("error", message);
			return;
		}
		this.events.onStatus(this.everOpen ? "reconnecting" : "error", message);
		// Offline: the network listener reconnects when it comes back.
		if (this.offline) return;
		const delay = reconnectDelayMs(this.failures);
		this.failures++;
		this.retry = setTimeout(() => {
			this.retry = null;
			this.connect();
		}, delay);
	}

	private waitsForPerson(): boolean {
		return this.deps.retryBeforeOpen === false && !this.openedHere;
	}

	private startWatchdog(): void {
		this.stopWatchdog();
		this.watchdog = setInterval(() => {
			if (this.heartbeat && Date.now() - this.lastAlive > SILENCE_LIMIT_MS) this.fail("The browser stopped answering. Reconnecting…", true);
		}, 500);
	}

	private stopWatchdog(): void {
		if (this.watchdog) clearInterval(this.watchdog);
		this.watchdog = null;
	}

	private startStableTimer(): void {
		this.clearStableTimer();
		this.stable = setTimeout(() => {
			this.stable = null;
			this.failures = 0;
		}, STABLE_OPEN_MS);
	}

	private clearStableTimer(): void {
		if (this.stable) clearTimeout(this.stable);
		this.stable = null;
	}

	private clearRetry(): void {
		if (this.retry) clearTimeout(this.retry);
		this.retry = null;
	}

	private setStale(stale: boolean): void {
		if (stale === this.stale) return;
		this.stale = stale;
		this.events.onStale(stale);
	}
}
