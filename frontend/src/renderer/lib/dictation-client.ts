import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { appI18n } from "../i18n";
import { aoBridge } from "./bridge";
import { apiClient, getApiBaseUrl } from "./api-client";
import type { DictationServerMessage } from "../../../../packages/cloud-client/src/types";
import type { DictationEvent } from "../../shared/dictation";
import { openDirectDictation, type DictationConnection, type DirectDictation } from "./dictation-direct";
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
let active: { nativeRun?: number; stop(): Promise<void>; cancel(): void } | undefined;
let generation = 0;

/**
 * Opens one Cloud recording: its ticketed WebSocket address and the longest it may run. With direct, audio goes
 * straight to the provider and that address only times the recording.
 */
type OpenCloudDictation = () => Promise<{ url: URL; maxDurationSeconds: number; direct?: DirectDictation }>;

function toPcm16(block: ArrayBuffer): ArrayBuffer {
	const samples = new Float32Array(block);
	const pcm = new ArrayBuffer(samples.length * 2);
	const view = new DataView(pcm);
	samples.forEach((sample, index) => view.setInt16(index * 2, Math.max(-1, Math.min(1, sample)) * 32767, true));
	return pcm;
}

let finishRequested = false;
const emit = (event: DictationEvent) => {
	for (const listener of listeners) listener(event);
};

function captureFailure(error: unknown): string {
	if (error instanceof Error && error.name === "OverconstrainedError")
		return appI18n.t("dictation.microphoneNotConnected", { settings: appI18n.t("settings.title"), dictation: appI18n.t("settings.dictation") });
	return (error instanceof Error && error.message) || appI18n.t("dictation.microphoneFailed");
}

