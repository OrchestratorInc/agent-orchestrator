/** Dictation preferences that belong to this install rather than to a model. */
import { useSyncExternalStore } from "react";
import { appI18n } from "../i18n";
import type { DictationStatus } from "./dictation-install";

const keys = {
	streaming: "ao.dictation.streaming",
	mode: "ao.dictation.mode",
	language: "ao.dictation.language",
	languageMigrated: "ao.dictation.language.migrated",
	microphone: "ao.dictation.microphone",
	stopAfterSilence: "ao.dictation.stopAfterSilence",
	source: "ao.dictation.source",
	cloudConsent: "ao.dictation.cloudConsent",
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

/** What transcribes speech in a Cloud session. Everywhere else is always on-device. */
export type DictationSource = "device" | "cloud";

const sourceListeners = new Set<() => void>();

function dictationSource(): DictationSource {
	return read(keys.source) === "cloud" ? "cloud" : "device";
}

function onDictationSource(listener: () => void) {
	sourceListeners.add(listener);
	return () => {
		sourceListeners.delete(listener);
	};
}

export function setDictationSource(source: DictationSource) {
	write(keys.source, source);
	for (const listener of sourceListeners) listener();
}

export function useDictationSource(): DictationSource {
	return useSyncExternalStore(onDictationSource, dictationSource);
}

/** Consent that storage would not keep, so accepting it still starts the recording. */
const unsavedConsent = new Map<string, string>();

export function cloudDictationAccepted(userId: string, version: string): boolean {
	return read(`${keys.cloudConsent}.${userId}`) === version || unsavedConsent.get(userId) === version;
}

export function acceptCloudDictation(userId: string, version: string) {
	write(`${keys.cloudConsent}.${userId}`, version);
	if (!cloudDictationAccepted(userId, version)) unsavedConsent.set(userId, version);
}

let syncedLanguage: string | null | undefined;
type LanguageMigration = { language: string | null; confirmed?: DictationStatus };

let migrationInFlight: Promise<LanguageMigration> | undefined;
let languageWriteGeneration = 0;

function normalizeStoredLanguage(value: string | null | undefined): string | null {
	const trimmed = value?.trim();
	if (!trimmed || trimmed.toLowerCase() === "system") return null;
	return trimmed;
}

export function dictationLanguagePreference(): string | null {
	if (syncedLanguage !== undefined) return syncedLanguage;
	return normalizeStoredLanguage(read(keys.language));
}

export function syncDictationLanguageFromStatus(status: { language?: string | null; languageConfigured?: boolean } | undefined) {
	if (!status || typeof status.language !== "string") return;
	const remote = normalizeStoredLanguage(status.language);
	const migrated = read(keys.languageMigrated) === "1";
	if (migrated || remote !== null || status.languageConfigured === true) {
		write(keys.languageMigrated, "1");
		// Kept in step as a rollback copy: an older renderer still reads this key.
		write(keys.language, remote);
		syncedLanguage = remote;
		return;
	}
	if (!normalizeStoredLanguage(read(keys.language))) {
		write(keys.languageMigrated, "1");
		syncedLanguage = null;
	}
}

export async function migrateDictationLanguage(
	status: DictationStatus,
	save: (language: string) => Promise<DictationStatus | undefined>,
): Promise<LanguageMigration> {
	if (typeof status.language !== "string") {
		return { language: normalizeStoredLanguage(read(keys.language)) };
	}
	const remote = normalizeStoredLanguage(status.language);
	const migrated = read(keys.languageMigrated) === "1";
	const legacy = migrated ? null : normalizeStoredLanguage(read(keys.language));
	if (migrated || remote !== null || status.languageConfigured === true || legacy === null) {
		write(keys.languageMigrated, "1");
		write(keys.language, remote);
		syncedLanguage = remote;
		return { language: remote };
	}
	if (!migrationInFlight) {
		const generation = languageWriteGeneration;
		migrationInFlight = save(legacy)
			.then((updated) => {
				if (!updated || typeof updated.language !== "string") {
					syncedLanguage = legacy;
					return { language: legacy };
				}
				const saved = normalizeStoredLanguage(updated.language);
				write(keys.languageMigrated, "1");
				// A save from the picker may have landed while this request was in
				// flight; its newer choice owns the cache and the in-memory value.
				if (generation === languageWriteGeneration) {
					write(keys.language, saved);
					syncedLanguage = saved;
				}
				return { language: saved, confirmed: updated };
			})
			.catch(() => {
				syncedLanguage = legacy;
				return { language: legacy };
			})
			.finally(() => {
				migrationInFlight = undefined;
			});
	}
	return migrationInFlight;
}

export function dictationLanguageForModel(
	language: string | null | undefined,
	model: { languageControl?: boolean; languages?: readonly string[] } | undefined,
): string | undefined {
	const normalized = normalizeStoredLanguage(language);
	if (!normalized || model?.languageControl === false) return undefined;
	if (model?.languages && model.languages.length > 0) {
		const base = normalized.toLowerCase().split(/[-_]/)[0] ?? "";
		if (!model.languages.some((entry) => entry.toLowerCase() === base)) return undefined;
	}
	return normalized;
}

export function resetDictationLanguageCache() {
	syncedLanguage = undefined;
	migrationInFlight = undefined;
	languageWriteGeneration = 0;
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
	const next = normalizeStoredLanguage(language);
	languageWriteGeneration += 1;
	syncedLanguage = next;
	write(keys.language, next);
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
