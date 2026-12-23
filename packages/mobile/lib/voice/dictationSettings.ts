import AsyncStorage from "@react-native-async-storage/async-storage";
import { AoError } from "../../../shared/telemetry/ao-error";
import { authHeaders, httpBase, type ServerConfig } from "../config";
import { request } from "../request";
import { getSharedDictationLanguage, setSharedDictationLanguage } from "./deviceProvider";

const LANGUAGE_CACHE_KEY = "ao.dictation.language";
let syncVersion = 0;
let activeHost: string | undefined;
let pendingSave = 0;

export type RemoteDictationModel = {
	id: string;
	name: string;
	installed: boolean;
	available: boolean;
	languages?: string[];
	languageControl?: boolean;
};

export type RemoteDictationStatus = {
	selected: string;
	language?: string;
	languageConfigured?: boolean;
	models: RemoteDictationModel[];
	platform?: string;
	compute?: string;
};

function normalizePreference(value: string | null | undefined): string | null {
	const trimmed = value?.trim();
	if (!trimmed || trimmed.toLowerCase() === "system") return null;
	return trimmed;
}

export async function loadCachedDictationLanguage(): Promise<string | null> {
	try {
		return normalizePreference(await AsyncStorage.getItem(LANGUAGE_CACHE_KEY));
	} catch {
		return null;
	}
}

export async function saveCachedDictationLanguage(language: string | null): Promise<void> {
	const next = normalizePreference(language);
	try {
		if (next === null) await AsyncStorage.removeItem(LANGUAGE_CACHE_KEY);
		else await AsyncStorage.setItem(LANGUAGE_CACHE_KEY, next);
	} catch {
		// Cache persistence is best-effort.
	}
}

export async function fetchDictationStatus(cfg: ServerConfig | null): Promise<RemoteDictationStatus | null> {
	if (!cfg?.host) return null;
	try {
		return await request(
			`${httpBase(cfg)}/api/v1/dictation`,
			{
				headers: { Origin: "http://localhost", ...authHeaders(cfg) },
			},
			async (res) => {
				if (!res.ok) return null;
				const data = (await res.json()) as Partial<RemoteDictationStatus>;
				if (!data || typeof data.selected !== "string" || !Array.isArray(data.models)) return null;
				return {
					selected: data.selected,
					...(typeof data.language === "string" ? { language: data.language } : {}),
					...(typeof data.languageConfigured === "boolean" ? { languageConfigured: data.languageConfigured } : {}),
					models: data.models,
					...(typeof data.platform === "string" ? { platform: data.platform } : {}),
					...(typeof data.compute === "string" ? { compute: data.compute } : {}),
				};
			},
		);
	} catch {
		return null;
	}
}

export async function saveDictationLanguage(cfg: ServerConfig | null, language: string | null): Promise<RemoteDictationStatus | null> {
	const version = ++syncVersion;
	activeHost = cfg?.hostId || cfg?.host;
	pendingSave = version;
	try {
		const local = normalizePreference(language);
		setSharedDictationLanguage(local);
		await saveCachedDictationLanguage(local);
		if (!cfg?.host || version !== syncVersion) return null;
		const status = await postDictationLanguage(cfg, local ?? "");
		if (version !== syncVersion) return null;
		const synced = typeof status.language === "string" ? normalizePreference(status.language) : local;
		setSharedDictationLanguage(synced);
		await saveCachedDictationLanguage(synced);
		return version === syncVersion ? status : null;
	} finally {
		if (pendingSave === version) pendingSave = 0;
	}
}

async function postDictationLanguage(cfg: ServerConfig, next: string): Promise<RemoteDictationStatus> {
	return request(
		`${httpBase(cfg)}/api/v1/dictation`,
		{
			method: "POST",
			headers: {
				Origin: "http://localhost",
				"Content-Type": "application/json",
				...authHeaders(cfg),
			},
			body: JSON.stringify({ action: "language", language: next }),
		},
		async (res) => {
			if (!res.ok) {
				throw new AoError("DICTATION_LANGUAGE_SAVE_FAILED", `Could not save dictation language (${res.status})`);
			}
			return (await res.json()) as RemoteDictationStatus;
		},
	);
}

export async function syncSharedDictationLanguage(cfg: ServerConfig | null): Promise<{
	language: string | null;
	status: RemoteDictationStatus | null;
}> {
	const host = cfg?.hostId || cfg?.host;
	if (host !== activeHost) {
		activeHost = host;
		syncVersion++;
		pendingSave = 0;
	}
	if (pendingSave) return { language: getSharedDictationLanguage(), status: null };
	const version = ++syncVersion;
	const cached = await loadCachedDictationLanguage();
	const status = await fetchDictationStatus(cfg);
	if (version !== syncVersion) return { language: getSharedDictationLanguage(), status };
	if (status && typeof status.language === "string") {
		const remote = normalizePreference(status.language);
		if (remote !== null || status.languageConfigured) {
			setSharedDictationLanguage(remote);
			await saveCachedDictationLanguage(remote);
			return { language: getSharedDictationLanguage(), status };
		}
	}
	setSharedDictationLanguage(cached);
	return { language: cached, status };
}
