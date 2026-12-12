import WhisperWorker from "../workers/whisper.worker?worker";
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

function getWorker(): Worker {
	if (worker) return worker;
	worker = new WhisperWorker();
	worker.onmessage = (event: MessageEvent<WhisperResponse>) => {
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
				entry.reject(new Error(message.message));
				return;
		}
	};
	worker.onerror = (event) => {
		// The worker itself failed (a bad bundle, out of memory): fail everything waiting on it.
		const error = new Error(event.message || "The voice model stopped unexpectedly.");
		for (const entry of pending.values()) entry.reject(error);
		pending.clear();
		worker?.terminate();
		worker = null;
	};
	return worker;
}

type RequestBody = WhisperRequest extends infer R ? (R extends WhisperRequest ? Omit<R, "id"> : never) : never;

function send(body: RequestBody, onProgress?: (progress: DownloadProgress) => void, transfer: Transferable[] = []): Promise<string> {
	const id = ++nextId;
	return new Promise<string>((resolve, reject) => {
		pending.set(id, { resolve, reject, ...(onProgress ? { onProgress } : {}) });
		getWorker().postMessage({ ...body, id } as WhisperRequest, transfer);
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
