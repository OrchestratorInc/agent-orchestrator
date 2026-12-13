import { findVoiceModel, repoForLocale, VOICE_MODELS, type VoiceModelId } from "./voice-models";

/** A model from the catalog, or "custom" for a Hugging Face repo the person names. */
export type VoiceModelChoice = VoiceModelId | "custom";

/**
 * Voice preferences for this device. Kept on the machine, not in the daemon's
 * shared settings: the microphone, the downloaded model and the spoken language
 * are facts about the computer the person is sitting at, not about the account,
 * so a phone or another desktop must not inherit them.
 */
export type VoiceSettings = {
	/** The downloaded model dictation runs; null until one is chosen. */
	modelId: VoiceModelChoice | null;
	/**
	 * Hugging Face repo of the person's own Whisper ONNX model (`owner/name`),
	 * used when `modelId` is "custom".
	 */
	customRepo: string | null;
	/** `deviceId` of the chosen input; null follows the system default. */
	microphoneId: string | null;
	/** BCP-47 language for transcription; null follows the system locale. */
	language: string | null;
};

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
	modelId: null,
	customRepo: null,
	microphoneId: null,
	language: null,
};

/** `owner/name` with the characters the Hugging Face hub allows in each part. */
const REPO_ID = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;

export function isValidRepoId(value: string): boolean {
	return REPO_ID.test(value) && !value.includes("..");
}

function stringOrNull(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/** Reads persisted voice settings, ignoring anything malformed. */
export function coerceVoiceSettings(raw: unknown): VoiceSettings {
	const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const modelId = stringOrNull(source.modelId);
	const repo = stringOrNull(source.customRepo)?.trim() ?? null;
	const known = modelId === "custom" || VOICE_MODELS.some((model) => model.id === modelId);
	return {
		modelId: known ? (modelId as VoiceModelChoice) : null,
		customRepo: repo && isValidRepoId(repo) ? repo : null,
		microphoneId: stringOrNull(source.microphoneId),
		language: stringOrNull(source.language),
	};
}

/**
 * The Hugging Face repo dictation loads for these settings, or null when no
 * usable model is chosen. `systemLanguage` stands in for an unset language.
 */
export function resolveVoiceRepo(settings: VoiceSettings, systemLanguage: string | null): string | null {
	if (settings.modelId === "custom") return settings.customRepo;
	const model = findVoiceModel(settings.modelId);
	return model ? repoForLocale(model, settings.language ?? systemLanguage) : null;
}

/**
 * The language to ask Whisper for: none for an English-only build (it takes
 * none), otherwise the base code of the chosen language ("de" for "de-DE"),
 * or none to let Whisper detect it.
 */
export function whisperLanguage(repo: string, language: string | null): string | null {
	if (/\.en$/i.test(repo)) return null;
	const base = language?.split(/[-_]/)[0]?.toLowerCase();
	return base === "nb" ? "no" : base || null;
}
