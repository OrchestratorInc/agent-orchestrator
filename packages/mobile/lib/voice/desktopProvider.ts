import { AudioModule, type AudioStream } from "expo-audio";
import { AoError } from "../../../shared/telemetry/ao-error";
import { httpBase, type ServerConfig } from "../config";
import { openDeviceInput } from "../deviceInput";
import { getDeviceVoiceProvider } from "./deviceProvider";
import { getDesktopDictationTarget, subscribeDesktopDictation } from "./dictationSettings";
import type { VoiceCallbacks, VoiceMode, VoiceProvider } from "./types";

const SAMPLE_RATE = 16_000;
const MAX_CAPTURE_BYTES = SAMPLE_RATE * 4 * 299;
const CONNECT_TIMEOUT_MS = 1500;
const MODEL_WAIT_MS = 400;
const MODEL_LOAD_TIMEOUT_MS = 60_000;
const LAST_BUFFER_MS = 250;
const FINISH_TIMEOUT_MS = 60_000;
const UNREACHABLE_RETRY_MS = 30_000;

type Run = {
	cb: VoiceCallbacks;
	socket?: WebSocket;
	stream?: AudioStream;
	subscription?: { remove(): void };
	timer?: ReturnType<typeof setTimeout>;
	resolveConnect?: () => void;
	rejectConnect?: (error: Error) => void;
	capturedBytes: number;
	opened: boolean;
	listening: boolean;
	ready: boolean;
	stopping: boolean;
	microphoneClosed: boolean;
	lost?: string;
	text: string;
};

function inputLevel(samples: Float32Array): number {
	let sum = 0;
	for (const sample of samples) sum += sample * sample;
	const rms = Math.sqrt(sum / Math.max(1, samples.length));
	return Math.min(1, Math.max(0, (20 * Math.log10(Math.max(rms, 1e-6)) + 60) / 50));
}

