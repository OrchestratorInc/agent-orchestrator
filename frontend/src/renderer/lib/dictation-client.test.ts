import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DictationEvent } from "../../shared/dictation";
import { dictationClient } from "./dictation-client";
import type { DictationStatus } from "./dictation-install";
import { dictationLanguagePreference, migrateDictationLanguage, resetDictationLanguageCache, setDictationLanguage } from "./dictation-preferences";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	post: vi.fn(),
	nativeStart: vi.fn().mockResolvedValue(true),
	nativeStop: vi.fn(),
	nativeCancel: vi.fn(),
	nativeListeners: new Set<(event: DictationEvent) => void>(),
}));
vi.mock("./api-client", () => ({ getApiBaseUrl: () => "http://127.0.0.1:43123", apiClient: { GET: mocks.get, POST: mocks.post } }));
vi.mock("./bridge", () => ({
	aoBridge: {
		dictation: {
			start: mocks.nativeStart,
			stop: mocks.nativeStop,
			cancel: mocks.nativeCancel,
			authorize: async () => ({ granted: true }),
			onEvent: (listener: (event: DictationEvent) => void) => {
				mocks.nativeListeners.add(listener);
				return () => mocks.nativeListeners.delete(listener);
			},
		},
	},
}));
const stopTrack = vi.fn();
const closeAudio = vi.fn();
const microphone = vi.fn();
class Socket {
	static OPEN = 1;
	static instances: Socket[] = [];
	url: string;
	readyState = 1;
	bufferedAmount = 0;
	onmessage?: (event: { data: string }) => Promise<void>;
	onclose?: () => void;
	onerror?: () => void;
	send = vi.fn();
	close = vi.fn(() => {
		this.readyState = 3;
		this.onclose?.();
	});
	constructor(url: string | URL) {
		this.url = String(url);
		Socket.instances.push(this);
	}
	async emit(event: DictationEvent) {
		await this.onmessage?.({ data: JSON.stringify(event) });
	}
}
class Context {
	state = "running";
	sampleRate = 16000;
	destination = {};
	audioWorklet = { addModule: vi.fn(async () => {}) };
	createMediaStreamSource = () => ({ connect: vi.fn() });
	resume = async () => {};
	close = async () => {
		if (this.state === "closed") throw new Error("Already closed");
		this.state = "closed";
		closeAudio();
	};
}
class Worklet {
	static instances: Worklet[] = [];
	constructor() {
		Worklet.instances.push(this);
	}
	port: { onmessage?: (event: { data: string | Float32Array }) => void; postMessage: () => void } = {
		postMessage: () => {
			this.port.onmessage?.({ data: "flushed" });
		},
	};
	connect() {}
	disconnect() {}
}
beforeEach(() => {
	vi.clearAllMocks();
	Socket.instances = [];
	Worklet.instances = [];
	mocks.get.mockResolvedValue({ data: { selected: "phonon-2.5", models: [{ id: "phonon-2.5", installed: true }] } });
	microphone.mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] });
	vi.stubGlobal("WebSocket", Socket);
	vi.stubGlobal("AudioContext", Context);
	vi.stubGlobal("AudioWorkletNode", Worklet);
	Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: microphone }, configurable: true });
});
afterEach(async () => {
	await dictationClient.cancel();
	vi.unstubAllGlobals();
	mocks.nativeListeners.clear();
	localStorage.clear();
	resetDictationLanguageCache();
});

it("carries a forced language to the local stream and to native dictation", async () => {
	localStorage.setItem("ao.dictation.language", "de-DE");
	await dictationClient.start();
	expect(Socket.instances[0].url).toContain("language=de-DE");
	await dictationClient.cancel();
	mocks.get.mockResolvedValue({ data: { selected: "native-macos", models: [] } });
	await dictationClient.start();
	expect(mocks.nativeStart).toHaveBeenLastCalledWith(expect.any(Number), { onDeviceOnly: true, language: "de-DE" });
	await dictationClient.cancel();
});

