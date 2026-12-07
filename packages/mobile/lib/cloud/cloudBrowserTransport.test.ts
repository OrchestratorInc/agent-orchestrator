import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserStreamSupervisor, type SupervisorEvents } from "../browserStreamSupervisor";
import type { BrowserViewState } from "../browserTransport";
import { CloudBrowserTransport, cloudBrowserURL, jpegSize, parseViewerFrame } from "./cloudBrowserTransport";

class FakeSocket {
	static OPEN = 1;
	readyState = 0;
	binaryType = "";
	sent: unknown[] = [];
	closed = false;
	onopen: (() => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	constructor(readonly url: string, readonly headers: Record<string, string>) {}
	send(data: string) { this.sent.push(JSON.parse(data)); }
	close() { this.closed = true; this.readyState = 3; this.onclose?.(); }
	open() { this.readyState = 1; this.onopen?.(); }
	message(m: object) { this.onmessage?.({ data: JSON.stringify(m) }); }
}

function viewerFrame(header: object, jpeg = [0xff, 0xd8, 0xff]): ArrayBuffer {
	const head = new TextEncoder().encode(JSON.stringify(header));
	const buffer = new ArrayBuffer(4 + head.length + jpeg.length);
	new DataView(buffer).setUint32(0, head.length);
	new Uint8Array(buffer, 4).set(head);
	new Uint8Array(buffer, 4 + head.length).set(jpeg);
	return buffer;
}

async function connected() {
	let socket!: FakeSocket;
	const transport = new CloudBrowserTransport({
		baseUrl: "https://api.example.dev",
		orgId: "org 1",
		sessionId: "s/1",
		getToken: async () => "tok",
		createSocket: (url, headers) => (socket = new FakeSocket(url, headers)),
	});
	const handlers = { onStatus: vi.fn(), onState: vi.fn(), onFrame: vi.fn(), onDialog: vi.fn() };
	transport.connect(handlers);
	await vi.waitFor(() => expect(socket).toBeDefined());
	socket.open();
	return { transport, socket, handlers, lastState: () => handlers.onState.mock.lastCall?.[0] as BrowserViewState };
}

describe("cloud browser transport", () => {
	it("dials the relay with the bearer in a header, never on the URL", async () => {
		const { socket } = await connected();
		expect(socket.url).toBe("wss://api.example.dev/api/cloud/v1/orgs/org%201/sessions/s%2F1/agent-browser/ws/cdp");
		expect(socket.headers).toEqual({ Authorization: "Bearer tok" });
		expect(cloudBrowserURL("http://localhost:8080", "o", "s")).toBe("ws://localhost:8080/api/cloud/v1/orgs/o/sessions/s/agent-browser/ws/cdp");
	});

	it("says hello first, at the host's default desktop size", async () => {
		const { socket, handlers } = await connected();
		expect(socket.sent[0]).toMatchObject({ t: "hello", w: 1280, h: 800, dpr: 1 });
		expect(handlers.onStatus).toHaveBeenLastCalledWith("open");
	});

	it("pings the host every 2 s while open, as its own viewer does, and stops when closed", async () => {
		vi.useFakeTimers();
		try {
			const { transport, socket } = await connected();
			const pings = () => socket.sent.filter((m) => (m as { t: string }).t === "ping").length;
			expect(pings()).toBe(0);
			vi.advanceTimersByTime(2_000);
			expect(pings()).toBe(1);
			vi.advanceTimersByTime(4_000);
			expect(pings()).toBe(3);
			transport.close();
			vi.advanceTimersByTime(20_000);
			expect(pings()).toBe(3);
		} finally {
			vi.useRealTimers();
		}
	});

	it("never keeps a Cloud browser awake from the background: the socket closes and the pings stop", async () => {
		vi.useFakeTimers();
		try {
			let appState: ((state: string) => void) | undefined;
			let socket!: FakeSocket;
			const transport = new CloudBrowserTransport({
				baseUrl: "https://api.example.dev", orgId: "o", sessionId: "s", getToken: async () => "tok",
				createSocket: (url, headers) => (socket = new FakeSocket(url, headers)),
				subscribeAppState: (listener) => { appState = listener; return () => { appState = undefined; }; },
			});
			transport.connect({ onStatus: vi.fn(), onState: vi.fn(), onFrame: vi.fn() });
			await vi.waitFor(() => expect(socket).toBeDefined());
			socket.open();
			appState?.("background");
			expect(socket.closed).toBe(true);
			const sent = socket.sent.length;
			vi.advanceTimersByTime(60_000);
			expect(socket.sent.length).toBe(sent);
		} finally {
			vi.useRealTimers();
		}
	});

	it("reports every message as alive, a heartbeat because the host answers pings", async () => {
		const onAlive = vi.fn();
		let socket!: FakeSocket;
		const transport = new CloudBrowserTransport({
			baseUrl: "https://api.example.dev", orgId: "o", sessionId: "s", getToken: async () => "tok",
			createSocket: (url, headers) => (socket = new FakeSocket(url, headers)),
		});
		transport.connect({ onStatus: vi.fn(), onState: vi.fn(), onFrame: vi.fn(), onAlive });
		await vi.waitFor(() => expect(socket).toBeDefined());
		socket.open();
		socket.message({ t: "pong", c: 1, s: 2 });
		expect(onAlive).toHaveBeenLastCalledWith({ heartbeat: true });
		socket.onmessage?.({ data: viewerFrame({ seq: 1 }) });
		await vi.waitFor(() => expect(onAlive).toHaveBeenCalledTimes(2));
	});

	it("keeps the connection error when the socket fails before it opens, then closes", async () => {
		let socket!: FakeSocket;
		const transport = new CloudBrowserTransport({
			baseUrl: "https://api.example.dev", orgId: "o", sessionId: "s", getToken: async () => "tok",
			createSocket: (url, headers) => (socket = new FakeSocket(url, headers)),
		});
		const onStatus = vi.fn();
		transport.connect({ onStatus, onState: vi.fn(), onFrame: vi.fn() });
		await vi.waitFor(() => expect(socket).toBeDefined());
		socket.onerror?.();
		socket.onclose?.();
		expect(onStatus).toHaveBeenLastCalledWith("error", "Couldn't reach this session's browser. It starts when the agent first uses it.");
	});

	it("says the stream dropped when an open socket fails", async () => {
		const { socket, handlers } = await connected();
		socket.onerror?.();
		socket.onclose?.();
		expect(handlers.onStatus).toHaveBeenLastCalledWith("error", "The connection to this session's browser dropped. Try reconnecting.");
	});

	it("parses viewer frame header", () => {
		const frame = parseViewerFrame(viewerFrame({ seq: 7, ts: 1700, inputSeq: 2, q: 60, meta: { deviceWidth: 1280, deviceHeight: 720 } }, [1, 2, 3, 4]));
		expect(frame.seq).toBe(7);
		expect(frame.frame).toMatchObject({ sequence: 7n, capturedAtMs: 1700n, width: 1280, height: 720 });
		expect([...new Uint8Array(frame.frame.jpeg)]).toEqual([1, 2, 3, 4]);
		expect(() => parseViewerFrame(new ArrayBuffer(2))).toThrow();
		expect(() => parseViewerFrame(viewerFrame({ seq: 1 }).slice(0, 6))).toThrow();
	});

	it("carries a fullscreen crop as the page part of a larger JPEG", () => {
		// A JPEG whose SOF0 says 1920×1080: SOI, then SOF0 with height, width.
		const jpeg = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0x38, 0x07, 0x80, 0x03];
		const { frame } = parseViewerFrame(viewerFrame({ seq: 1, crop: [1280, 720], meta: { deviceWidth: 1280, deviceHeight: 720 } }, jpeg));
		expect(frame).toMatchObject({ width: 1280, height: 720, crop: { width: 1280, height: 720, imageWidth: 1920, imageHeight: 1080 } });
		// No crop, or one the JPEG can't be measured for, draws the whole image.
		expect(parseViewerFrame(viewerFrame({ seq: 2, meta: { deviceWidth: 1280, deviceHeight: 720 } }, jpeg)).frame.crop).toBeUndefined();
		expect(parseViewerFrame(viewerFrame({ seq: 3, crop: [1280, 720] }, [0xff, 0xd8])).frame.crop).toBeUndefined();
	});

	it("reads a JPEG's size from its frame header, skipping other markers", () => {
		expect(jpegSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x03, 0x00, 0xff, 0xc2, 0x00, 0x11, 0x08, 0x00, 0x64, 0x00, 0xc8]))).toEqual({ width: 200, height: 100 });
		expect(jpegSize(Uint8Array.from([0x00, 0x01]))).toBeNull();
		expect(jpegSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x40]))).toBeNull();
	});

	it("acks every frame", async () => {
		const { socket, handlers } = await connected();
		socket.onmessage?.({ data: viewerFrame({ seq: 1, ts: 1, meta: { deviceWidth: 1280, deviceHeight: 800 } }) });
		socket.onmessage?.({ data: viewerFrame({ seq: 2, ts: 2, meta: { deviceWidth: 1280, deviceHeight: 800 } }) });
		await vi.waitFor(() => expect(handlers.onFrame).toHaveBeenCalledTimes(2));
		expect(socket.sent.filter((m) => (m as { t: string }).t === "ack")).toEqual([{ t: "ack", seq: 1 }, { t: "ack", seq: 2 }]);
	});

	it("says the host reports focus from its first focus message, a null one included", async () => {
		const { socket, lastState } = await connected();
		socket.message({ t: "url", url: "https://example.com/" });
		expect(lastState().focusReported).toBe(false);
		socket.message({ t: "focus", kind: null });
		expect(lastState()).toMatchObject({ focusReported: true, focusedEditable: null });
		socket.message({ t: "focus", kind: "email", value: "", field: 7 });
		expect(lastState()).toMatchObject({ focusReported: true, focusedEditable: { kind: "email", value: "", field: "7" } });
	});

	it("folds the host's messages into one view state", async () => {
		const { socket, lastState, handlers } = await connected();
		socket.message({ t: "tabs", tabs: [{ id: "a", url: "https://example.com/", title: "Example" }, { id: "b", url: "about:blank", title: "" }] });
		socket.message({ t: "active", id: "a" });
		socket.message({ t: "url", url: "https://example.com/x" });
		socket.message({ t: "loading", on: true });
		socket.message({ t: "history", back: true, fwd: false });
		socket.message({ t: "viewport", w: 1024, h: 768, mine: false });
		socket.message({ t: "control", owner: "agent" });
		socket.message({ t: "focus", kind: "password" });
		expect(lastState()).toEqual({
			url: "https://example.com/x", title: "Example", loading: true, canGoBack: true, canGoForward: false,
			activeTabId: "a",
			tabs: [{ id: "a", url: "https://example.com/", title: "Example", active: true }, { id: "b", url: "about:blank", title: "", active: false }],
			width: 1024, height: 768, control: "agent", focusedEditable: { kind: "password" }, focusReported: true,
		});
		// The host names the field, so two password fields are told apart.
		socket.message({ t: "focus", kind: "password", field: 4 });
		expect(lastState().focusedEditable).toEqual({ kind: "password", field: "4" });
		socket.message({ t: "focus", kind: "text", value: "hi", field: 3 });
		expect(lastState().focusedEditable).toEqual({ kind: "text", value: "hi", field: "3" });
		for (const field of ["x", 1.5, 0, -2]) {
			socket.message({ t: "focus", kind: "text", field });
			expect(lastState().focusedEditable).toEqual({ kind: "text" });
		}
		socket.message({ t: "focus", kind: "" });
		expect(lastState().focusedEditable).toBeNull();
		socket.message({ t: "dialog", type: "confirm", message: "Leave?" });
		expect(handlers.onDialog).toHaveBeenCalledWith({ kind: "confirm", message: "Leave?" });
	});

	it("maps commands", async () => {
		const { transport, socket } = await connected();
		socket.message({ t: "viewport", w: 1000, h: 500 });
		socket.sent.length = 0;
		transport.send({ type: "input", payload: { kind: "pointer", phase: "down", x: 0.5, y: 0.2, button: "left" } });
		transport.send({ type: "input", payload: { kind: "pointer", phase: "up", x: 0.5, y: 0.2, button: "left" } });
		transport.send({ type: "input", payload: { kind: "wheel", deltaX: 0, deltaY: 30 } });
		transport.send({ type: "input", payload: { kind: "key", phase: "down", key: "Enter", code: "Enter" } });
		transport.send({ type: "input", payload: { kind: "key", phase: "up", key: "Enter", code: "Enter" } });
		transport.send({ type: "input", payload: { kind: "text", value: "hé🙂" } });
		transport.send({ type: "navigate", payload: { action: "open", url: "example.com" } });
		transport.send({ type: "navigate", payload: { action: "back" } });
		transport.send({ type: "navigate", payload: { action: "reload" } });
		transport.send({ type: "navigate", payload: { action: "stop" } });
		transport.send({ type: "tab", payload: { action: "new" } });
		transport.send({ type: "tab", payload: { action: "select", tabId: "b" } });
		transport.send({ type: "tab", payload: { action: "close", tabId: "b" } });
		transport.send({ type: "viewport", payload: { width: 390, height: 700, dpr: 3, mobile: true } });
		transport.send({ type: "quality", payload: { quality: 50, maxFps: 15 } });
		transport.send({ type: "control", payload: { action: "release" } });
		transport.send({ type: "dialog", payload: { accept: true, promptText: "x" } });
		const strip = (m: object) => { const { seq: _seq, ...rest } = m as { seq?: number }; return rest; };
		expect(socket.sent.map((m) => strip(m as object))).toEqual([
			{ t: "mouse", type: "mousePressed", x: 500, y: 100, button: "left", buttons: 1, clickCount: 1, mods: 0 },
			{ t: "mouse", type: "mouseReleased", x: 500, y: 100, button: "left", buttons: 0, clickCount: 1, mods: 0 },
			// Electron's wheel sign is a drag's; CDP's is a scroll's.
			{ t: "mouse", type: "mouseWheel", x: 500, y: 250, dx: 0, dy: -30, button: "none", buttons: 0, mods: 0 },
			// Enter types "\r", so it submits a form or breaks a line.
			{ t: "key", type: "keyDown", key: "Enter", code: "Enter", keyCode: 13, mods: 0, text: "\r" },
			{ t: "key", type: "keyUp", key: "Enter", code: "Enter", keyCode: 13, mods: 0 },
			{ t: "text", text: "hé🙂" },
			{ t: "nav", url: "example.com" },
			{ t: "back" },
			{ t: "reload" },
			{ t: "stop" },
			{ t: "newtab" },
			{ t: "tab", id: "b" },
			{ t: "closetab", id: "b" },
			{ t: "resize", w: 390, h: 700, dpr: 3 },
			{ t: "quality", quality: 50 },
			{ t: "release" },
			{ t: "dialog", accept: true, promptText: "x" },
		]);
		// Input carries an increasing sequence the host echoes in frames.
		const seqs = socket.sent.slice(0, 6).map((m) => (m as { seq: number }).seq);
		expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
		expect(new Set(seqs).size).toBe(6);
	});

	it.each([
		["Shift+A types A", { key: "A", code: "KeyA", modifiers: ["shift"] }, { type: "keyDown", key: "A", code: "KeyA", keyCode: 65, mods: 8, text: "A" }],
		["a printable key types itself", { key: "7", code: "Digit7" }, { type: "keyDown", key: "7", code: "Digit7", keyCode: 55, mods: 0, text: "7" }],
		["Cmd+A is a shortcut, not text", { key: "a", code: "KeyA", modifiers: ["meta"] }, { type: "rawKeyDown", key: "a", code: "KeyA", keyCode: 65, mods: 4 }],
		["Ctrl+Shift+Z keeps both modifiers", { key: "Z", code: "KeyZ", modifiers: ["control", "shift"] }, { type: "rawKeyDown", key: "Z", code: "KeyZ", keyCode: 90, mods: 10 }],
		["Alt+Enter is a shortcut", { key: "Enter", code: "Enter", modifiers: ["alt"] }, { type: "rawKeyDown", key: "Enter", code: "Enter", keyCode: 13, mods: 1 }],
		["Space types a space", { key: " ", code: "Space" }, { type: "keyDown", key: " ", code: "Space", keyCode: 32, mods: 0, text: " " }],
		["a named Space key types a space", { key: "Space", code: "Space" }, { type: "keyDown", key: "Space", code: "Space", keyCode: 32, mods: 0, text: " " }],
		["Ctrl+Space is a shortcut", { key: " ", code: "Space", modifiers: ["control"] }, { type: "rawKeyDown", key: " ", code: "Space", keyCode: 32, mods: 2 }],
		["Backspace types nothing", { key: "Backspace", code: "Backspace" }, { type: "rawKeyDown", key: "Backspace", code: "Backspace", keyCode: 8, mods: 0 }],
	])("maps a key down: %s", async (_name, input, expected) => {
		const { transport, socket } = await connected();
		socket.sent.length = 0;
		transport.send({ type: "input", payload: { kind: "key", phase: "down", ...input } });
		const { seq: _seq, ...sent } = socket.sent[0] as { seq?: number };
		expect(sent).toEqual({ t: "key", ...expected });
	});

	it("sends key up with its modifiers and no text", async () => {
		const { transport, socket } = await connected();
		socket.sent.length = 0;
		transport.send({ type: "input", payload: { kind: "key", phase: "up", key: "A", code: "KeyA", modifiers: ["shift"] } });
		const { seq: _seq, ...sent } = socket.sent[0] as { seq?: number };
		expect(sent).toEqual({ t: "key", type: "keyUp", key: "A", code: "KeyA", keyCode: 65, mods: 8 });
	});

	it("closes on background", async () => {
		const appState = { listener: null as ((s: string) => void) | null, removed: false };
		let socket!: FakeSocket;
		const transport = new CloudBrowserTransport({
			baseUrl: "https://api.example.dev", orgId: "o", sessionId: "s", getToken: async () => "tok",
			createSocket: (url, headers) => (socket = new FakeSocket(url, headers)),
			subscribeAppState: (listener) => { appState.listener = listener; return () => { appState.removed = true; }; },
		});
		const onStatus = vi.fn();
		transport.connect({ onStatus, onState: vi.fn(), onFrame: vi.fn() });
		await vi.waitFor(() => expect(socket).toBeDefined());
		socket.open();
		appState.listener!("background");
		expect(socket.closed).toBe(true);
		expect(onStatus).toHaveBeenLastCalledWith("error", "The browser stream paused while the app was in the background.");
		transport.close();
		expect(appState.removed).toBe(true);
	});

	it("doesn't dial after backgrounding while the token loads", async () => {
		let listener!: (state: string) => void;
		let resolveToken!: (token: string) => void;
		const createSocket = vi.fn();
		const transport = new CloudBrowserTransport({
			baseUrl: "https://api.example.dev", orgId: "o", sessionId: "s",
			getToken: () => new Promise((resolve) => { resolveToken = resolve; }),
			createSocket,
			subscribeAppState: (next) => { listener = next; return () => {}; },
		});
		transport.connect({ onStatus: vi.fn(), onState: vi.fn(), onFrame: vi.fn() });
		listener("background");
		resolveToken("tok");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(createSocket).not.toHaveBeenCalled();
	});

	it("reports a missing sign-in without dialing", async () => {
		const createSocket = vi.fn();
		const transport = new CloudBrowserTransport({ baseUrl: "https://api.example.dev", orgId: "o", sessionId: "s", getToken: async () => null, createSocket });
		const onStatus = vi.fn();
		transport.connect({ onStatus, onState: vi.fn(), onFrame: vi.fn() });
		await vi.waitFor(() => expect(onStatus).toHaveBeenLastCalledWith("error", "Sign in to Orchestrator Cloud first."));
		expect(createSocket).not.toHaveBeenCalled();
	});
});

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

function supervised(reverse: boolean) {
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

// The Cloud browser after an app switch (Home, or a system picker over the
// app): the supervisor and this transport both hear the same AppState, and
// the stream must come back by itself on return, not stop on "Couldn't
// connect" until Check again (#8940's device review).
describe("Cloud browser across an app switch, under the stream supervisor", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	for (const reverse of [false, true]) {
		it(`closes in the background and reconnects by itself on return (${reverse ? "transport hears it first" : "supervisor hears it first"})`, async () => {
			const s = supervised(reverse);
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