export function createDesktopVoiceProvider(
	device: VoiceProvider,
	target: () => ServerConfig | null = getDesktopDictationTarget,
	subscribe: (listener: () => void) => () => void = subscribeDesktopDictation,
): VoiceProvider {
	let active: Run | null = null;
	let generation = 0;
	let microphoneStart: Promise<void> = Promise.resolve();
	let unreachable: { cfg: ServerConfig; until: number } | null = null;
	let warming: ServerConfig | null = null;
	let microphoneGranted = false;
	const listeners = new Set<() => void>();

	function usableTarget(): ServerConfig | null {
		const cfg = target();
		if (!cfg || !device.available()) return cfg;
		const skipped = warming === cfg || (unreachable?.cfg === cfg && Date.now() < unreachable.until);
		return skipped ? null : cfg;
	}

	async function microphonePermission(prompt: boolean): Promise<boolean> {
		if (microphoneGranted) return true;
		try {
			microphoneGranted = (await AudioModule.getRecordingPermissionsAsync()).granted;
			if (!microphoneGranted && prompt) microphoneGranted = (await AudioModule.requestRecordingPermissionsAsync()).granted;
		} catch {
			return false;
		}
		return microphoneGranted;
	}

	async function startPhone(started: number, cb: VoiceCallbacks, opts?: { mode?: VoiceMode }, failed?: { cfg: ServerConfig; reason?: string; loading: boolean }) {
		if (!device.available()) return cb.onError(failed?.reason ?? "Speech recognition is unavailable on this phone.");
		const granted = await device.requestPermission();
		if (started !== generation) return;
		if (!granted) {
			if (failed && !failed.loading) unreachable = { cfg: failed.cfg, until: Date.now() + UNREACHABLE_RETRY_MS };
			return cb.onDenied();
		}
		return device.start(cb, opts);
	}

	function closeMicrophone(run: Run) {
		run.microphoneClosed = true;
		run.subscription?.remove();
		run.subscription = undefined;
		run.stream?.stop();
		run.stream = undefined;
	}

	function release(run: Run) {
		if (active === run) active = null;
		clearTimeout(run.timer);
		closeMicrophone(run);
		run.rejectConnect?.(new AoError("DICTATION_CANCELLED", "Dictation was cancelled."));
		run.socket?.close();
	}

	function lose(run: Run, message: string) {
		if (active !== run) return;
		run.lost ??= message;
		run.rejectConnect?.(new AoError("DICTATION_DESKTOP_UNAVAILABLE", message));
		if (!run.ready) return;
		release(run);
		if (run.text) run.cb.onFinal(run.text);
		run.cb.onError(message);
	}

	function send(run: Run, data: ArrayBuffer | string) {
		try {
			run.socket?.send(data);
		} catch {
			lose(run, "Could not send audio to the desktop.");
		}
	}

	function finishCapture(run: Run) {
		if (active !== run || run.microphoneClosed) return;
		clearTimeout(run.timer);
		closeMicrophone(run);
		run.timer = setTimeout(() => lose(run, "The desktop took too long to finish the transcript."), FINISH_TIMEOUT_MS);
		send(run, JSON.stringify({ type: "stop" }));
	}

	function stopRun(run: Run) {
		if (run.stopping) return;
		run.stopping = true;
		run.cb.onTranscribing?.();
		run.timer = setTimeout(() => finishCapture(run), LAST_BUFFER_MS);
	}

	function receive(run: Run, data: unknown) {
		if (active !== run) return;
		let event: { type?: string; text?: string; message?: string };
		try {
			event = JSON.parse(String(data));
		} catch {
			lose(run, "The desktop sent an invalid dictation response.");
			return;
		}
		if (event.type === "listening") {
			run.listening = true;
			if (!run.ready) clearTimeout(run.timer);
			run.resolveConnect?.();
		} else if (event.type === "text") {
			run.text = event.text?.trim() ?? "";
			run.cb.onPartial(run.text);
		} else if (event.type === "end") {
			release(run);
			run.cb.onFinal((event.text ?? run.text).trim());
		} else if (event.type === "error") {
			lose(run, event.message || "Desktop dictation failed.");
		}
	}

	// The socket stays open so the phone learns when the model has loaded and the desktop can be used.
	function warmUp(run: Run, cfg: ServerConfig) {
		const socket = run.socket;
		if (!socket) return;
		run.socket = undefined;
		warming = cfg;
		const finish = () => {
			clearTimeout(timer);
			if (warming === cfg) warming = null;
			socket.onmessage = socket.onerror = socket.onclose = null;
			socket.close();
			for (const listener of [...listeners]) listener();
		};
		const timer = setTimeout(finish, MODEL_LOAD_TIMEOUT_MS);
		socket.onmessage = socket.onerror = socket.onclose = finish;
		run.rejectConnect?.(new AoError("DICTATION_DESKTOP_UNAVAILABLE", "The desktop is loading its model."));
	}

	function awaitModel(run: Run, cfg: ServerConfig) {
		if (active !== run || run.listening || run.lost) return;
		if (device.available()) warmUp(run, cfg);
		else run.timer = setTimeout(() => lose(run, "The desktop took too long to load its model."), MODEL_LOAD_TIMEOUT_MS);
	}

	function connect(run: Run, cfg: ServerConfig): Promise<void> {
		return new Promise((resolve, reject) => {
			run.resolveConnect = resolve;
			run.rejectConnect = reject;
			run.timer = setTimeout(() => lose(run, "The desktop did not answer."), CONNECT_TIMEOUT_MS);
			const socket = openDeviceInput(cfg, `${httpBase(cfg).replace(/^http/, "ws")}/api/v1/dictation/stream`);
			run.socket = socket;
			socket.onopen = () => {
				// Android ignores close() until the socket opens, and an open one keeps the desktop's engine reserved.
				if (active !== run) return socket.close();
				run.opened = true;
				clearTimeout(run.timer);
				run.timer = setTimeout(() => awaitModel(run, cfg), MODEL_WAIT_MS);
			};
			socket.onmessage = ({ data }) => receive(run, data);
			socket.onerror = () => lose(run, "The connection to the desktop was lost.");
			socket.onclose = () => lose(run, "The connection to the desktop was lost.");
		});
	}

	async function capture(run: Run): Promise<void> {
		const stream = new AudioModule.AudioStream({ sampleRate: SAMPLE_RATE, channels: 1, encoding: "float32" });
		run.stream = stream;
		run.subscription = stream.addListener("audioStreamBuffer", ({ data, sampleRate, channels }) => {
			if (active !== run) return;
			if (sampleRate !== SAMPLE_RATE || channels !== 1) {
				lose(run, "This microphone does not support 16 kHz mono recording.");
				return;
			}
			send(run, data);
			if (active !== run) return;
			run.capturedBytes += data.byteLength;
			run.cb.onLevel?.(inputLevel(new Float32Array(data)));
			if (run.stopping) finishCapture(run);
			else if (run.capturedBytes >= MAX_CAPTURE_BYTES) stopRun(run);
		});
		await stream.start();
		if (active !== run) {
			stream.stop();
			return;
		}
		if (run.lost || stream.sampleRate !== SAMPLE_RATE || stream.channels !== 1) {
			throw new AoError("DICTATION_DESKTOP_UNAVAILABLE", run.lost ?? "This microphone does not support 16 kHz mono recording.");
		}
	}

	function abortRun() {
		generation++;
		if (active) release(active);
	}

	return {
		id: "desktop",
		available: () => target() !== null || device.available(),
		onAvailabilityChange(listener) {
			const unsubscribe = subscribe(listener);
			listeners.add(listener);
			return () => {
				unsubscribe();
				listeners.delete(listener);
			};
		},
		language: () => device.language(),
		async requestPermission() {
			if (!usableTarget()) return device.requestPermission();
			if (await microphonePermission(false)) return true;
			if (!(await microphonePermission(true))) return false;
			// Asked now so iOS shows both dialogs on the first tap; the desktop works even if this one is refused.
			if (device.available()) await device.requestPermission();
			return true;
		},
		checkPermission: () => (usableTarget() ? microphonePermission(false) : device.checkPermission()),

		async start(cb, opts) {
			abortRun();
			const started = generation;
			await microphoneStart;
			if (started !== generation) return;
			const cfg = usableTarget();
			if (!cfg) return startPhone(started, cb, opts);
			unreachable = null;
			const run: Run = {
				cb,
				capturedBytes: 0,
				opened: false,
				listening: false,
				ready: false,
				stopping: false,
				microphoneClosed: false,
				text: "",
			};
			active = run;
			try {
				await connect(run, cfg);
				const capturing = capture(run);
				microphoneStart = capturing.catch(() => {});
				await capturing;
			} catch {
				if (started !== generation) return;
				if (!run.opened) unreachable = { cfg, until: Date.now() + UNREACHABLE_RETRY_MS };
				release(run);
				return startPhone(started, cb, opts, { cfg, reason: run.lost, loading: warming === cfg });
			}
			if (active !== run) return;
			run.ready = true;
			cb.onReady();
		},

		stop() {
			if (active) stopRun(active);
			else device.stop();
		},

		abort() {
			abortRun();
			device.abort();
		},
	};
}

let shared: VoiceProvider | null = null;

export function getVoiceProvider(): VoiceProvider {
	shared ??= createDesktopVoiceProvider(getDeviceVoiceProvider());
	return shared;
}
