// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";
import type { VoiceProvider } from "./types";

type Buffer = { data: ArrayBuffer; sampleRate: number; channels: number };
const microphone = vi.hoisted(() => ({
	rate: 16_000,
	allowed: true,
	streams: [] as { listener?: (buffer: Buffer) => void; stop: () => void; running: boolean }[],
}));

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));
vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-audio", () => ({
	AudioModule: {
		getRecordingPermissionsAsync: async () => ({ granted: false }),
		requestRecordingPermissionsAsync: async () => ({ granted: microphone.allowed }),
		AudioStream: class {
			listener?: (buffer: Buffer) => void;
			running = false;
			channels = 1;
			sampleRate = 0;
			constructor() { microphone.streams.push(this); }
			addListener(_event: string, listener: (buffer: Buffer) => void) {
				this.listener = listener;
				return { remove: () => { this.listener = undefined; } };
			}
			async start() { this.running = true; this.sampleRate = microphone.rate; }
			stop() { this.running = false; }
		},
	},
}));

class Socket {
	static all: Socket[] = [];
	onopen?: (() => void) | null;
	onclose?: (() => void) | null;
	onerror?: (() => void) | null;
	onmessage?: ((event: { data: string }) => void) | null;
	sent: unknown[] = [];
	constructor(readonly url: string, _protocols: unknown, readonly options: { headers: Record<string, string> }) { Socket.all.push(this); }
	send(data: unknown) { this.sent.push(data); }
	closed = false;
	close() { this.closed = true; this.onclose?.(); }
	event(event: object) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

const { createDesktopVoiceProvider } = await import("./desktopProvider");
const cfg: ServerConfig = { host: "desk.test", httpPort: "3011", muxPort: "", password: "pairing-token", hostId: "desk" };

function setup(target: ServerConfig | null = cfg) {
	const device: VoiceProvider = {
		id: "device",
		available: vi.fn(() => true),
		language: () => "it-IT",
		requestPermission: vi.fn(async () => true),
		checkPermission: vi.fn(async () => true),
		start: vi.fn(async () => {}),
		stop: vi.fn(),
		abort: vi.fn(),
	};
	const cb = { onReady: vi.fn(), onTranscribing: vi.fn(), onPartial: vi.fn(), onFinal: vi.fn(), onError: vi.fn(), onDenied: vi.fn() };
	return { device, cb, provider: createDesktopVoiceProvider(device, () => target) };
}

const buffer = (value = 0.5): Buffer => ({ data: new Float32Array(1600).fill(value).buffer, sampleRate: 16_000, channels: 1 });
const settle = () => vi.advanceTimersByTimeAsync(0);

async function record(test: ReturnType<typeof setup>) {
	void test.provider.start(test.cb, { mode: "latched" });
	await settle();
	const socket = Socket.all[0];
	socket.onopen?.();
	socket.event({ type: "listening" });
	await settle();
	return socket;
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("WebSocket", Socket);
	Socket.all = [];
	microphone.streams = [];
	microphone.rate = 16_000;
	microphone.allowed = true;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("streams to a desktop whose model is loaded, sending the last words before stop", async () => {
	const test = setup();
	const socket = await record(test);
	expect(socket.url).toBe("ws://desk.test:3011/api/v1/dictation/stream");
	expect(socket.options.headers).toMatchObject({ Authorization: "Bearer pairing-token", Origin: "http://localhost" });
	expect(test.cb.onReady).toHaveBeenCalledOnce();
	const first = buffer(0.1);
	const last = buffer(0.2);
	microphone.streams[0].listener?.(first);
	expect(socket.sent).toEqual([first.data]);

	expect(test.cb.onTranscribing).not.toHaveBeenCalled();
	test.provider.stop();
	expect(test.cb.onTranscribing).toHaveBeenCalledOnce();
	microphone.streams[0].listener?.(last);
	expect(microphone.streams[0].running).toBe(false);
	expect(socket.sent).toEqual([first.data, last.data, JSON.stringify({ type: "stop" })]);
	socket.event({ type: "text", text: "ship" });
	socket.event({ type: "end", text: "ship it" });

	expect(test.cb.onFinal.mock.calls).toEqual([["ship it"]]);
	expect(test.cb.onError).not.toHaveBeenCalled();
	expect(test.device.start).not.toHaveBeenCalled();
});

it.each([
	["does not answer", async () => { await vi.advanceTimersByTimeAsync(1500); }],
	["refuses the connection", async () => { Socket.all[0].onerror?.(); await settle(); }],
	["is busy", async () => { Socket.all[0].onopen?.(); Socket.all[0].event({ type: "error", message: "dictation is busy" }); await settle(); }],
])("uses the phone recognizer when the desktop %s", async (_name, answer) => {
	const test = setup();
	void test.provider.start(test.cb, { mode: "latched" });
	await settle();
	await answer();
	expect(test.device.start).toHaveBeenCalledExactlyOnceWith(test.cb, { mode: "latched" });
	expect(microphone.streams).toEqual([]);
	expect(test.cb.onError).not.toHaveBeenCalled();
	test.provider.stop();
	expect(test.device.stop).toHaveBeenCalledOnce();
});

it.each([
	["loads", { type: "listening" }],
	["fails to load", { type: "error", message: "model failed" }],
])("uses the phone recognizer while the desktop model %s", async (_name, outcome) => {
	const test = setup();
	vi.mocked(test.device.checkPermission).mockResolvedValue(false);
	const changed = vi.fn();
	test.provider.onAvailabilityChange?.(changed);
	void test.provider.start(test.cb);
	await settle();
	const socket = Socket.all[0];
	socket.onopen?.();
	await vi.advanceTimersByTimeAsync(400);
	expect(test.device.start).toHaveBeenCalledOnce();
	expect(test.cb.onReady).not.toHaveBeenCalled();
	expect(microphone.streams).toEqual([]);

	test.provider.abort();
	expect(socket.closed).toBe(false);
	await test.provider.start(test.cb);
	expect(Socket.all).toHaveLength(1);

	expect(changed).not.toHaveBeenCalled();
	socket.event(outcome);
	expect(changed).toHaveBeenCalledOnce();
	expect(socket.closed).toBe(true);
	expect(test.cb.onError).not.toHaveBeenCalled();
	void test.provider.start(test.cb);
	await settle();
	expect(Socket.all).toHaveLength(2);
	test.provider.abort();
});

it("needs only the microphone when the phone has no recognizer, and waits for the model", async () => {
	const test = setup();
	vi.mocked(test.device.available).mockReturnValue(false);
	expect(test.provider.available()).toBe(true);
	expect(await test.provider.requestPermission()).toBe(true);
	expect(test.device.requestPermission).not.toHaveBeenCalled();

	void test.provider.start(test.cb);
	await settle();
	Socket.all[0].onopen?.();
	await vi.advanceTimersByTimeAsync(5000);
	expect(test.cb.onReady).not.toHaveBeenCalled();
	Socket.all[0].event({ type: "listening" });
	await settle();
	expect(test.cb.onReady).toHaveBeenCalledOnce();
	test.provider.abort();

	void test.provider.start(test.cb);
	await settle();
	Socket.all[1].onopen?.();
	Socket.all[1].event({ type: "error", message: "dictation is busy" });
	await settle();
	expect(test.cb.onError.mock.calls).toEqual([["dictation is busy"]]);
	expect(test.device.start).not.toHaveBeenCalled();
});

it("asks for both permissions together, and uses the desktop even if speech recognition is refused", async () => {
	const test = setup();
	vi.mocked(test.device.requestPermission).mockResolvedValue(false);
	expect(await test.provider.requestPermission()).toBe(true);
	expect(test.device.requestPermission).toHaveBeenCalledOnce();
	expect(await test.provider.requestPermission()).toBe(true);
	expect(test.device.requestPermission).toHaveBeenCalledOnce();
});

it("reports a denied microphone, and a denied phone recognizer on fallback", async () => {
	microphone.allowed = false;
	const test = setup();
	expect(await test.provider.requestPermission()).toBe(false);

	vi.mocked(test.device.requestPermission).mockResolvedValue(false);
	void test.provider.start(test.cb);
	await vi.advanceTimersByTimeAsync(1500);
	expect(test.cb.onDenied).toHaveBeenCalledOnce();
	expect(test.cb.onError).not.toHaveBeenCalled();
	expect(test.device.start).not.toHaveBeenCalled();
});

it.each([
	["is busy", 16_000, { type: "error", message: "dictation is busy" }],
	["cannot use this microphone", 48_000, { type: "listening" }],
])("asks for phone permission after the desktop %s, then tries the desktop again", async (_name, rate, answer) => {
	microphone.rate = rate;
	const test = setup();
	expect(await test.provider.requestPermission()).toBe(true);
	vi.mocked(test.device.requestPermission).mockResolvedValue(false);
	vi.mocked(test.device.checkPermission).mockResolvedValue(false);
	void test.provider.start(test.cb);
	await settle();
	Socket.all[0].onopen?.();
	Socket.all[0].event(answer);
	await settle();
	expect(test.cb.onDenied).toHaveBeenCalledOnce();
	expect(await test.provider.checkPermission()).toBe(false);
	await vi.advanceTimersByTimeAsync(30_000);
	expect(await test.provider.checkPermission()).toBe(true);
});

it("returns to the desktop once its model loads after phone permission is refused", async () => {
	const test = setup();
	expect(await test.provider.requestPermission()).toBe(true);
	vi.mocked(test.device.requestPermission).mockResolvedValue(false);
	vi.mocked(test.device.checkPermission).mockResolvedValue(false);
	void test.provider.start(test.cb);
	await settle();
	Socket.all[0].onopen?.();
	await vi.advanceTimersByTimeAsync(400);
	expect(test.cb.onDenied).toHaveBeenCalledOnce();
	expect(await test.provider.checkPermission()).toBe(false);
	Socket.all[0].event({ type: "listening" });
	expect(await test.provider.checkPermission()).toBe(true);
});

it("skips an unreachable desktop for a while, then tries it again", async () => {
	const test = setup();
	void test.provider.start(test.cb);
	await vi.advanceTimersByTimeAsync(1500);
	await test.provider.start(test.cb);
	expect(test.device.start).toHaveBeenCalledTimes(2);
	expect(Socket.all).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(30_000);
	void test.provider.start(test.cb);
	await settle();
	expect(Socket.all).toHaveLength(2);
	test.provider.abort();
});

it("uses the phone recognizer when there is no usable desktop or 16 kHz input", async () => {
	const unpaired = setup(null);
	await unpaired.provider.start(unpaired.cb);
	expect(unpaired.device.start).toHaveBeenCalledOnce();
	expect(Socket.all).toEqual([]);

	microphone.rate = 48_000;
	const test = setup();
	await record(test);
	expect(test.device.start).toHaveBeenCalledOnce();
	expect(microphone.streams[0].running).toBe(false);
});

it("keeps the words heard when the desktop drops mid-recording", async () => {
	const test = setup();
	const socket = await record(test);
	socket.event({ type: "text", text: "keep this" });
	socket.onclose?.();
	expect(test.cb.onFinal.mock.calls).toEqual([["keep this"]]);
	expect(test.cb.onError).toHaveBeenCalledOnce();
	expect(microphone.streams[0].running).toBe(false);
});

it("closes a socket that opens after the connection was cancelled, without opening the microphone", async () => {
	const test = setup();
	void test.provider.start(test.cb);
	await settle();
	test.provider.abort();
	Socket.all[0].closed = false;
	Socket.all[0].onopen?.();
	expect(Socket.all[0].closed).toBe(true);
	await vi.advanceTimersByTimeAsync(5000);
	expect(microphone.streams).toEqual([]);
	expect(test.device.start).not.toHaveBeenCalled();
	expect(test.cb.onReady).not.toHaveBeenCalled();
});