it("migrates legacy localStorage language to the daemon once and honors languageControl", async () => {
	localStorage.setItem("ao.dictation.language", "it-IT");
	const unconfigured: DictationStatus = {
		arch: "arm64",
		compute: "CPU",
		error: "",
		installing: "",
		language: "",
		loaded: false,
		models: [{
			id: "handy-computer/whisper-small-gguf",
			name: "Whisper Small",
			available: true,
			downloadBytes: 269751136,
			installed: true,
			languageControl: true,
			languages: ["en", "it"],
		}],
		platform: "darwin",
		platformReason: "",
		preparing: false,
		progressDone: 0,
		progressTotal: 0,
		recording: false,
		selected: "handy-computer/whisper-small-gguf",
		stage: "",
		supported: true,
	};
	const confirmed = { ...unconfigured, language: "it-IT", languageConfigured: true };
	mocks.get.mockResolvedValue({ data: unconfigured });
	let resolvePost!: (response: { data: DictationStatus }) => void;
	mocks.post.mockReturnValue(new Promise<{ data: DictationStatus }>((resolve) => {
		resolvePost = resolve;
	}));
	const starting = dictationClient.start();
	await vi.waitFor(() => {
		expect(mocks.post).toHaveBeenCalledWith("/api/v1/dictation", { body: { action: "language", language: "it-IT", ifUnset: true } });
	});
	const save = vi.fn();
	const joining = migrateDictationLanguage(unconfigured, save);
	resolvePost({ data: confirmed });
	await expect(joining).resolves.toEqual({ language: "it-IT", confirmed });
	expect(save).not.toHaveBeenCalled();
	await starting;
	expect(Socket.instances[0].url).toContain("language=it-IT");
	// Kept as a rollback copy for the pre-daemon renderer.
	expect(localStorage.getItem("ao.dictation.language")).toBe("it-IT");
	expect(localStorage.getItem("ao.dictation.language.migrated")).toBe("1");
	await dictationClient.cancel();

	mocks.post.mockClear();
	mocks.get.mockResolvedValue({
		data: {
			selected: "phonon-2.5",
			language: "it-IT",
			models: [{ id: "phonon-2.5", installed: true, languageControl: false }],
		},
	});
	await dictationClient.start();
	expect(mocks.post).not.toHaveBeenCalled();
	expect(new URL(Socket.instances[1].url).searchParams.get("language")).toBe("");
	await dictationClient.cancel();
});

