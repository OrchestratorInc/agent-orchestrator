import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_HOLD_MAX_MS, BrowserStreamSupervisor, MISSED_HEARTBEATS_LIMIT, reconnectDelayMs, SILENCE_LIMIT_MS, STABLE_OPEN_MS, type SupervisorEvents } from "./browserStreamSupervisor";
import { HEARTBEAT_INTERVAL_MS, type BrowserTransport, type BrowserTransportHandlers } from "./browserTransport";

class FakeTransport implements BrowserTransport {
	readonly capabilities = { text: true, keys: true, viewport: false, quality: false, control: false, dialogs: false, auth: false, select: false, files: false, downloads: false };
	handlers: BrowserTransportHandlers | null = null;
	closed = false;
	// Like a Cloud transport while the page's file chooser waits for its files.
	held = false;
	holdsInBackground() { return this.held; }
	release() { this.held = false; this.handlers?.onHoldEnded?.(); }
	connect(handlers: BrowserTransportHandlers) { this.handlers = handlers; }
	send() {}
	close() { this.closed = true; }
	open() { this.handlers?.onStatus("open"); }
	fail() { this.handlers?.onStatus("error", "gone"); }
	alive(heartbeat = true) { this.handlers?.onAlive?.({ heartbeat }); }
	frame() { this.handlers?.onFrame({ seq: 1, timestamp: 0, width: 1, height: 1, jpeg: new Uint8Array() } as never); }
}

function setup(extra: { disabledIsFinal?: boolean; resumed?: boolean; currentAppState?: () => string; retryBeforeOpen?: boolean } = {}) {
	const made: FakeTransport[] = [];
	let appState: ((state: string) => void) | null = null;
	let network: ((connected: boolean) => void) | null = null;
	const events: SupervisorEvents = { onStatus: vi.fn(), onState: vi.fn(), onFrame: vi.fn(), onStale: vi.fn(), onDisabled: vi.fn() };
	const supervisor = new BrowserStreamSupervisor({
		create: () => { const t = new FakeTransport(); made.push(t); return t; },
		subscribeAppState: (listener) => { appState = listener; return () => { appState = null; }; },
		subscribeNetwork: (listener) => { network = listener; return () => { network = null; }; },
		...extra,
	}, events);
	return { supervisor, made, events, background: () => appState?.("background"), foreground: () => appState?.("active"), network: (connected: boolean) => network?.(connected), last: () => made[made.length - 1] };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("reconnect backoff", () => {
	it("backoff schedule: 1 s doubling up to 15 s", () => {
		expect([0, 1, 2, 3, 4, 5, 9].map(reconnectDelayMs)).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000]);
	});

	it("waits longer after each failed attempt, and starts over once a stream draws a frame", () => {
		const s = setup();
		s.supervisor.start();
		expect(s.made).toHaveLength(1);
		s.last().fail();
		vi.advanceTimersByTime(999);
		expect(s.made).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(s.made).toHaveLength(2);
		// Kept a while for its probe, then closed.
		expect(s.made[0].closed).toBe(false);
		vi.advanceTimersByTime(6_000);
		expect(s.made[0].closed).toBe(true);
		s.last().fail();
		vi.advanceTimersByTime(1999);
		expect(s.made).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(s.made).toHaveLength(3);
		// A stream that opens and draws a real frame resets the schedule.
		s.last().open();
		s.last().frame();
		s.last().fail();
		vi.advanceTimersByTime(1000);
		expect(s.made).toHaveLength(4);
		expect(s.events.onStatus).toHaveBeenCalledWith("reconnecting", "gone");
	});
});

