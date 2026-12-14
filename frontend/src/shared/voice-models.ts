/**
 * The local speech-to-text models Orchestrator can download and run on the
 * user's machine. These back dictation without a cloud call or API key, so the
 * audio never leaves the computer and there is no per-minute cost.
 *
 * The catalog is deliberately small and well-known: Whisper's ONNX builds, run
 * by transformers.js. `repo` is the Hugging Face id the runtime fetches the
 * first time a model is used; the download is cached under `~/.ao` (see
 * `main/voice-models`), so a later dictation runs offline.
 */

export type VoiceModelId = "tiny" | "base" | "small" | "medium";

export type VoiceModel = {
	id: VoiceModelId;
	/** Name shown in Settings; the size word, as Whisper names it. */
	label: string;
	/** One line on what the model trades off. */
	description: string;
	/** Hugging Face repo transformers.js loads the ONNX weights from. */
	repo: string;
	/** Rough download size in bytes, for the Settings list before download. */
	sizeBytes: number;
	/** True when the model understands many languages, false for English only. */
	multilingual: boolean;
	/**
	 * English-only counterpart, when one exists: the same size but more
	 * accurate on English. Chosen automatically for an English locale.
	 */
	englishRepo?: string;
};

export const VOICE_MODELS: readonly VoiceModel[] = [
	{
		id: "tiny",
		label: "Tiny",
		description: "Fastest; good for quick notes, weakest on accents and names.",
		repo: "onnx-community/whisper-tiny",
		englishRepo: "onnx-community/whisper-tiny.en",
		sizeBytes: 78_000_000,
		multilingual: true,
	},
	{
		id: "base",
		label: "Base",
		description: "A good default: quick, and accurate enough for most dictation.",
		repo: "onnx-community/whisper-base",
		englishRepo: "onnx-community/whisper-base.en",
		sizeBytes: 145_000_000,
		multilingual: true,
	},
	{
		id: "small",
		label: "Small",
		description: "Slower; handles accents, jargon and punctuation better.",
		repo: "onnx-community/whisper-small",
		englishRepo: "onnx-community/whisper-small.en",
		sizeBytes: 484_000_000,
		multilingual: true,
	},
	{
		id: "medium",
		label: "Medium",
		description: "Most accurate and largest; wants a modern CPU or a GPU.",
		repo: "onnx-community/whisper-medium",
		sizeBytes: 1_530_000_000,
		multilingual: true,
	},
];

export function findVoiceModel(id: string | null | undefined): VoiceModel | undefined {
	return VOICE_MODELS.find((model) => model.id === id);
}

/**
 * The repo to load for a model and locale. Whisper's `.en` builds beat the
 * multilingual one on English at the same size, so an English locale uses them
 * whenever the model has one.
 */
export function repoForLocale(model: VoiceModel, language: string | null | undefined): string {
	const english = !language || language.toLowerCase().startsWith("en");
	return english ? model.englishRepo ?? model.repo : model.repo;
}

/** "78 MB", "1.5 GB": a size a person can read. */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	const rounded = value >= 100 || unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
	return `${rounded} ${units[unit]}`;
}