/** Follows whether the user is in the app, until released. */
function followPresence() {
	let away = false;
	let returned: (() => void) | undefined;
	const onBlur = () => {
		away = true;
	};
	const onFocus = () => {
		away = false;
		returned?.();
	};
	window.addEventListener("blur", onBlur);
	window.addEventListener("focus", onFocus);
	return {
		/** Allows a moment to come back: the system's first-use microphone prompt takes focus too. */
		async present() {
			if (away)
				await new Promise<void>((resolve) => {
					returned = resolve;
					window.setTimeout(resolve, 1000);
				});
			return !away;
		},
		release() {
			window.removeEventListener("blur", onBlur);
			window.removeEventListener("focus", onFocus);
		},
	};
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
		const unsubscribe = aoBridge.dictation.onEvent((event) => {
			if (active?.nativeRun !== undefined && active.nativeRun === event.run) listener(event);
		});
		return () => {
			listeners.delete(listener);
			unsubscribe();
		};
	},
	async start(openCloud?: OpenCloudDictation) {
		active?.cancel();
		active = undefined;
		const started = ++generation;
		finishRequested = false;
		if (openCloud) {
			// Leaving the app before Cloud answers withdraws the start, so it never records in the background.
			const leave = () => {
				if (started !== generation) return;
				generation += 1;
				emit({ type: "superseded" });
			};
			window.addEventListener("blur", leave);
			try {
				const preflight = await checkDictationInput();
				if (started !== generation) return;
				if (!preflight.ok) throw new AoError("DICTATION_INPUT_UNAVAILABLE", preflight.message);
				const { url, maxDurationSeconds, direct } = await openCloud();
				if (started !== generation) return;
				this.record(url, started, maxDurationSeconds, direct);
			} finally {
				window.removeEventListener("blur", leave);
			}
			return;
		}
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
		if (data.selected === "native-macos") {
			if (!nativeDictationAvailable())
				throw new AoError("DICTATION_NATIVE_DESKTOP_REQUIRED", "macOS dictation needs the desktop app. Choose a downloaded model in Settings → Dictation.");
			const access = await aoBridge.dictation.authorize();
			if (started !== generation) return;
			if (!access.granted) throw new AoError("DICTATION_ACCESS_DENIED", access.message ?? "Dictation is not available.");
			active = {
				nativeRun: started,
				stop: () => aoBridge.dictation.stop(),
				cancel: () => {
					void aoBridge.dictation.cancel();
				},
			};
			const accepted = await aoBridge.dictation.start(started, { onDeviceOnly: true, ...(language ? { language } : {}) });
			if (started !== generation) return;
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
		this.record(base, started);
	},
	record(base: URL, started: number, cloudSeconds?: number, direct?: DirectDictation) {
		const cloud = cloudSeconds !== undefined;
		const socket: DictationConnection | WebSocket = direct ? openDirectDictation(base, direct) : new WebSocket(base);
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
		let endTimer: number | undefined;
		let onBlur: (() => void) | undefined;
		const presence = cloud ? followPresence() : undefined;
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
			presence?.release();
			const pendingFlush = flush;
			flush = undefined;
			pendingFlush?.();
			window.clearTimeout(timer);
			window.clearTimeout(pumpTimer);
			window.clearTimeout(endTimer);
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
		const failUnlessFinishedIn = (ms: number) => {
			if (!cloud) return;
			window.clearTimeout(endTimer);
			endTimer = window.setTimeout(() => fail(appI18n.t("dictation.cloudNotFinished")), ms);
		};
		// Capture can begin before inference is ready. Keep audio ordered and bounded.
		const pump = () => {
			window.clearTimeout(pumpTimer);
			if (finished || !engineReady || socket.readyState !== WebSocket.OPEN) return;
			try {
				while (queued.length && socket.bufferedAmount < 512 * 1024) {
					const block = queued.shift()!;
					queuedBytes -= block.byteLength;
					socket.send(cloud ? toPcm16(block) : block);
				}
				if (queued.length) pumpTimer = window.setTimeout(pump, 10);
				else if (stopAfterFlush && !stopSent) {
					stopSent = true;
					socket.send(JSON.stringify({ type: "stop" }));
					failUnlessFinishedIn(10_000);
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
				// Covers a server that never gets ready and audio that cannot be sent; sending "stop" shortens it.
				failUnlessFinishedIn(30_000);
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
			cancel: () => {
				if (cloud && !finished && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "cancel" }));
				cleanup();
			},
		};
		active = session;
		socket.onerror = () => fail(cloud ? appI18n.t("dictation.cloudConnectFailed") : "Could not connect to the local speech engine.");
		socket.onclose = () => {
			if (!finished) fail(cloud ? appI18n.t("dictation.cloudDisconnected") : "Local dictation disconnected. Try again.");
		};
		socket.onmessage = ({ data: message }: MessageEvent<string>) => {
			if (finished || started !== generation) return;
			try {
				const event: DictationEvent | Extract<DictationServerMessage, { type: "ready" | "error" }> = JSON.parse(message);
				// The contract may gain message types; this version ignores those it does not know.
				if (cloud && !["ready", "text", "end", "error"].includes(event.type)) return;
				if (event.type === "listening" || event.type === "ready") {
					engineReady = true;
					pump();
					if (loadingAnnounced) emit({ type: "engine", ready: true });
					return;
				}
				if (event.type === "end" || event.type === "error") cleanup();
				if (event.type === "error" && "text" in event) emit({ type: "text", text: event.text });
				emit(event);
			} catch {
				fail(cloud ? appI18n.t("dictation.cloudDisconnected") : "Invalid response from the local speech engine.");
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
			if (presence) {
				const present = await presence.present();
				if (finished || stopping || started !== generation) {
					releaseMicrophone();
					return;
				}
				if (!present) {
					session.cancel();
					emit({ type: "superseded" });
					return;
				}
				presence.release();
				onBlur = stopAutomatically;
				window.addEventListener("blur", onBlur);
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
			recordTimer = window.setTimeout(stopAutomatically, Math.min(299, cloudSeconds ?? 299) * 1000);
			// Leaving the app finishes dictation, as it does for the native helper (see main.ts). Armed only now,
			// so the system's first-use microphone prompt, which takes focus, cannot end it.
			onBlur = stopAutomatically;
			window.addEventListener("blur", onBlur);
			if (dictationSoundsEnabled()) detectSpeechAfter = performance.now() + 250;
			emit({ type: "listening" });
			if (!engineReady && !cloud) {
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
