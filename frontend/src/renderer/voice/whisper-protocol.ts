/** Messages between the renderer and the Whisper worker (workers/whisper.worker). */

export type WhisperRequest =
	/** Downloads (first time) and loads a model, reporting progress. */
	| { type: "load"; id: number; repo: string }
	/** Frees a loaded model's memory; its download stays cached. */
	| { type: "unload"; id: number; repo: string }
	/**
	 * Transcribes mono 16 kHz audio. `language` is a Whisper language name or
	 * code, or null for an English-only build or to let Whisper detect it.
	 */
	| { type: "transcribe"; id: number; repo: string; audio: Float32Array; language: string | null };

export type WhisperResponse =
	| { type: "progress"; id: number; loaded: number; total: number }
	| { type: "ready"; id: number }
	| { type: "result"; id: number; text: string }
	| { type: "error"; id: number; message: string };
