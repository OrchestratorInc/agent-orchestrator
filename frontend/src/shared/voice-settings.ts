import { VOICE_MODELS, type VoiceModelId } from "./voice-models";

/**
 * Voice preferences for this device. Kept on the machine, not in the daemon's
 * shared settings: the microphone, the downloaded model and the spoken language
 * are facts about the computer the person is sitting at, not about the account,
 * so a phone or another desktop must not inherit them.
 */
export type VoiceSettings = {
	/** The downloaded model dictation runs; null until one is chosen. */
	modelId: VoiceModelId | null;
	/** `deviceId` of the chosen input; null follows the system default. */
	microphoneId: string | null;
	/** BCP-47 language for transcription; null follows the system locale. */
	language: string | null;
};

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
	modelId: null,
	microphoneId: null,
	language: null,
};

function stringOrNull(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/** Reads persisted voice settings, ignoring anything malformed. */
export function coerceVoiceSettings(raw: unknown): VoiceSettings {
	const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const modelId = stringOrNull(source.modelId);
	return {
		modelId: VOICE_MODELS.some((model) => model.id === modelId) ? (modelId as VoiceModelId) : null,
		microphoneId: stringOrNull(source.microphoneId),
		language: stringOrNull(source.language),
	};
}
