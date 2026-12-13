import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { WhisperRequest, WhisperResponse } from "./whisper-protocol";

export type DownloadProgress = { loaded: number; total: number };

type Pending = {
	resolve(value: string): void;
	reject(error: Error): void;
	onProgress?: (progress: DownloadProgress) => void;
};

/** One worker for the renderer: a loaded model is shared by Settings and every composer. */
let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<number, Pending>();

/**
 * The worker module (and the speech runtime inside it) loads on first use, so
 * the composer and Settings do not pay for it until someone dictates or downloads.
 */
let starting: Promise<Worker> | null = null;

function getWorker(): Promise<Worker> {
	if (worker) return Promise.resolve(worker);
	starting ??= import("../workers/whisper.worker?worker").then(
		({ default: WhisperWorker }) => {
			starting = null;
			worker = new WhisperWorker();
			worker.onmessage = onMessage;
			worker.onerror = onError;
			return worker;
		},
		(error: unknown) => {
			starting = null;
			throw error;
		},
	);
	return starting;
}

function onMessage(event: MessageEvent<WhisperResponse>) {
	const message = event.data;
	const entry = pending.get(message.id);
	if (!entry) return;
	switch (message.type) {
		case "progress":
			entry.onProgress?.({ loaded: message.loaded, total: message.total });
			return;
		case "ready":
			pending.delete(message.id);
			entry.resolve("");
			return;
		case "result":
			pending.delete(message.id);
			entry.resolve(message.text);
			return;
		case "error":
			pending.delete(message.id);
			entry.reject(new AoError("WHISPER_REQUEST_FAILED", message.message));
			return;
	}
}

function onError(event: ErrorEvent) {
	// The worker itself failed (a bad bundle, out of memory): fail everything waiting on it.
	const error = new AoError("WHISPER_WORKER_FAILED", event.message || "The voice model stopped unexpectedly.");
	for (const entry of pending.values()) entry.reject(error);
	pending.clear();
	worker?.terminate();
	worker = null;
}

type RequestBody = WhisperRequest extends infer R ? (R extends WhisperRequest ? Omit<R, "id"> : never) : never;

function send(body: RequestBody, onProgress?: (progress: DownloadProgress) => void, transfer: Transferable[] = []): Promise<string> {
	const id = ++nextId;
	return new Promise<string>((resolve, reject) => {
		pending.set(id, { resolve, reject, ...(onProgress ? { onProgress } : {}) });
		getWorker().then(
			(target) => target.postMessage({ ...body, id } as WhisperRequest, transfer),
			(error: unknown) => {
				pending.delete(id);
				reject(error instanceof Error ? error : new AoError("WHISPER_WORKER_START_FAILED", String(error)));
			},
		);
	});
}

/** Downloads the model when it is not cached yet, and loads it. */
export async function loadWhisperModel(repo: string, onProgress?: (progress: DownloadProgress) => void): Promise<void> {
	await send({ type: "load", repo }, onProgress);
}

export async function unloadWhisperModel(repo: string): Promise<void> {
	if (!worker) return;
	await send({ type: "unload", repo });
}

/** Transcribes mono 16 kHz audio with the model, loading it first if needed. */
export function transcribe(repo: string, audio: Float32Array, language: string | null): Promise<string> {
	// Copy, so the caller keeps its buffer and the worker gets one it may own.
	const copy = audio.slice();
	return send({ type: "transcribe", repo, audio: copy, language }, undefined, [copy.buffer]);
}
