import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { appI18n } from "../i18n";
import { aoBridge } from "./bridge";
import { apiClient, getApiBaseUrl } from "./api-client";
import type { DictationEvent } from "../../shared/dictation";
import { checkDictationInput } from "./dictation-preflight";
import {
	dictationLanguageForModel,
	dictationMicrophoneId,
	dictationMode,
	dictationStopAfterSilenceMs,
	migrateDictationLanguage,
} from "./dictation-preferences";
import { dictationSoundsEnabled } from "./dictation-sound";
import workletURL from "./dictation-worklet.js?url&no-inline";

const listeners = new Set<(event: DictationEvent) => void>();
let bridgeUnsubscribe: (() => void) | undefined;
let active: { nativeRun?: number; listeningSeen?: boolean; tinyAsrFallback?: () => void; tinyAsrFailed?: boolean; stop(): Promise<void>; cancel(): void } | undefined;
let generation = 0;
let finishRequested = false;
const emit = (event: DictationEvent) => {
	for (const listener of listeners) listener(event);
};

function captureFailure(error: unknown): string {
	if (error instanceof Error && error.name === "OverconstrainedError")
		return appI18n.t("dictation.microphoneNotConnected", { settings: appI18n.t("settings.title"), dictation: appI18n.t("settings.dictation") });
	return (error instanceof Error && error.message) || appI18n.t("dictation.microphoneFailed");
}

/** Native macOS dictation runs in the desktop app's helper; a plain browser has no bridge to it. */
export function nativeDictationAvailable(): boolean {
	return typeof window !== "undefined" && Boolean(window.ao);
}