describe("network and app state", () => {
	it("coming back online reconnects at once, without starting the backoff over", () => {
		const s = setup();
		s.supervisor.start();
		s.last().fail();
		vi.advanceTimersByTime(1_000);
		s.last().fail();
		s.network(false);
		s.network(true);
		expect(s.made).toHaveLength(3);
		// The backoff kept its place: the next failure waits 4 s, not 1 s.
		s.last().fail();
		vi.advanceTimersByTime(3_999);
		expect(s.made).toHaveLength(3);
		vi.advanceTimersByTime(1);
		expect(s.made).toHaveLength(4);
	});

	it("a network event that isn't offline-to-online leaves a dial in flight alone and keeps the backoff", () => {
		const s = setup();
		s.supervisor.start();
		s.network(true);
		expect(s.made).toHaveLength(1);
		expect(s.made[0].closed).toBe(false);
		s.last().fail();
		vi.advanceTimersByTime(1_000);
		s.last().fail();
		s.network(true);
		expect(s.made).toHaveLength(2);
		vi.advanceTimersByTime(1_999);
		expect(s.made).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(s.made).toHaveLength(3);
	});

	it("a lost network waits instead of retrying into nothing", () => {
		const s = setup();
		s.supervisor.start();
		s.network(false);
		s.last().fail();
		vi.advanceTimersByTime(60_000);
		expect(s.made).toHaveLength(1);
		s.network(true);
		expect(s.made).toHaveLength(2);
	});

	it("closes on background, schedules nothing while away, and reconnects on foreground", () => {
		const s = setup();
		s.supervisor.start();
		s.last().open();
		s.background();
		// Closed synchronously: well within the 2 s budget.
		expect(s.made[0].closed).toBe(true);
		// A late error from the closed stream does not bring it back.
		s.made[0].fail();
		s.network(true);
		vi.advanceTimersByTime(120_000);
		expect(s.made).toHaveLength(1);
		s.foreground();
		expect(s.made).toHaveLength(2);
		expect(s.made[1].closed).toBe(false);
	});

	// The Cloud transport used to redial on resume too: one supervisor, one dial.
	it("dials exactly once when the app comes back", () => {
		const s = setup();
		s.supervisor.start();
		s.last().open();
		s.background();
		expect(s.made).toHaveLength(1);
		s.foreground();
		expect(s.made).toHaveLength(2);
		vi.advanceTimersByTime(30_000);
		expect(s.made).toHaveLength(2);
	});

	describe("a stream its transport holds through the background", () => {
		it("stays open while the page's file chooser waits, then closes when that's over", () => {
			const s = setup();
			s.supervisor.start();
			s.last().open();
			s.last().held = true;
			s.background();
			expect(s.last().closed).toBe(false);
			s.last().release();
			expect(s.made[0]!.closed).toBe(true);
			s.foreground();
			expect(s.made).toHaveLength(2);
		});

		it("is the stream to use when the app comes back while it's held: no new dial", () => {
			const s = setup();
			s.supervisor.start();
			s.last().open();
			s.last().held = true;
			s.background();
			s.foreground();
			expect(s.made).toHaveLength(1);
			expect(s.made[0]!.closed).toBe(false);
			// Its hold ending in front changes nothing.
			s.last().release();
			expect(s.made[0]!.closed).toBe(false);
		});

		it("never holds it longer than BACKGROUND_HOLD_MAX_MS", () => {
			const s = setup();
			s.supervisor.start();
			s.last().open();
			s.last().held = true;
			s.background();
			vi.advanceTimersByTime(BACKGROUND_HOLD_MAX_MS - 1);
			expect(s.made[0]!.closed).toBe(false);
			vi.advanceTimersByTime(1);
			expect(s.made[0]!.closed).toBe(true);
		});

		it("dials anew on return when the held stream died while away", () => {
			const s = setup();
			s.supervisor.start();
			s.last().open();
			s.last().held = true;
			s.background();
			s.last().fail();
			vi.advanceTimersByTime(30_000);
			expect(s.made).toHaveLength(1);
			s.foreground();
			expect(s.made).toHaveLength(2);
		});
	});

	it("started while the app is in the background, it opens nothing until the app returns", () => {
		const s = setup({ currentAppState: () => "background" });
		s.supervisor.start();
		vi.advanceTimersByTime(60_000);
		expect(s.made).toHaveLength(0);
		s.foreground();
		expect(s.made).toHaveLength(1);
	});

	it("a frame from the failed stream itself recovers it: the pending retry is cancelled", () => {
		const s = setup();
		s.supervisor.start();
		s.last().open();
		s.last().fail();
		s.last().frame();
		expect(s.events.onStatus).toHaveBeenLastCalledWith("open");
		vi.advanceTimersByTime(60_000);
		expect(s.made).toHaveLength(1);
		expect(s.made[0].closed).toBe(false);
	});

	it("a heartbeat alone does not cancel the retry of a failed stream", () => {
		const s = setup();
		s.supervisor.start();
		s.last().open();
		s.last().fail();
		s.last().alive();
		vi.advanceTimersByTime(1_000);
		expect(s.made).toHaveLength(2);
	});

	it("a manual attempt (retryBeforeOpen false) that fails waits for the person: no timer, no network retry", () => {
		const s = setup({ retryBeforeOpen: false });
		s.supervisor.start();
		s.last().fail();
		expect(s.events.onStatus).toHaveBeenLastCalledWith("error", "gone");
		s.network(false);
		s.network(true);
		vi.advanceTimersByTime(60_000);
		expect(s.made).toHaveLength(1);
	});

	it("once a manual attempt has opened, a later drop retries as usual", () => {
		const s = setup({ retryBeforeOpen: false });
		s.supervisor.start();
		s.last().open();
		s.last().fail();
		vi.advanceTimersByTime(1_000);
		expect(s.made).toHaveLength(2);
	});

	it("passes the host's reason for stopping on to the pane", () => {
		const s = setup();
		s.supervisor.start();
		s.last().handlers?.onDisabled?.("Update the desktop app to view its browser from your phone.");
		expect(s.events.onDisabled).toHaveBeenCalledWith("Update the desktop app to view its browser from your phone.");
	});

	it("stop closes the stream and every subscription", () => {
		const s = setup();
		s.supervisor.start();
		s.supervisor.stop();
		expect(s.last().closed).toBe(true);
		s.foreground();
		s.network(true);
		vi.advanceTimersByTime(60_000);
		expect(s.made).toHaveLength(1);
	});

	it("a probe slower than the first retry still stops it: the retry doesn't cancel the failed transport", () => {
		const s = setup();
		s.supervisor.start();
		const first = s.last();
		first.fail();
		vi.advanceTimersByTime(1_000);
		expect(s.made).toHaveLength(2);
		// Its socket is already dead; closing it would discard the probe.
		expect(first.closed).toBe(false);
		first.handlers?.onDisabled?.();
		expect(s.events.onDisabled).toHaveBeenCalledTimes(1);
		expect(s.made[1].closed).toBe(true);
		expect(first.closed).toBe(true);
		vi.advanceTimersByTime(60_000);
		expect(s.made).toHaveLength(2);
	});

	it("lets a failed handshake finish asking why: a late 'disabled' still stops it", () => {
		const s = setup();
		s.supervisor.start();
		const first = s.last();
		first.fail();
		// The local transport probes the route after its error, asynchronously.
		first.handlers?.onDisabled?.();
		expect(s.events.onDisabled).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(60_000);
		expect(s.made).toHaveLength(1);
		expect(first.closed).toBe(true);
	});

	it("counts an error and the close that follows it as one failure", () => {
		const s = setup();
		s.supervisor.start();
		s.last().fail();
		s.last().handlers?.onStatus("closed");
		vi.advanceTimersByTime(1_000);
		expect(s.made).toHaveLength(2);
		vi.advanceTimersByTime(60_000);
		expect(s.made).toHaveLength(2);
	});

	it("on a failover address, 'sharing is off' is a failure to retry, read as reconnecting", () => {
		const s = setup({ disabledIsFinal: false, resumed: true });
		s.supervisor.start();
		expect(s.events.onStatus).toHaveBeenLastCalledWith("reconnecting");
		s.last().handlers?.onDisabled?.();
		expect(s.events.onDisabled).not.toHaveBeenCalled();
		expect(s.events.onStatus).toHaveBeenLastCalledWith("reconnecting", "Reconnecting to this machine…");
		vi.advanceTimersByTime(1_000);
		expect(s.made).toHaveLength(2);
	});

	it("a failover stream that opened is the host's own: its 'sharing is off' is final", () => {
		const s = setup({ disabledIsFinal: false, resumed: true });
		s.supervisor.start();
		s.last().open();
		s.last().alive();
		s.last().fail();
		s.last().handlers?.onDisabled?.();
		expect(s.events.onDisabled).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(60_000);
		expect(s.made).toHaveLength(1);
	});

	it("stops for good when the host says streaming is disabled", () => {
		const s = setup();
		s.supervisor.start();
		s.last().handlers?.onDisabled?.();
		s.last().fail();
		vi.advanceTimersByTime(60_000);
		expect(s.made).toHaveLength(1);
	});
});