it("asks for automatic detection when the shared language is unset", async () => {
	await dictationClient.start();
	const url = new URL(Socket.instances[0].url);
	expect(url.searchParams.has("language")).toBe(true);
	expect(url.searchParams.get("language")).toBe("");
	await dictationClient.cancel();
});
it("flushes audio before stop and releases microphone once after final text", async () => {
	const events: DictationEvent[] = [];
	const off = dictationClient.onEvent((event) => events.push(event));
	await dictationClient.start();
	const socket = Socket.instances[0];
	await socket.emit({ type: "listening" });
	await dictationClient.stop();
	expect(socket.send).toHaveBeenCalledWith('{"type":"stop"}');
	await socket.emit({ type: "end", text: "Final correction." });
	await dictationClient.cancel();
	expect(stopTrack).toHaveBeenCalledTimes(1);
	expect(closeAudio).toHaveBeenCalledTimes(1);
	expect(events.at(-1)).toEqual({ type: "end", text: "Final correction." });
	off();
});
it("cancels a pending start without opening a socket or microphone", async () => {
	let ready!: (value: unknown) => void;
	mocks.get.mockReturnValue(
		new Promise((resolve) => {
			ready = resolve;
		}),
	);
	const start = dictationClient.start();
	await dictationClient.cancel();
	ready({ data: { selected: "phonon-2.5", models: [{ id: "phonon-2.5", installed: true }] } });
	await start;
	expect(Socket.instances).toHaveLength(0);
	expect(microphone).not.toHaveBeenCalled();
});
it("records immediately and drains cold-start audio before stop", async () => {
	const events: DictationEvent[] = [];
	const off = dictationClient.onEvent((event) => events.push(event));
	await dictationClient.start();
	await vi.waitFor(() => expect(events).toContainEqual({ type: "listening" }));
	const socket = Socket.instances[0];
	const audio = new Float32Array([0.1, 0.2]);
	Worklet.instances[0].port.onmessage?.({ data: audio });
	expect(socket.send).not.toHaveBeenCalled();
	await dictationClient.stop();
	expect(stopTrack).toHaveBeenCalledTimes(1);
	expect(socket.send).not.toHaveBeenCalled();
	await socket.emit({ type: "listening" });
	expect(socket.send.mock.calls.map((call) => call[0])).toEqual([audio.buffer, '{"type":"stop"}']);
	expect(events.filter((event) => event.type === "listening")).toHaveLength(1);
	expect(events.filter((event) => event.type === "engine")).toEqual([
		{ type: "engine", ready: false },
		{ type: "engine", ready: true },
	]);
	off();
});
it.each([
	["off", 1],
	["on", 0],
])("with sounds %s, counts an early word towards stopping on silence %i times", async (sounds, stops) => {
	localStorage.setItem("ao.dictation.sounds", sounds);
	localStorage.setItem("ao.dictation.mode", "auto");
	const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
	const events: DictationEvent[] = [];
	const off = dictationClient.onEvent((event) => events.push(event));
	await dictationClient.start();
	await vi.waitFor(() => expect(events).toContainEqual({ type: "listening" }));
	const socket = Socket.instances[0];
	await socket.emit({ type: "listening" });
	Worklet.instances[0].port.onmessage?.({ data: new Float32Array(800).fill(0.5) });
	for (let i = 0; i < 45; i++) Worklet.instances[0].port.onmessage?.({ data: new Float32Array(800) });
	await new Promise((resolve) => setTimeout(resolve));
	clock.mockRestore();
	expect(socket.send.mock.calls.filter(([data]) => data === '{"type":"stop"}')).toHaveLength(stops);
	off();
});
it("discards queued audio and ignores engine readiness after cancellation", async () => {
	await dictationClient.start();
	await vi.waitFor(() => expect(Worklet.instances).toHaveLength(1));
	const socket = Socket.instances[0];
	Worklet.instances[0].port.onmessage?.({ data: new Float32Array([0.1]) });
	await dictationClient.cancel();
	await socket.emit({ type: "listening" });
	expect(socket.send).not.toHaveBeenCalled();
	expect(stopTrack).toHaveBeenCalledTimes(1);
});
it("stops a microphone whose permission request resolves after cancellation", async () => {
	let granted!: (value: unknown) => void;
	microphone.mockReturnValue(
		new Promise((resolve) => {
			granted = resolve;
		}),
	);
	await dictationClient.start();
	const pending = Socket.instances[0].emit({ type: "listening" });
	await dictationClient.cancel();
	granted({ getTracks: () => [{ stop: stopTrack }] });
	await pending;
	expect(stopTrack).toHaveBeenCalledTimes(1);
});
it("reports permission failure and ignores native callbacks while using Phonon", async () => {
	const events: DictationEvent[] = [];
	const off = dictationClient.onEvent((event) => events.push(event));
	microphone.mockRejectedValue(new Error("Microphone permission denied"));
	await dictationClient.start();
	for (const listener of mocks.nativeListeners) listener({ type: "end", text: "stale" });
	await Socket.instances[0].emit({ type: "listening" });
	expect(events).toEqual([{ type: "error", message: "Microphone permission denied" }]);
	off();
});
it("explains that the saved microphone is not connected, although the browser gives no message", async () => {
	localStorage.setItem("ao.dictation.microphone", "unplugged-headset");
	microphone.mockRejectedValue(Object.assign(new Error(""), { name: "OverconstrainedError" }));
	const events: DictationEvent[] = [];
	const off = dictationClient.onEvent((event) => events.push(event));
	await dictationClient.start();
	await vi.waitFor(() => expect(events).toHaveLength(1));
	expect(microphone).toHaveBeenCalledWith(expect.objectContaining({ audio: expect.objectContaining({ deviceId: { exact: "unplugged-headset" } }) }));
	expect(events).toEqual([{ type: "error", message: "Your selected microphone isn’t connected. Connect it, or choose another in Settings → Dictation." }]);
	off();
});
it("uses the native helper only when native macOS is selected", async () => {
	mocks.get.mockResolvedValue({ data: { selected: "native-macos", models: [] } });
	await dictationClient.start();
	await dictationClient.stop();
	await dictationClient.cancel();
	expect(mocks.nativeStart).toHaveBeenCalledTimes(1);
	expect(mocks.nativeStop).toHaveBeenCalledTimes(1);
	expect(mocks.nativeCancel).toHaveBeenCalledTimes(1);
	expect(Socket.instances).toHaveLength(0);
	expect(microphone).not.toHaveBeenCalled();
});