export const dictationClient = {
	/**
	 * Asks macOS for the speech and microphone access native dictation needs,
	 * showing its prompts now. Always granted off macOS and for local models.
	 */
	authorize() {
		return aoBridge.dictation.authorize();
	},
	onEvent(listener: (event: DictationEvent) => void) {
		listeners.add(listener);
		if (!bridgeUnsubscribe) {
			bridgeUnsubscribe = aoBridge.dictation.onEvent((event) => {
				if (active?.nativeRun === undefined || active.nativeRun !== event.run) return;
				if (event.type === "listening") {
					active.listeningSeen = true;
					active.tinyAsrFailed = false;
					active.tinyAsrFallback = undefined;
				}
				if (!active.listeningSeen && (event.type === "error" || event.type === "exit") && active.tinyAsrFallback) {
					const fallback = active.tinyAsrFallback;
					active.tinyAsrFallback = undefined;
					active.tinyAsrFailed = true;
					fallback();
					return;
				}
				if (event.type === "exit" && active.tinyAsrFailed && !active.listeningSeen) return;
				emit(event);
			});
		}
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) {
				bridgeUnsubscribe?.();
				bridgeUnsubscribe = undefined;
			}
		};
	},
	async start() {
		active?.cancel();
		active = undefined;
		const started = ++generation;
		finishRequested = false;
		const base = new URL(getApiBaseUrl() || window.location.origin);
		if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname))
			throw new AoError("DICTATION_LOCAL_DAEMON_REQUIRED", "Dictation requires the local desktop daemon.");
		const { data, error } = await apiClient.GET("/api/v1/dictation");
		if (started !== generation) return;
		if (error || !data) throw new AoError("DICTATION_STATUS_LOAD_FAILED", "Could not load dictation settings.");
		const { language: sharedLanguage } = await migrateDictationLanguage(data, async (next) => {
			const saved = await apiClient.POST("/api/v1/dictation", { body: { action: "language", language: next, ifUnset: true } });
			return saved.error ? undefined : saved.data;
		});
		if (started !== generation) return;
		const selectedModel = data.models?.find((model) => model.id === data.selected);
		const language = dictationLanguageForModel(sharedLanguage, selectedModel);
		// Path without Installed: the pack is downloaded but the runner may
		// be gone; starting then fails over to Apple dictation below instead
		// of reporting the selected model missing.
		const tinyAsrModel = data.selected.startsWith("tinyasr/")
			? data.models.find((model) => model.id === data.selected && model.path)
			: undefined;
		if (data.selected === "native-macos" || tinyAsrModel) {
			if (!nativeDictationAvailable())
				throw new AoError("DICTATION_NATIVE_DESKTOP_REQUIRED", "macOS dictation needs the desktop app. Choose a downloaded model in Settings → Dictation.");
			const access = await aoBridge.dictation.authorize();
			if (started !== generation) return;
			if (finishRequested) return;
			if (!access.granted) throw new AoError("DICTATION_ACCESS_DENIED", access.message ?? "Dictation is not available.");
			active = {
				nativeRun: started,
				tinyAsrFallback: tinyAsrModel ? () => void fallBackToNative() : undefined,
				stop: () => aoBridge.dictation.stop(),
				cancel: () => {
					void aoBridge.dictation.cancel();
				},
			};
			const fallBackToNative = async (): Promise<boolean> => {
				if (active) active.tinyAsrFallback = undefined;
				if (started !== generation || finishRequested) return false;
				const nativeAccess = await aoBridge.dictation.authorize();
				if (started !== generation || finishRequested || !nativeAccess.granted) return false;
				return aoBridge.dictation.start(started, { onDeviceOnly: true, ...(language ? { language } : {}) });
			};
			const accepted = await aoBridge.dictation.start(
				started,
				tinyAsrModel ? { tinyAsrModelPath: tinyAsrModel.path, tinyAsrRunnerPath: data.tinyasrRunnerPath } : { onDeviceOnly: true, ...(language ? { language } : {}) },
			);
			if (started !== generation) return;
			if (!accepted && tinyAsrModel) {
				const fellBack = await fallBackToNative();
				if (started !== generation) return;
				if (fellBack) {
					if (finishRequested) await active?.stop();
					return;
				}
			}
			if (!accepted) {
				active = undefined;
				throw new AoError("DICTATION_START_FAILED", "Dictation is not available.");
			}
			if (finishRequested) await active?.stop();
			return;
		}
		if (!data.models.some((model) => model.id === data.selected && model.installed))
			throw new AoError("DICTATION_MODEL_REQUIRED", "Install a model in Settings → Dictation first.");
		const preflight = await checkDictationInput();
		if (started !== generation) return;
		if (!preflight.ok) throw new AoError("DICTATION_INPUT_UNAVAILABLE", preflight.message);
		base.pathname = "/api/v1/dictation/stream";
		base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
		base.search = "";
		base.hash = "";
		// The daemon passes this to the worker's decoder. Always sent: an empty
		// value asks for automatic detection, so a preference changed by another
		// client between this snapshot and the socket opening cannot override it.
		base.searchParams.set("language", language ?? "");
		const socket = new WebSocket(base);
		let stream: MediaStream | undefined;
		let context: AudioContext | undefined;
		let node: AudioWorkletNode | undefined;
		let finished = false;
		let stopping = false;
		let engineReady = false;
		let stopAfterFlush = false;
		let stopSent = false;
		let loadingAnnounced = false;
		let detectSpeechAfter = 0;
		let queued: ArrayBuffer[] = [];
		let queuedBytes = 0;
		let capturedBytes = 0;
		let pumpTimer: number | undefined;
		let flush: (() => void) | undefined;
		const timer = window.setTimeout(() => fail("Dictation timed out. Try again."), 7 * 60_000);
		let recordTimer: number | undefined;
		let onBlur: (() => void) | undefined;
		const releaseMicrophone = () => {
			stream?.getTracks().forEach((track) => track.stop());
			stream = undefined;
			node?.disconnect();
			node = undefined;
			if (context && context.state !== "closed") void context.close().catch(() => {});
			context = undefined;
			window.clearTimeout(recordTimer);
		};
		const cleanup = () => {
			finished = true;
			if (onBlur) window.removeEventListener("blur", onBlur);
			onBlur = undefined;
			const pendingFlush = flush;
			flush = undefined;
			pendingFlush?.();
			window.clearTimeout(timer);
			window.clearTimeout(pumpTimer);
			queued = [];
			queuedBytes = 0;
			releaseMicrophone();
			socket.close();
		};
		const fail = (message: string) => {
			if (finished || started !== generation) return;
			cleanup();
			emit({ type: "error", message });
		};
		// Capture can begin before inference is ready. Keep audio ordered and bounded.
		const pump = () => {
			window.clearTimeout(pumpTimer);
			if (finished || !engineReady || socket.readyState !== WebSocket.OPEN) return;
			try {
				while (queued.length && socket.bufferedAmount < 512 * 1024) {
					const block = queued.shift()!;
					queuedBytes -= block.byteLength;
					socket.send(block);
				}
				if (queued.length) pumpTimer = window.setTimeout(pump, 10);
				else if (stopAfterFlush && !stopSent) {
					stopSent = true;
					socket.send(JSON.stringify({ type: "stop" }));
				}
			} catch {
				fail("Could not send microphone audio.");
			}
		};
		// An automatic stop (the recording limit, leaving the app) has no caller to
		// observe its rejection: the run is already cleaned up by then, which fail()
		// treats as finished. Deliver the terminal event here so the composer leaves
		// "Transcribing" and keeps the words it has.
		const stopAutomatically = () => {
			void session.stop().catch((error: unknown) => {
				emit({ type: "error", message: error instanceof Error ? error.message : "The microphone did not finish. Try recording again." });
			});
		};
		const session = {
			async stop() {
				if (stopping || finished) return;
				stopping = true;
				emit({ type: "finishing" });
				try {
					if (node)
						await new Promise<void>((resolve, reject) => {
							const timeout = window.setTimeout(() => {
								flush = undefined;
								reject(new AoError("DICTATION_FINISH_TIMEOUT", "The microphone did not finish. Try recording again."));
							}, 1000);
							flush = () => {
								window.clearTimeout(timeout);
								resolve();
							};
							node!.port.postMessage("flush");
						});
				} catch (error) {
					cleanup();
					throw error;
				} finally {
					releaseMicrophone();
				}
				if (finished) return;
				stopAfterFlush = true;
				pump();
			},
			cancel: cleanup,
		};
		active = session;
		socket.onerror = () => fail("Could not connect to the local speech engine.");
		socket.onclose = () => {
			if (!finished) fail("Local dictation disconnected. Try again.");
		};
		socket.onmessage = ({ data: message }: MessageEvent<string>) => {
			if (finished || started !== generation) return;
			try {
				const event: DictationEvent = JSON.parse(message);
				if (event.type === "listening") {
					engineReady = true;
					pump();
					if (loadingAnnounced) emit({ type: "engine", ready: true });
					return;
				}
				if (event.type === "end" || event.type === "error") cleanup();
				emit(event);
			} catch {
				fail("Invalid response from the local speech engine.");
			}
		};
		const capture = async () => {
			const deviceId = dictationMicrophoneId();
			stream = await navigator.mediaDevices.getUserMedia({
				audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
				video: false,
			});
			if (finished || stopping || started !== generation) {
				releaseMicrophone();
				return;
			}
			context = new AudioContext({ sampleRate: 16000 });
			if (context.sampleRate !== 16000) throw new AoError("DICTATION_UNSUPPORTED_SAMPLE_RATE", "This microphone does not support 16 kHz recording.");
			await context.audioWorklet.addModule(workletURL);
			if (finished || stopping || started !== generation) {
				releaseMicrophone();
				return;
			}
			node = new AudioWorkletNode(context, "ao-dictation");
			// Automatic mode finishes on silence; an explicit stop-after-silence does the same in any mode.
			const silenceMs = dictationStopAfterSilenceMs() || (dictationMode() === "auto" ? 2000 : 0);
			let silentMs = 0;
			let spoke = false;
			let autoStopped = false;
			node.port.onmessage = ({ data: block }: MessageEvent<Float32Array | "flushed">) => {
				if (block === "flushed") {
					flush?.();
					flush = undefined;
					return;
				}
				if (finished || started !== generation) return;
				capturedBytes += block.byteLength;
				if (capturedBytes > 16000 * 4 * 300 || queuedBytes + block.byteLength > 16000 * 4 * 300) {
					fail("Dictation is limited to five minutes.");
					return;
				}
				const copy = new Float32Array(block).buffer;
				queued.push(copy);
				queuedBytes += copy.byteLength;
				pump();
				const rms = Math.sqrt(block.reduce((sum, sample) => sum + sample * sample, 0) / block.length);
				emit({ type: "levels", values: [Math.min(1, Math.max(0, (20 * Math.log10(Math.max(rms, 1e-6)) + 60) / 50))] });
				if (rms > 0.012 && performance.now() >= detectSpeechAfter) {
					spoke = true;
					silentMs = 0;
				} else if (spoke && silenceMs > 0 && !autoStopped) {
					silentMs += 50;
					if (silentMs >= silenceMs) {
						autoStopped = true;
						stopAutomatically();
					}
				}
			};
			context.createMediaStreamSource(stream).connect(node);
			node.connect(context.destination);
			await context.resume();
			if (finished || stopping || started !== generation) return;
			if (finishRequested) {
				await session.stop();
				return;
			}
			recordTimer = window.setTimeout(stopAutomatically, 299_000);
			// Leaving the app finishes dictation, as it does for the native helper (see main.ts). Armed only now,
			// so the system's first-use microphone prompt, which takes focus, cannot end it.
			onBlur = stopAutomatically;
			window.addEventListener("blur", onBlur);
			if (dictationSoundsEnabled()) detectSpeechAfter = performance.now() + 250;
			emit({ type: "listening" });
			if (!engineReady) {
				loadingAnnounced = true;
				emit({ type: "engine", ready: false });
			}
		};
		if (finishRequested) void session.stop().catch((error) => fail(error.message));
		else
			void capture().catch((error: unknown) => fail(captureFailure(error)));
	},
	async stop() {
		finishRequested = true;
		await active?.stop();
	},
	async cancel() {
		generation += 1;
		active?.cancel();
		active = undefined;
	},
};
