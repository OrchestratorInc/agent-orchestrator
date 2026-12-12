/**
 * Audio and transcript helpers for local dictation: the meter's levels from
 * raw microphone samples, and the cleanup Whisper's output needs.
 */

/** The sample rate Whisper takes; the capture context runs at it directly. */
export const WHISPER_SAMPLE_RATE = 16_000;

/** Below this RMS a stretch of audio is room noise, not speech (about -50 dBFS). */
export const SILENCE_RMS = 0.003;

const FLOOR_DB = -60;

/** Loudness in 0...1 for an RMS: -60 dBFS and below is 0, full scale is 1. */
export function levelForRms(rms: number): number {
	if (!(rms > 0)) return 0;
	const db = 20 * Math.log10(rms);
	return Math.min(1, Math.max(0, (db - FLOOR_DB) / -FLOOR_DB));
}

export function rms(samples: Float32Array, start = 0, end = samples.length): number {
	if (end <= start) return 0;
	let sum = 0;
	for (let index = start; index < end; index += 1) sum += samples[index] * samples[index];
	return Math.sqrt(sum / (end - start));
}

/**
 * One level per 10 ms of audio, as the meter takes them (see DictationEvent
 * "levels"). A trailing part shorter than 10 ms counts as its own step.
 */
export function levelsFromSamples(samples: Float32Array, sampleRate: number): number[] {
	const step = Math.max(1, Math.round(sampleRate / 100));
	const levels: number[] = [];
	for (let start = 0; start < samples.length; start += step) {
		levels.push(levelForRms(rms(samples, start, Math.min(samples.length, start + step))));
	}
	return levels;
}

/** Joins captured chunks into one buffer. */
export function concatSamples(chunks: readonly Float32Array[]): Float32Array {
	const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
	const out = new Float32Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

/**
 * Whisper's text without the tags it writes for non-speech ("[BLANK_AUDIO]",
 * "(music)", "[Applause]") and with whitespace collapsed.
 */
export function cleanTranscript(text: string): string {
	return text
		.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** The transcript so far: settled segments, then the one still being spoken. */
export function joinTranscript(parts: readonly string[]): string {
	return parts.map((part) => part.trim()).filter(Boolean).join(" ");
}