it("releases permission granted after stop without switching back to listening", async () => {
	let granted!: (value: unknown) => void;
	microphone.mockReturnValue(
		new Promise((resolve) => {
			granted = resolve;
		}),
	);
	const events: DictationEvent[] = [];
	const off = dictationClient.onEvent((event) => events.push(event));
	await dictationClient.start();
	await dictationClient.stop();
	granted({ getTracks: () => [{ stop: stopTrack }] });
	await vi.waitFor(() => expect(stopTrack).toHaveBeenCalledTimes(1));
	await Socket.instances[0].emit({ type: "listening" });
	expect(events).toEqual([{ type: "finishing" }]);
	expect(Socket.instances[0].send).toHaveBeenCalledExactlyOnceWith('{"type":"stop"}');
	off();
});

it("refuses native dictation when there is no desktop bridge, instead of hanging", async () => {
	mocks.get.mockResolvedValue({
		data: { selected: "native-macos", models: [{ id: "native-macos", installed: true }] },
	});
	const bridge = window.ao;
	window.ao = undefined;
	try {
		await expect(dictationClient.start()).rejects.toThrow(/needs the desktop app/);
		expect(mocks.nativeStart).not.toHaveBeenCalled();
	} finally {
		window.ao = bridge;
	}
});
it("finishes a local recording when the window loses focus, and stops listening for that once it ends", async () => {
	const events: DictationEvent[] = [];
	const off = dictationClient.onEvent((event) => events.push(event));
	await dictationClient.start();
	const socket = Socket.instances[0];
	await socket.emit({ type: "listening" });
	await vi.waitFor(() => expect(events).toContainEqual({ type: "listening" }));
	window.dispatchEvent(new Event("blur"));
	await vi.waitFor(() => expect(socket.send).toHaveBeenCalledWith('{"type":"stop"}'));
	expect(events).toContainEqual({ type: "finishing" });
	await socket.emit({ type: "end", text: "Done." });
	socket.send.mockClear();
	window.dispatchEvent(new Event("blur"));
	expect(socket.send).not.toHaveBeenCalled();
	off();
});
it("reports a terminal error when an automatic stop's audio flush is never acknowledged", async () => {
	const events: DictationEvent[] = [];
	const off = dictationClient.onEvent((event) => events.push(event));
	await dictationClient.start();
	const socket = Socket.instances[0];
	await socket.emit({ type: "listening" });
	Worklet.instances[0].port.postMessage = () => {};
	window.dispatchEvent(new Event("blur"));
	await vi.waitFor(
		() => expect(events).toContainEqual({ type: "error", message: "The microphone did not finish. Try recording again." }),
		{ timeout: 3000 },
	);
	off();
});

it("ignores a late migration response after a newer language save", async () => {
	localStorage.setItem("ao.dictation.language", "it-IT");
	resetDictationLanguageCache();
	const unconfigured = { language: "", models: [] } as unknown as DictationStatus;
	let resolveSave!: (status: DictationStatus) => void;
	const save = vi.fn(() => new Promise<DictationStatus>((resolve) => { resolveSave = resolve; }));
	const migrating = migrateDictationLanguage(unconfigured, save);
	await vi.waitFor(() => expect(save).toHaveBeenCalled());
	setDictationLanguage("fr");
	const confirmed = { ...unconfigured, language: "it-IT", languageConfigured: true };
	resolveSave(confirmed);
	await expect(migrating).resolves.toEqual({ language: "it-IT", confirmed });
	expect(dictationLanguagePreference()).toBe("fr");
	expect(localStorage.getItem("ao.dictation.language")).toBe("fr");
});

const openCloud = async () => ({ url: new URL("wss://cloud.test/dictation"), maxDurationSeconds: 300 });

