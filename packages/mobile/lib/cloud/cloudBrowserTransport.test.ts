import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserStreamSupervisor, type SupervisorEvents } from "../browserStreamSupervisor";
import type { BrowserViewState } from "../browserTransport";
import { CloudBrowserTransport, FRESH_FRAME_RETRY_MS, FRESH_FRAME_WAIT_MS, cloudBrowserURL, jpegSize, parseViewerFrame } from "./cloudBrowserTransport";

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

async function connected(
	upload = vi.fn(async (_url: string, _headers: Record<string, string>, _file: { uri: string; name: string; type?: string }) => undefined),
	randomBytes: (count: number) => Uint8Array = (count) => new Uint8Array(count).map((_, i) => i * 17),
) {
	let socket!: FakeSocket;
	const transport = new CloudBrowserTransport({
		baseUrl: "https://api.example.dev",
		orgId: "org 1",
		sessionId: "s/1",
		getToken: async () => "tok",
		createSocket: (url, headers) => (socket = new FakeSocket(url, headers)),
		upload,
		randomBytes,
	});
	const handlers = { onStatus: vi.fn(), onState: vi.fn(), onFrame: vi.fn(), onDialog: vi.fn(), onDialogClosed: vi.fn(), onDownload: vi.fn() };
	transport.connect(handlers);
	await vi.waitFor(() => expect(socket).toBeDefined());
	socket.open();
	return { transport, socket, handlers, upload, lastState: () => handlers.onState.mock.lastCall?.[0] as BrowserViewState };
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

	// The supervisor closes the transport when the app goes to the background
	// (BrowserStreamSupervisor): closed, it leaves nothing running.
	it("never keeps a Cloud browser awake once closed: the socket closes and the pings stop", async () => {
		vi.useFakeTimers();
		try {
			let socket!: FakeSocket;
			const transport = new CloudBrowserTransport({
				baseUrl: "https://api.example.dev", orgId: "o", sessionId: "s", getToken: async () => "tok",
				createSocket: (url, headers) => (socket = new FakeSocket(url, headers)),
			});
			transport.connect({ onStatus: vi.fn(), onState: vi.fn(), onFrame: vi.fn() });
			await vi.waitFor(() => expect(socket).toBeDefined());
			socket.open();
			transport.close();
			expect(socket.closed).toBe(true);
			const sent = socket.sent.length;
			vi.advanceTimersByTime(60_000);
			expect(socket.sent.length).toBe(sent);
		} finally {
			vi.useRealTimers();
		}
	});

	// Found on a Pixel in review: on a fresh sandbox the first Open URL from
	// about:blank left a white frame until Reload. The host's screencast doesn't
	// survive the renderer swap; a "quality" message restarts it.
	describe("a navigation that draws no frame", () => {
		const nudges = (socket: FakeSocket) => socket.sent.filter((message) => (message as { t?: string }).t === "quality");

		it("asks the host for a fresh frame when none follows a new address within a second", async () => {
			vi.useFakeTimers();
			try {
				const { socket } = await connected();
				socket.message({ t: "url", url: "https://example.com/" });
				vi.advanceTimersByTime(FRESH_FRAME_WAIT_MS - 1);
				expect(nudges(socket)).toEqual([]);
				vi.advanceTimersByTime(1);
				expect(nudges(socket)).toEqual([{ t: "quality", quality: 60 }]);
			} finally { vi.useRealTimers(); }
		});

		// A first frame took 15-30 s on iOS (267's run): one nudge at 1 s came
		// before the new renderer could paint, and the host then sent nothing.
		it("keeps asking at 1, 3 and 6 seconds while no frame comes, then stops", async () => {
			vi.useFakeTimers();
			try {
				const { socket } = await connected();
				expect(FRESH_FRAME_RETRY_MS).toEqual([1_000, 3_000, 6_000]);
				socket.message({ t: "url", url: "https://example.com/" });
				vi.advanceTimersByTime(1_000);
				expect(nudges(socket)).toHaveLength(1);
				vi.advanceTimersByTime(2_000);
				expect(nudges(socket)).toHaveLength(2);
				vi.advanceTimersByTime(3_000);
				expect(nudges(socket)).toHaveLength(3);
				vi.advanceTimersByTime(60_000);
				expect(nudges(socket)).toHaveLength(3);
			} finally { vi.useRealTimers(); }
		});

		it("stops asking once a frame of the new page arrives", async () => {
			vi.useFakeTimers();
			try {
				const { socket } = await connected();
				socket.message({ t: "url", url: "https://example.com/" });
				await vi.advanceTimersByTimeAsync(1_000);
				socket.onmessage?.({ data: viewerFrame({ seq: 1 }) });
				await vi.advanceTimersByTimeAsync(10_000);
				expect(nudges(socket)).toHaveLength(1);
			} finally { vi.useRealTimers(); }
		});

		it("asks again when loading ends with no frame since the navigation, and not after one", async () => {
			vi.useFakeTimers();
			try {
				const { socket } = await connected();
				socket.message({ t: "url", url: "https://example.com/" });
				socket.message({ t: "loading", on: true });
				await vi.advanceTimersByTimeAsync(7_000);
				expect(nudges(socket)).toHaveLength(3);
				// Loading ends, still nothing drawn: the schedule starts again.
				socket.message({ t: "loading", on: false });
				await vi.advanceTimersByTimeAsync(1_000);
				expect(nudges(socket)).toHaveLength(4);
				socket.onmessage?.({ data: viewerFrame({ seq: 1 }) });
				// A page that drew, finishing a later load, asks nothing.
				socket.message({ t: "loading", on: true });
				socket.message({ t: "loading", on: false });
				await vi.advanceTimersByTimeAsync(10_000);
				expect(nudges(socket)).toHaveLength(4);
			} finally { vi.useRealTimers(); }
		});

		it("asks again when the page finishes loading with still no frame", async () => {
			vi.useFakeTimers();
			try {
				const { socket } = await connected();
				socket.message({ t: "loading", on: false });
				vi.advanceTimersByTime(FRESH_FRAME_WAIT_MS);
				expect(nudges(socket)).toHaveLength(1);
			} finally { vi.useRealTimers(); }
		});

		it("asks nothing when a frame arrives in time, and keeps the quality the phone chose", async () => {
			vi.useFakeTimers();
			try {
				const { socket, transport } = await connected();
				transport.send({ type: "quality", payload: { quality: 40, maxFps: 15 } });
				socket.message({ t: "url", url: "https://example.com/" });
				socket.onmessage?.({ data: viewerFrame({ seq: 1 }) });
				await vi.advanceTimersByTimeAsync(FRESH_FRAME_WAIT_MS * 2);
				expect(nudges(socket)).toEqual([{ t: "quality", quality: 40 }]);
				socket.message({ t: "url", url: "https://example.com/next" });
				await vi.advanceTimersByTimeAsync(FRESH_FRAME_WAIT_MS);
				expect(nudges(socket)).toEqual([{ t: "quality", quality: 40 }, { t: "quality", quality: 40 }]);
			} finally { vi.useRealTimers(); }
		});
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

	it("says a socket that can't be made in plain words, not the socket's own", async () => {
		const transport = new CloudBrowserTransport({
			baseUrl: "https://api.example.dev", orgId: "o", sessionId: "s", getToken: async () => "tok",
			createSocket: () => { throw new Error("UnexpectedException: (at ExpoModulesCore/Promise.swift:56)"); },
		});
		const onStatus = vi.fn();
		transport.connect({ onStatus, onState: vi.fn(), onFrame: vi.fn() });
		await vi.waitFor(() => expect(onStatus).toHaveBeenLastCalledWith("error", "Couldn't open a connection to this session's browser. Check again."));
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
		expect(onStatus).toHaveBeenLastCalledWith("error", "Couldn't reach this session's browser. Make sure the session is still running, then check again.");
	});

	it("says the stream dropped when an open socket fails", async () => {
		const { socket, handlers } = await connected();
		socket.onerror?.();
		socket.onclose?.();
		expect(handlers.onStatus).toHaveBeenLastCalledWith("error", "The connection to this session's browser dropped.");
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
			width: 1024, height: 768, control: "agent", focusedEditable: { kind: "password" },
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

	it("reports a missing sign-in without dialing", async () => {
		const createSocket = vi.fn();
		const transport = new CloudBrowserTransport({ baseUrl: "https://api.example.dev", orgId: "o", sessionId: "s", getToken: async () => null, createSocket });
		const onStatus = vi.fn();
		transport.connect({ onStatus, onState: vi.fn(), onFrame: vi.fn() });
		await vi.waitFor(() => expect(onStatus).toHaveBeenLastCalledWith("error", "Sign in to Orchestrator Cloud first."));
		expect(createSocket).not.toHaveBeenCalled();
	});

	describe("pages that ask things", () => {
		it("passes on the page's dialogs, closed or not", async () => {
			const { socket, handlers } = await connected();
			socket.message({ t: "dialog", type: "prompt", message: "Your name?", defaultPrompt: "Ada", url: "https://a.example/" });
			expect(handlers.onDialog).toHaveBeenLastCalledWith({ kind: "prompt", message: "Your name?", defaultPrompt: "Ada" });
			socket.message({ t: "dialog", type: "beforeunload", message: "" });
			expect(handlers.onDialog).toHaveBeenLastCalledWith({ kind: "beforeunload", message: "" });
			socket.message({ t: "dialogClosed" });
			expect(handlers.onDialogClosed).toHaveBeenCalled();
			// The page's words are capped: it writes whatever it likes.
			socket.message({ t: "dialog", type: "alert", message: "x".repeat(10_000) });
			expect((handlers.onDialog.mock.lastCall![0] as { message: string }).message.length).toBeLessThanOrEqual(1000);
			socket.message({ t: "dialog", type: "nonsense", message: "?" });
			expect(handlers.onDialog).toHaveBeenCalledTimes(3);
		});

		it("answers a sign-in with the host's own origin, however long", async () => {
			const { socket, transport, handlers } = await connected();
			const origin = `https://${"a".repeat(300)}.example`;
			socket.message({ t: "auth", origin, realm: "R" });
			expect(handlers.onDialog).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "auth", origin }));
			socket.sent.length = 0;
			transport.send({ type: "auth", payload: { origin, cancel: true } });
			expect(socket.sent).toEqual([{ t: "authResp", origin, cancel: true }]);
		});

		it("never answers a newer file chooser with files picked for the one it replaced", async () => {
			let finish!: () => void;
			const upload = vi.fn(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
			const { socket, transport } = await connected(upload);
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "", folder: false });
			socket.sent.length = 0;
			transport.send({ type: "files", payload: { folder: false, files: [{ uri: "file:///a", name: "a" }] } });
			await vi.waitFor(() => expect(upload).toHaveBeenCalled());
			// The page opens another chooser while the first's file is still uploading.
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "", folder: false });
			finish();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(socket.sent).toEqual([]);
		});

		it("never hands files to the page once the agent has it", async () => {
			let finish!: () => void;
			const upload = vi.fn(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
			const { socket, transport } = await connected(upload);
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "", folder: false });
			socket.sent.length = 0;
			transport.send({ type: "files", payload: { folder: false, files: [{ uri: "file:///a", name: "a" }] } });
			await vi.waitFor(() => expect(upload).toHaveBeenCalled());
			socket.message({ t: "control", owner: "agent" });
			finish();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(socket.sent).toEqual([]);
		});

		it("closes the ask a declined folder chooser replaced, and its upload", async () => {
			let finish!: () => void;
			const upload = vi.fn(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
			const { socket, transport, handlers } = await connected(upload);
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "", folder: false });
			socket.sent.length = 0;
			transport.send({ type: "files", payload: { folder: false, files: [{ uri: "file:///a", name: "a" }] } });
			await vi.waitFor(() => expect(upload).toHaveBeenCalled());
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "", folder: true });
			expect(handlers.onDialogClosed).toHaveBeenCalled();
			finish();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(socket.sent).toEqual([]);
		});

		it("offers every file rather than a cut-off accept list", async () => {
			const { socket, handlers } = await connected();
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "image/png,".repeat(30) + "application/pdf", folder: false });
			expect(handlers.onDialog).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "filechooser", accept: "" }));
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "image/png", folder: false });
			expect(handlers.onDialog).toHaveBeenLastCalledWith(expect.objectContaining({ accept: "image/png" }));
		});

		// The supervisor keeps a held stream through the system picker's trip to
		// the background, and closes it once the hold ends.
		it("holds its stream while a file chooser waits and its files upload, then says it's over", async () => {
			let finish!: () => void;
			const upload = vi.fn(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
			const { socket, transport, handlers } = await connected(upload);
			const onHoldEnded = vi.fn();
			(handlers as Record<string, unknown>).onHoldEnded = onHoldEnded;
			expect(transport.holdsInBackground()).toBe(false);
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "", folder: false });
			expect(transport.holdsInBackground()).toBe(true);
			// A page dialog closing is not the chooser's answer.
			socket.message({ t: "dialogClosed" });
			expect(transport.holdsInBackground()).toBe(true);
			transport.send({ type: "files", payload: { folder: false, files: [{ uri: "file:///a", name: "a" }] } });
			await vi.waitFor(() => expect(upload).toHaveBeenCalled());
			expect(transport.holdsInBackground()).toBe(true);
			finish();
			await vi.waitFor(() => expect(onHoldEnded).toHaveBeenCalledTimes(1));
			expect(transport.holdsInBackground()).toBe(false);
		});

		it("ends the hold for a cancelled chooser and for a declined folder chooser", async () => {
			const { socket, transport, handlers } = await connected();
			const onHoldEnded = vi.fn();
			(handlers as Record<string, unknown>).onHoldEnded = onHoldEnded;
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "", folder: false });
			transport.send({ type: "files", payload: { folder: false, files: [] } });
			await vi.waitFor(() => expect(onHoldEnded).toHaveBeenCalledTimes(1));
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "", folder: false });
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "", folder: true });
			expect(onHoldEnded).toHaveBeenCalledTimes(2);
			expect(transport.holdsInBackground()).toBe(false);
		});

		// Found in review: an upload that outlived its socket went nowhere, silently.
		it("says which files didn't reach the page when the connection dropped during their upload", async () => {
			let finish!: () => void;
			const gate = new Promise<undefined>((resolve) => { finish = () => resolve(undefined); });
			const upload = vi.fn(() => gate);
			const { socket, transport, handlers } = await connected(upload);
			const onNotice = vi.fn();
			(handlers as Record<string, unknown>).onNotice = onNotice;
			socket.message({ t: "filechooser", mode: "selectMultiple", accept: "", folder: false });
			transport.send({ type: "files", payload: { folder: false, files: [{ uri: "file:///a", name: "a.png" }, { uri: "file:///b", name: "b.png" }] } });
			await vi.waitFor(() => expect(upload).toHaveBeenCalled());
			socket.close();
			finish();
			await vi.waitFor(() => expect(onNotice).toHaveBeenCalledWith("The connection dropped before a.png and b.png reached the page. Pick them again.", { lasting: true }));
		});

		it("says so when an upload fails", async () => {
			const upload = vi.fn(async () => { throw new TypeError("network down"); });
			const { socket, transport, handlers } = await connected(upload);
			const onNotice = vi.fn();
			(handlers as Record<string, unknown>).onNotice = onNotice;
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "", folder: false });
			transport.send({ type: "files", payload: { folder: false, files: [{ uri: "file:///a", name: "a.png" }] } });
			await vi.waitFor(() => expect(onNotice).toHaveBeenCalledWith("Couldn't send a.png to the page.", { lasting: true }));
		});

		// Prasad's review: about 5 s in the system picker and the stream was
		// replaced. The answer then reached a connection with no chooser, which
		// the host's upload ignores (it uses the fileNode of the viewer that saw
		// the chooser open), and the file was lost without a word.
		it("never hands files to a connection the chooser didn't open on: it says to pick them again", async () => {
			const upload = vi.fn(async () => undefined);
			// Connection B: a new stream after the picker trip, with no chooser of its own.
			const { socket, transport, handlers } = await connected(upload);
			const onNotice = vi.fn();
			(handlers as Record<string, unknown>).onNotice = onNotice;
			socket.sent.length = 0;
			transport.send({ type: "files", payload: { folder: false, files: [{ uri: "file:///a", name: "a.png" }] } });
			await vi.waitFor(() => expect(onNotice).toHaveBeenCalledWith("The connection dropped before a.png reached the page. Pick it again.", { lasting: true }));
			expect(upload).not.toHaveBeenCalled();
			expect(socket.sent.filter((message) => (message as { t?: string }).t === "upload")).toEqual([]);
		});

		it("never hands files to the chooser's connection once it closed, nor uploads them", async () => {
			const upload = vi.fn(async () => undefined);
			const { socket, transport, handlers } = await connected(upload);
			const onNotice = vi.fn();
			(handlers as Record<string, unknown>).onNotice = onNotice;
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "", folder: false });
			socket.close();
			transport.send({ type: "files", payload: { folder: false, files: [{ uri: "file:///a", name: "a.png" }] } });
			await vi.waitFor(() => expect(onNotice).toHaveBeenCalledWith("The connection dropped before a.png reached the page. Pick it again.", { lasting: true }));
			expect(upload).not.toHaveBeenCalled();
		});

		it("asks to sign in, and answers or cancels", async () => {
			const { socket, transport, handlers } = await connected();
			socket.message({ t: "auth", origin: "https://intranet.example", url: "https://intranet.example/x", realm: "Staff", failed: true });
			expect(handlers.onDialog).toHaveBeenLastCalledWith({ kind: "auth", origin: "https://intranet.example", realm: "Staff", failed: true });
			socket.sent.length = 0;
			transport.send({ type: "auth", payload: { origin: "https://intranet.example", username: "ada", password: "pw" } });
			transport.send({ type: "auth", payload: { origin: "https://intranet.example", cancel: true } });
			expect(socket.sent).toEqual([
				{ t: "authResp", origin: "https://intranet.example", username: "ada", password: "pw" },
				{ t: "authResp", origin: "https://intranet.example", cancel: true },
			]);
		});

		it("never logs what is typed to sign in", async () => {
			const logged: unknown[] = [];
			for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args) => { logged.push(...args); });
			try {
				const { socket, transport } = await connected();
				socket.message({ t: "auth", origin: "https://a.example", realm: "", failed: false });
				transport.send({ type: "auth", payload: { origin: "https://a.example", username: "ada", password: "s3cret-pw" } });
				expect(JSON.stringify(logged)).not.toContain("s3cret");
			} finally { vi.restoreAllMocks(); }
		});

		it("offers a select's options and answers with the picked one", async () => {
			const { socket, transport, handlers } = await connected();
			socket.message({ t: "select", data: { id: "sel-1", options: [{ label: "Red" }, { label: "Green", disabled: true }, { label: "Blue" }], selected: 2, x: 10, y: 20 }, ctx: "S:3", dx: 0, dy: 0 });
			expect(handlers.onDialog).toHaveBeenLastCalledWith({
				kind: "select", id: "sel-1", ctx: "S:3", selected: 2,
				options: [{ label: "Red" }, { label: "Green", disabled: true }, { label: "Blue" }],
			});
			socket.sent.length = 0;
			transport.send({ type: "select", payload: { id: "sel-1", index: 0, ctx: "S:3" } });
			expect(socket.sent).toEqual([{ t: "selectResp", id: "sel-1", index: 0, ctx: "S:3" }]);
		});

		it("drops a select with no options and caps a long list", async () => {
			const { socket, handlers } = await connected();
			socket.message({ t: "select", data: { id: "x", options: [] }, ctx: "" });
			expect(handlers.onDialog).not.toHaveBeenCalled();
			socket.message({ t: "select", data: { id: "y", options: Array.from({ length: 5000 }, (_, i) => ({ label: `o${i}` })), selected: 0 }, ctx: "" });
			expect((handlers.onDialog.mock.lastCall![0] as { options: unknown[] }).options.length).toBeLessThanOrEqual(1000);
		});

		it("asks for files, uploads them over HTTP, then hands them to the page", async () => {
			const { socket, transport, handlers, upload } = await connected();
			socket.message({ t: "filechooser", mode: "selectMultiple", accept: "image/*", folder: false });
			expect(handlers.onDialog).toHaveBeenLastCalledWith({ kind: "filechooser", multiple: true, accept: "image/*", folder: false });
			socket.sent.length = 0;
			transport.send({ type: "files", payload: { folder: false, files: [{ uri: "file:///a.png", name: "a.png", type: "image/png" }, { uri: "file:///b b.jpg", name: "b b.jpg" }] } });
			await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
			const sent = socket.sent[0] as { t: string; dir: string; names: string[]; folder: boolean };
			expect(sent).toMatchObject({ t: "upload", names: ["a.png", "b b.jpg"], folder: false });
			expect(sent.dir).toMatch(/^[0-9a-f]{24}$/);
			expect(upload).toHaveBeenCalledTimes(2);
			const [url, headers, file] = upload.mock.calls[1]!;
			expect(url).toBe(`https://api.example.dev/api/cloud/v1/orgs/org%201/sessions/s%2F1/agent-browser/upload?dir=${sent.dir}&name=b%20b.jpg`);
			expect(headers).toEqual({ Authorization: "Bearer tok" });
			expect(file).toEqual({ uri: "file:///b b.jpg", name: "b b.jpg" });
		});

		it("gives the page no files when an upload fails, and says so", async () => {
			const upload = vi.fn(async () => { throw new TypeError("network down"); });
			const { socket, transport, handlers } = await connected(upload);
			socket.sent.length = 0;
			transport.send({ type: "files", payload: { folder: false, files: [{ uri: "file:///a", name: "a" }] } });
			await vi.waitFor(() => expect(handlers.onStatus).toHaveBeenLastCalledWith("open", expect.stringContaining("a")));
			expect(socket.sent).toEqual([]);
		});

		it("says so when an upload can't even start", async () => {
			const { socket, transport, handlers, upload } = await connected(undefined, () => { throw new TypeError("no random source"); });
			socket.message({ t: "filechooser", mode: "selectMultiple", accept: "", folder: false });
			socket.sent.length = 0;
			transport.send({ type: "files", payload: { folder: false, files: [{ uri: "file:///a", name: "a.png" }] } });
			await vi.waitFor(() => expect(handlers.onStatus).toHaveBeenLastCalledWith("open", "Couldn't send a.png to the page."));
			expect(upload).not.toHaveBeenCalled();
			expect(socket.sent).toEqual([]);
		});

		it("sends nothing for a chooser the person cancelled", async () => {
			const { socket, transport, upload } = await connected();
			socket.sent.length = 0;
			transport.send({ type: "files", payload: { folder: false, files: [] } });
			await Promise.resolve();
			expect(socket.sent).toEqual([]);
			expect(upload).not.toHaveBeenCalled();
		});

		it("keeps both of two picked files that share a name", async () => {
			const { socket, transport, upload } = await connected();
			socket.message({ t: "filechooser", mode: "selectMultiple", accept: "", folder: false });
			socket.sent.length = 0;
			transport.send({ type: "files", payload: { folder: false, files: [{ uri: "file:///1/a.txt", name: "a.txt" }, { uri: "file:///2/a.txt", name: "a.txt" }, { uri: "file:///3/a", name: "a" }, { uri: "file:///4/a", name: "a" }] } });
			await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
			expect((socket.sent[0] as { names: string[] }).names).toEqual(["a.txt", "a (2).txt", "a", "a (2)"]);
			expect(upload.mock.calls.map(([url]) => decodeURIComponent(url.split("name=")[1]!))).toEqual(["a.txt", "a (2).txt", "a", "a (2)"]);
		});

		// The host takes the folder from the first name's path, and the phone's
		// pickers give files, not a folder.
		it("declines a folder chooser, and says why", async () => {
			const { socket, handlers } = await connected();
			socket.message({ t: "filechooser", mode: "selectSingle", accept: "", folder: true });
			expect(handlers.onDialog).not.toHaveBeenCalled();
			expect(handlers.onStatus).toHaveBeenLastCalledWith("open", "This page asks for a folder, which the phone can't send.");
		});

		it("lists downloads and fetches them through the relay", async () => {
			const { socket, transport, handlers } = await connected();
			socket.message({ t: "download", guid: "g-1", name: "report.pdf", size: 2048 });
			expect(handlers.onDownload).toHaveBeenCalledWith({ id: "g-1", name: "report.pdf", size: 2048 });
			await expect(transport.downloadRequest("g-1")).resolves.toEqual({
				url: "https://api.example.dev/api/cloud/v1/orgs/org%201/sessions/s%2F1/agent-browser/download/g-1",
				headers: { Authorization: "Bearer tok" },
			});
		});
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
			// The supervisor alone hears AppState now (#8967): the transport no longer does.
			createSocket: (url, headers) => { const socket = new FakeSocket(url, headers); sockets.push(socket); return socket as never; },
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
