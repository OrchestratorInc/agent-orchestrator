import { AudioModule, type AudioStream } from "expo-audio";
import { AoError } from "../../../shared/telemetry/ao-error";
import { httpBase, type ServerConfig } from "../config";
import { openDeviceInput } from "../deviceInput";
import { getDeviceVoiceProvider } from "./deviceProvider";
import { getDesktopDictationTarget } from "./dictationSettings";
import type { VoiceCallbacks, VoiceProvider } from "./types";

const SAMPLE_RATE = 16_000;
const MAX_CAPTURE_BYTES = SAMPLE_RATE * 4 * 299;
const CONNECT_TIMEOUT_MS = 1500;
const ENGINE_REFUSAL_MS = 400;
const LAST_BUFFER_MS = 250;
const FINISH_TIMEOUT_MS = 60_000;
const UNREACHABLE_RETRY_MS = 30_000;

type Run = {
	cb: VoiceCallbacks;
	socket?: WebSocket;
	stream?: AudioStream;
	subscription?: { remove(): void };
	timer?: ReturnType<typeof setTimeout>;
	rejectConnect?: (error: Error) => void;
	queue: ArrayBuffer[];
	capturedBytes: number;
	opened: boolean;
	engineReady: boolean;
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
): VoiceProvider {
	let active: Run | null = null;
	let generation = 0;
	let microphoneStart: Promise<void> = Promise.resolve();
	let unreachable: { cfg: ServerConfig; until: number } | null = null;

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
		run.queue = [];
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

	function pump(run: Run) {
		if (active !== run || !run.engineReady || !run.socket) return;
		try {
			for (const block of run.queue.splice(0)) run.socket.send(block);
			if (run.stopping && run.microphoneClosed) run.socket.send(JSON.stringify({ type: "stop" }));
		} catch {
			lose(run, "Could not send audio to the desktop.");
		}
	}

	function finishCapture(run: Run) {
		if (active !== run || run.microphoneClosed) return;
		clearTimeout(run.timer);
		closeMicrophone(run);
		run.timer = setTimeout(() => lose(run, "The desktop took too long to finish the transcript."), FINISH_TIMEOUT_MS);
		pump(run);
	}

	function stopRun(run: Run) {
		if (run.stopping) return;
		run.stopping = true;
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
			run.engineReady = true;
			pump(run);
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

	function connect(run: Run, cfg: ServerConfig): Promise<void> {
		return new Promise((resolve, reject) => {
			run.rejectConnect = reject;
			run.timer = setTimeout(() => lose(run, "The desktop did not answer."), CONNECT_TIMEOUT_MS);
			const socket = openDeviceInput(cfg, `${httpBase(cfg).replace(/^http/, "ws")}/api/v1/dictation/stream`);
			run.socket = socket;
			socket.onopen = () => {
				if (active !== run) return;
				run.opened = true;
				clearTimeout(run.timer);
				// Engine refusals follow the upgrade; model loading can take longer than this.
				run.timer = setTimeout(resolve, ENGINE_REFUSAL_MS);
			};
			socket.onmessage = ({ data }) => {
				receive(run, data);
				if (active === run && run.engineReady && !run.ready) {
					clearTimeout(run.timer);
					resolve();
				}
			};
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
			run.queue.push(data);
			run.capturedBytes += data.byteLength;
			run.cb.onLevel?.(inputLevel(new Float32Array(data)));
			pump(run);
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
		available: () => device.available(),
		language: () => device.language(),
		requestPermission: () => device.requestPermission(),
		checkPermission: () => device.checkPermission(),

		async start(cb, opts) {
			abortRun();
			const started = generation;
			await microphoneStart;
			if (started !== generation) return;
			const cfg = target();
			if (!cfg || (unreachable?.cfg === cfg && Date.now() < unreachable.until)) return device.start(cb, opts);
			unreachable = null;
			const run: Run = {
				cb,
				queue: [],
				capturedBytes: 0,
				opened: false,
				engineReady: false,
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
				return device.start(cb, opts);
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