it("ignores Cloud messages it does not know, and lets an error replace the words heard so far", async () => {
	const events: DictationEvent[] = [];
	const unsubscribe = dictationClient.onEvent((event) => events.push(event));
	await dictationClient.start(openCloud);
	const socket = Socket.instances[0];
	const receive = (message: object) => socket.onmessage?.({ data: JSON.stringify(message) });
	await receive({ type: "ready" });
	await receive({ type: "text", text: "partial" });
	await receive({ type: "exit" });
	expect(events).not.toContainEqual({ type: "exit" });
	expect(socket.close).not.toHaveBeenCalled();
	await receive({ type: "error", code: "DICTATION_PROVIDER_FAILED", message: "Failed", text: "" });
	expect(events.filter((event) => event.type === "text")).toEqual([
		{ type: "text", text: "partial" },
		{ type: "text", text: "" },
	]);
	unsubscribe();
});

it("gives up on a Cloud recording that is stopped before the server is ready", async () => {
	vi.useFakeTimers();
	try {
		const events: DictationEvent[] = [];
		const unsubscribe = dictationClient.onEvent((event) => events.push(event));
		await dictationClient.start(openCloud);
		await dictationClient.stop();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(events.at(-1)).toMatchObject({ type: "error" });
		expect(Socket.instances[0].close).toHaveBeenCalled();
		unsubscribe();
	} finally {
		vi.useRealTimers();
	}
});

it.each(["the app loses focus", "the recorder is switched"])("records nothing when %s before the Cloud ticket arrives", async (how) => {
	const events: DictationEvent[] = [];
	const unsubscribe = dictationClient.onEvent((event) => events.push(event));
	let answer!: () => void;
	const starting = dictationClient.start(async () => {
		await new Promise<void>((resolve) => { answer = resolve; });
		return openCloud();
	});
	await vi.waitFor(() => expect(answer).toBeDefined());
	if (how === "the app loses focus") {
		window.dispatchEvent(new Event("blur"));
		expect(events).toEqual([{ type: "superseded" }]);
	} else await dictationClient.cancel();
	window.dispatchEvent(new Event("focus"));
	answer();
	await starting;
	expect(Socket.instances).toHaveLength(0);
	expect(microphone).not.toHaveBeenCalled();
	unsubscribe();
});

it("releases a Cloud microphone that opens after the user left, and allows for the system's own prompt", async () => {
	vi.useFakeTimers();
	try {
		const events: DictationEvent[] = [];
		const unsubscribe = dictationClient.onEvent((event) => events.push(event));
		const open = async (comesBack: boolean) => {
			let allow!: (stream: unknown) => void;
			microphone.mockReturnValueOnce(new Promise((resolve) => { allow = resolve; }));
			await dictationClient.start(openCloud);
			const socket = Socket.instances.at(-1)!;
			await socket.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
			window.dispatchEvent(new Event("blur"));
			allow({ getTracks: () => [{ stop: stopTrack }] });
			await vi.advanceTimersByTimeAsync(500);
			if (comesBack) window.dispatchEvent(new Event("focus"));
			await vi.advanceTimersByTimeAsync(600);
			return socket;
		};
		const left = await open(false);
		expect(stopTrack).toHaveBeenCalledTimes(1);
		expect(left.send.mock.calls.every(([data]) => typeof data === "string")).toBe(true);
		expect(Worklet.instances).toHaveLength(0);
		expect(events).toEqual([{ type: "superseded" }]);

		await open(true);
		expect(events.at(-1)).toEqual({ type: "listening" });
		unsubscribe();
	} finally {
		vi.useRealTimers();
	}
});

it("sends no more audio and releases the microphone when a running Cloud recording is cancelled", async () => {
	await dictationClient.start(openCloud);
	const socket = Socket.instances[0];
	await socket.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
	await vi.waitFor(() => expect(Worklet.instances).toHaveLength(1));
	const speak = () => Worklet.instances[0].port.onmessage?.({ data: new Float32Array(800).fill(0.5) });
	speak();
	const audio = () => socket.send.mock.calls.filter(([data]) => typeof data !== "string").length;
	expect(audio()).toBe(1);
	await dictationClient.cancel();
	speak();
	expect(audio()).toBe(1);
	expect(stopTrack).toHaveBeenCalled();
});
