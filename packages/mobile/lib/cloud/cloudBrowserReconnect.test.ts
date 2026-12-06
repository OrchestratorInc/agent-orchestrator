import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserStreamSupervisor, type SupervisorEvents } from "../browserStreamSupervisor";
import { CloudBrowserTransport } from "./cloudBrowserTransport";

// The Cloud browser after an app switch (Home, or a system picker over the
// app): the supervisor and the Cloud transport both hear the same AppState,
// and the stream must come back by itself on return, not stop on "Couldn't
// connect" until Check again (#8940's device review).

class FakeSocket {
	readyState = 0;
	closed = false;
	sent: string[] = [];
	onopen: (() => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	constructor(readonly url: string, readonly headers: Record<string, string>) {}
	send(data: string) { this.sent.push(data); }
	close() { this.closed = true; this.readyState = 3; this.onclose?.(); }
	open() { this.readyState = 1; this.onopen?.(); }
}

/** One AppState, heard by everyone who subscribed, in either order. */
function appState(reverse: boolean) {
	const listeners: Array<(state: string) => void> = [];
	return {
		subscribe: (listener: (state: string) => void) => {
			listeners.push(listener);
			return () => { listeners.splice(listeners.indexOf(listener), 1); };
		},
		emit: (state: string) => { for (const listener of reverse ? [...listeners].reverse() : [...listeners]) listener(state); },
	};
}

function setup(reverse: boolean) {
	const app = appState(reverse);
	const sockets: FakeSocket[] = [];
	const events: SupervisorEvents = { onStatus: vi.fn(), onState: vi.fn(), onFrame: vi.fn(), onStale: vi.fn(), onDisabled: vi.fn() };
	const supervisor = new BrowserStreamSupervisor({
		create: () => new CloudBrowserTransport({
			baseUrl: "https://api.example.dev", orgId: "o", sessionId: "s", getToken: async () => "tok",
			createSocket: (url, headers) => { const socket = new FakeSocket(url, headers); sockets.push(socket); return socket as never; },
			subscribeAppState: app.subscribe,
		}),
		subscribeAppState: app.subscribe,
	}, events);
	return { app, sockets, events, supervisor };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("Cloud browser across an app switch", () => {
	for (const reverse of [false, true]) {
		it(`closes in the background and reconnects by itself on return (${reverse ? "transport hears it first" : "supervisor hears it first"})`, async () => {
			const s = setup(reverse);
			s.supervisor.start();
			await vi.waitFor(() => expect(s.sockets).toHaveLength(1));
			s.sockets[0].open();
			expect(s.events.onStatus).toHaveBeenLastCalledWith("open", undefined);

			s.app.emit("background");
			expect(s.sockets[0].closed).toBe(true);
			// Nothing dials while the app is away: no Cloud sandbox kept awake.
			await vi.advanceTimersByTimeAsync(60_000);
			expect(s.sockets).toHaveLength(1);

			s.app.emit("active");
			await vi.waitFor(() => expect(s.sockets).toHaveLength(2));
			s.sockets[1].open();
			expect(s.events.onStatus).toHaveBeenLastCalledWith("open", undefined);
			// The person never saw the "Couldn't connect" state, only reconnecting.
			expect(vi.mocked(s.events.onStatus).mock.calls.map(([status]) => status)).not.toContain("error");
			s.supervisor.stop();
		});
	}
});
