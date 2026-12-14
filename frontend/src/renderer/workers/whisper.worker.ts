// Runs Whisper speech-to-text off the render thread for local dictation (see
// renderer/voice/local-dictation). transformers.js downloads the model the
// first time it is loaded and keeps it, with its wasm runtime, in Chromium's
// Cache Storage, which lives in the Electron profile under `~/.ao/electron`;
// later loads read it from there and run offline.
//
// Like diff-parser.worker, the worker's global scope is cast through `Worker`
// because the renderer tsconfig only loads the "DOM" lib.
import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers";
import type { WhisperRequest, WhisperResponse } from "../voice/whisper-protocol";

// Models come from the Hugging Face hub, never from the dev server's /models path.
env.allowLocalModels = false;
env.allowRemoteModels = true;
env.useBrowserCache = true;

/** 8-bit weights: about a quarter of the fp32 download and fast enough on CPU. */
const DTYPE = "q8";

const ctx = self as unknown as Worker;
const loaded = new Map<string, Promise<AutomaticSpeechRecognitionPipeline>>();

function post(message: WhisperResponse) {
	ctx.postMessage(message);
}

type ProgressInfo = { status?: string; file?: string; loaded?: number; total?: number };

function load(id: number, repo: string): Promise<AutomaticSpeechRecognitionPipeline> {
	let pending = loaded.get(repo);
	if (pending) return pending;
	// Bytes per file, so the reported total covers every file of the model.
	const files = new Map<string, { loaded: number; total: number }>();
	pending = pipeline("automatic-speech-recognition", repo, {
		dtype: DTYPE,
		device: "wasm",
		progress_callback: (info: ProgressInfo) => {
			if (info.status !== "progress" || !info.file) return;
			files.set(info.file, { loaded: info.loaded ?? 0, total: info.total ?? 0 });
			let loadedBytes = 0;
			let totalBytes = 0;
			for (const file of files.values()) {
				loadedBytes += file.loaded;
				totalBytes += file.total;
			}
			post({ type: "progress", id, loaded: loadedBytes, total: totalBytes });
		},
	}) as Promise<AutomaticSpeechRecognitionPipeline>;
	loaded.set(repo, pending);
	// A failed load (offline, a repo without ONNX weights) may be retried.
	pending.catch(() => loaded.delete(repo));
	return pending;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

ctx.onmessage = async (event: MessageEvent<WhisperRequest>) => {
	const request = event.data;
	try {
		if (request.type === "load") {
			await load(request.id, request.repo);
			post({ type: "ready", id: request.id });
			return;
		}
		if (request.type === "unload") {
			const pending = loaded.get(request.repo);
			loaded.delete(request.repo);
			await (await pending?.catch(() => undefined))?.dispose();
			post({ type: "ready", id: request.id });
			return;
		}
		const transcriber = await load(request.id, request.repo);
		const output = await transcriber(request.audio, {
			// English-only builds take no language or task.
			...(request.language ? { language: request.language, task: "transcribe" } : {}),
			chunk_length_s: 30,
			stride_length_s: 5,
		});
		const text = (Array.isArray(output) ? output.map((part) => part.text).join(" ") : output.text).trim();
		post({ type: "result", id: request.id, text });
	} catch (error) {
		post({ type: "error", id: request.id, message: message(error) });
	}
};
