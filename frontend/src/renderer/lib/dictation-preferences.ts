/** Dictation preferences that belong to this install rather than to a model. */
import { appI18n } from "../i18n";

const keys = {
	streaming: "ao.dictation.streaming",
	mode: "ao.dictation.mode",
	language: "ao.dictation.language",
	microphone: "ao.dictation.microphone",
	stopAfterSilence: "ao.dictation.stopAfterSilence",
} as const;

/** Toggle: the mic button starts and stops. Hold: it records while pressed. Auto: silence finishes it. */
export type DictationMode = "toggle" | "hold" | "auto";

function read(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function write(key: string, value: string | null) {
	try {
		if (value === null) localStorage.removeItem(key);
		else localStorage.setItem(key, value);
	} catch {
		/* Storage can be unavailable in previews. */
	}
}

/** Whether partial words show in the composer while speaking. Default on. */
export function dictationStreamingEnabled(): boolean {
	return read(keys.streaming) !== "off";
}

export function setDictationStreaming(enabled: boolean) {
	write(keys.streaming, enabled ? "on" : "off");
}

export function dictationMode(): DictationMode {
	const value = read(keys.mode);
	return value === "hold" || value === "auto" ? value : "toggle";
}

export function setDictationMode(mode: DictationMode) {
	write(keys.mode, mode);
}

/** The language the person picked, or null to follow the app's. */
export function dictationLanguagePreference(): string | null {
	return read(keys.language);
}

/** The language the person speaks, for choosing a model. Defaults to the app's configured locale. */
export function dictationLanguage(): string {
	return dictationLanguagePreference() || appI18n.language || (typeof navigator === "undefined" ? "en" : navigator.language || "en");
}

/** The language forced on the recognizer, or undefined to leave recognition automatic. */
export function dictationForcedLanguage(): string | undefined {
	return dictationLanguagePreference() ?? undefined;
}

export function setDictationLanguage(language: string | null) {
	write(keys.language, language);
}

/** The chosen microphone, or undefined for the system default. */
export function dictationMicrophoneId(): string | undefined {
	return read(keys.microphone) || undefined;
}

export function setDictationMicrophone(id: string | null) {
	write(keys.microphone, id);
}

/** Milliseconds of silence that finish a recording. 0 keeps recording until stopped. */
export function dictationStopAfterSilenceMs(): number {
	const value = Number(read(keys.stopAfterSilence));
	return Number.isFinite(value) && value > 0 ? value : 0;
}

export function setDictationStopAfterSilence(ms: number) {
	write(keys.stopAfterSilence, String(Math.max(0, Math.round(ms))));
}