describe("liveness", () => {
	it("the silence limit is a number of missed heartbeats, not a fixed time", () => {
		expect(SILENCE_LIMIT_MS).toBe(HEARTBEAT_INTERVAL_MS * MISSED_HEARTBEATS_LIMIT);
		expect(MISSED_HEARTBEATS_LIMIT).toBeGreaterThanOrEqual(3);
	});

	it("a slow frame or a busy JS thread does not tear down a working stream", () => {
		const s = setup();
		s.supervisor.start();
		s.last().open();
		s.last().alive(true);
		// Two heartbeats late, as a big JPEG or a stalled JS thread can make them.
		vi.advanceTimersByTime(2 * HEARTBEAT_INTERVAL_MS + 500);
		expect(s.events.onStale).not.toHaveBeenCalledWith(true);
		expect(s.made[0].closed).toBe(false);
	});

	it("after the silence limit without a heartbeat it is stale, then reconnects", () => {
		const s = setup();
		s.supervisor.start();
		s.last().open();
		s.last().alive(true);
		vi.advanceTimersByTime(SILENCE_LIMIT_MS - 500);
		expect(s.events.onStale).not.toHaveBeenCalledWith(true);
		s.last().alive(true);
		vi.advanceTimersByTime(SILENCE_LIMIT_MS - 500);
		expect(s.events.onStale).not.toHaveBeenCalledWith(true);
		vi.advanceTimersByTime(1000);
		expect(s.events.onStale).toHaveBeenCalledWith(true);
		expect(s.made[0].closed).toBe(true);
		vi.advanceTimersByTime(1000);
		expect(s.made).toHaveLength(2);
		s.last().open();
		s.last().alive(true);
		expect(s.events.onStale).toHaveBeenLastCalledWith(false);
	});

	it("a host that opens, answers and then errors is not retried every second", () => {
		const s = setup();
		s.supervisor.start();
		const delays: number[] = [];
		for (let i = 0; i < 4; i++) {
			s.last().open();
			// A message before the fatal error (the error itself counts as one).
			s.last().alive(false);
			s.last().fail();
			const before = s.made.length;
			let waited = 0;
			while (s.made.length === before) { vi.advanceTimersByTime(250); waited += 250; }
			delays.push(waited);
		}
		expect(delays).toEqual([1000, 2000, 4000, 8000]);
	});

	it("a stream that stays open a while starts the backoff over, even with no frame", () => {
		const s = setup();
		s.supervisor.start();
		s.last().fail();
		vi.advanceTimersByTime(1_000);
		s.last().fail();
		vi.advanceTimersByTime(2_000);
		s.last().open();
		s.last().alive(false);
		vi.advanceTimersByTime(STABLE_OPEN_MS);
		s.last().fail();
		vi.advanceTimersByTime(1_000);
		expect(s.made).toHaveLength(4);
	});

	it("a host that sends no heartbeat is never called stale: a still page sends nothing", () => {
		const s = setup();
		s.supervisor.start();
		s.last().open();
		s.last().alive(false);
		vi.advanceTimersByTime(60_000);
		expect(s.events.onStale).not.toHaveBeenCalledWith(true);
		expect(s.made).toHaveLength(1);
	});
});
