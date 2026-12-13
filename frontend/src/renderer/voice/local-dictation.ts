import type { DictationEvent, DictationMessage } from "../../shared/dictation";
import type { DictationTransport } from "../../shared/dictation-ipc";
import {
	cleanTranscript,
	concatSamples,
	joinTranscript,
	levelsFromSamples,
	rms,
	SILENCE_RMS,
	WHISPER_SAMPLE_RATE,
} from "../../shared/voice-audio";
import { resolveVoiceRepo, whisperLanguage, type VoiceSettings } from "../../shared/voice-settings";

/** How often the transcript so far is refreshed while the person speaks. */
export const PARTIAL_INTERVAL_MS = 1500;
/** A stretch this long is settled and transcription starts afresh after it, so each pass stays short. */
export const SEGMENT_SECONDS = 20;
/** Less new audio than this since the last pass is not worth another one. */
const MIN_NEW_SAMPLES = WHISPER_SAMPLE_RATE / 2;

export type LocalDictationDeps = {
	getSettings(): Promise<VoiceSettings>;
	/** The system language, for a model whose language follows it. */
	systemLanguage(): string | null;
	isDownloaded(repo: string): Promise<boolean>;
	openMicrophone(microphoneId: string | null, onChunk: (samples: Float32Array) => void): Promise<{ close(): void; flush?(): Promise<void> }>;
	/** Loads the model into memory ahead of the first pass. */
	warm(repo: string): Promise<void>;
	transcribe(repo: string, audio: Float32Array, language: string | null): Promise<string>;
	setInterval(callback: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
};

type Run = {
	id: number;
	repo: string;
	language: string | null;
	mic: { close(): void; flush?(): Promise<void> } | null;
	timer: unknown;
	/** Audio of the segment still being spoken. */
	chunks: Float32Array[];
	samples: number;
	/** Text of the settled segments. */
	settled: string[];
	/** The latest wording of the current segment. */
	partial: string;
	/** The pass in flight, so stop can wait for it. */
	pass: Promise<void> | null;
	passSamples: number;
	stopping: boolean;
	ended: boolean;
};

/**
 * Dictation that runs on this computer: the chosen microphone, transcribed by
 * a downloaded Whisper model (see whisper-client). It speaks the same events
 * as the macOS helper behind `dictation:start`, so the composer and its meter
 * work unchanged.
 */
export function createLocalDictation(deps: LocalDictationDeps): DictationTransport {
	const listeners = new Set<(event: DictationMessage) => void>();
	let current: Run | null = null;

	const emit = (run: number, event: DictationEvent) => {
		for (const listener of [...listeners]) listener({ ...event, run });
	};

	const release = (run: Run) => {
		run.ended = true;
		if (run.timer !== undefined) deps.clearInterval(run.timer);
		run.timer = undefined;
		run.mic?.close();
		run.mic = null;
		if (current === run) current = null;
	};

	const fail = (run: Run, message: string) => {
		if (run.ended) return;
		release(run);
		emit(run.id, { type: "error", message });
	};

	const segmentAudio = (run: Run) => concatSamples(run.chunks);

	/** Transcribes the current segment; settles it once it is long enough. */
	const runPass = async (run: Run, final: boolean): Promise<void> => {
		const audio = segmentAudio(run);
		const taken = audio.length;
		run.passSamples = taken;
		let text = "";
		if (taken > 0 && rms(audio) >= SILENCE_RMS) text = cleanTranscript(await deps.transcribe(run.repo, audio, run.language));
		if (run.ended && !final) return;
		const settle = final || taken >= SEGMENT_SECONDS * WHISPER_SAMPLE_RATE;
		if (settle) {
			if (text) run.settled.push(text);
			run.partial = "";
			// Keep what arrived during the pass for the next segment.
			const rest = concatSamples(run.chunks).subarray(taken);
			run.chunks = rest.length > 0 ? [rest.slice()] : [];
			run.samples = rest.length;
			run.passSamples = 0;
		} else {
			run.partial = text;
		}
		if (!final) emit(run.id, { type: "text", text: joinTranscript([...run.settled, run.partial]) });
	};

	const tick = (run: Run) => {
		if (run.ended || run.stopping || run.pass) return;
		if (run.samples - run.passSamples < MIN_NEW_SAMPLES) return;
		run.pass = runPass(run, false)
			.catch((error: unknown) => fail(run, transcribeError(error)))
			.finally(() => {
				run.pass = null;
			});
	};

	return {
		async start(id) {
			// A newer dictation, from this or another composer, replaces the running one.
			if (current) {
				const previous = current;
				release(previous);
				emit(previous.id, { type: "superseded" });
			}
			const run: Run = {
				id,
				repo: "",
				language: null,
				mic: null,
				timer: undefined,
				chunks: [],
				samples: 0,
				settled: [],
				partial: "",
				pass: null,
				passSamples: 0,
				stopping: false,
				ended: false,
			};
			current = run;
			void begin(run);
			return true;
		},
		async stop() {
			const run = current;
			if (!run || run.stopping) return;
			run.stopping = true;
			if (run.timer !== undefined) deps.clearInterval(run.timer);
			run.timer = undefined;
			emit(run.id, { type: "finishing" });
			try {
				await run.mic?.flush?.();
				if (run.ended) return;
				run.mic?.close();
				run.mic = null;
				await run.pass;
				if (run.ended) return;
				await runPass(run, true);
				if (run.ended) return;
				const text = joinTranscript(run.settled);
				release(run);
				emit(run.id, { type: "end", text });
			} catch (error) {
				fail(run, transcribeError(error));
			}
		},
		async cancel() {
			if (current) release(current);
		},
		onEvent(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};

	async function begin(run: Run) {
		try {
			const settings = await deps.getSettings();
			if (run.ended) return;
			const repo = resolveVoiceRepo(settings, settings.language ?? deps.systemLanguage());
			if (!repo) return fail(run, "Choose a voice model in Settings › Voice to dictate.");
			if (!(await deps.isDownloaded(repo))) return fail(run, "Download the voice model in Settings › Voice first.");
			if (run.ended) return;
			run.repo = repo;
			run.language = whisperLanguage(repo, settings.language ?? deps.systemLanguage());
			void deps.warm(repo).catch(() => undefined);
			const mic = await deps.openMicrophone(settings.microphoneId, (samples) => {
				if (run.ended) return;
				run.chunks.push(samples);
				run.samples += samples.length;
				if (!run.stopping) emit(run.id, { type: "levels", values: levelsFromSamples(samples, WHISPER_SAMPLE_RATE) });
			});
			if (run.ended || run.stopping) {
				mic.close();
				return;
			}
			run.mic = mic;
			run.timer = deps.setInterval(() => tick(run), PARTIAL_INTERVAL_MS);
			emit(run.id, { type: "listening" });
		} catch (error) {
			fail(run, error instanceof Error ? error.message : "Dictation is not available.");
		}
	}
}

function transcribeError(error: unknown): string {
	const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
	return `The voice model could not transcribe${detail}.`;
}

/** Whether a dictation runs locally: always off macOS, and on a Mac once a model is chosen. */
export function usesLocalDictation(settings: VoiceSettings, mac: boolean): boolean {
	return !mac || settings.modelId !== null;
}

/** Routes each dictation to the local or native transport; events from both reach every listener, tagged by run. */
export function createDictationRouter(
	native: DictationTransport,
	local: DictationTransport,
	chooseLocal: () => Promise<boolean>,
): DictationTransport {
	let generation = 0;
	let active: DictationTransport | null = null;
	return {
		async start(run) {
			const request = ++generation;
			const next = (await chooseLocal().catch(() => false)) ? local : native;
			if (request !== generation) return false;
			// Switching engines between runs: the other one may still be listening.
			if (active && active !== next) void active.cancel();
			active = next;
			return next.start(run);
		},
		async stop() {
			generation++;
			await active?.stop();
		},
		async cancel() {
			generation++;
			await active?.cancel();
		},
		onEvent(listener) {
			const offNative = native.onEvent(listener);
			const offLocal = local.onEvent(listener);
			return () => {
				offNative();
				offLocal();
			};
		},
	};
}
