import AsyncStorage from "@react-native-async-storage/async-storage";
import { AoError } from "../../../shared/telemetry/ao-error";
import { authHeaders, httpBase, type ServerConfig } from "../config";
import { request } from "../request";
import { getDictationLanguage, getSharedDictationLanguage, setSharedDictationLanguage } from "./deviceProvider";

const LANGUAGE_CACHE_KEY = "ao.dictation.language";
let syncVersion = 0;
let activeHost: string | undefined;
let pendingSave = 0;
let desktop: { cfg: ServerConfig | null; status: RemoteDictationStatus | null } = { cfg: null, status: null };
const desktopListeners = new Set<() => void>();

// Phones and speech models name some languages differently.
const LANGUAGE_ALIASES: Record<string, string> = { nb: "no", fil: "tl", cmn: "zh", iw: "he", jv: "jw" };

function baseLanguage(tag: string): string {
	const base = tag.toLowerCase().split(/[-_]/)[0];
	return LANGUAGE_ALIASES[base] ?? base;
}

export function desktopEngineReady(status: RemoteDictationStatus | null, language = getDictationLanguage()): boolean {
	const model = status?.models.find((m) => m.id === status.selected);
	if (!model?.installed || model.id === "native-macos") return false;
	return !model.languages?.length || model.languages.some((supported) => baseLanguage(supported) === baseLanguage(language));
}

export function getDesktopDictationTarget(): ServerConfig | null {
	return desktopEngineReady(desktop.status) ? desktop.cfg : null;
}

export function getDesktopDictationStatus(): RemoteDictationStatus | null {
	return desktop.status;
}

export function subscribeDesktopDictation(listener: () => void): () => void {
	desktopListeners.add(listener);
	return () => {
		desktopListeners.delete(listener);
	};
}

function setDesktop(cfg: ServerConfig | null, status: RemoteDictationStatus | null): void {
	desktop = { cfg, status };
	for (const listener of desktopListeners) listener();
}

function hostKey(cfg: ServerConfig | null, owner?: string): string | undefined {
	return owner || cfg?.hostId || cfg?.host;
}

function cacheKey(host: string | undefined): string {
	return `${LANGUAGE_CACHE_KEY}:${host ?? "unpaired"}`;
}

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

export async function loadCachedDictationLanguage(host?: string): Promise<string | null> {
	try {
		return normalizePreference(await AsyncStorage.getItem(cacheKey(host)));
	} catch {
		return null;
	}
}

export async function saveCachedDictationLanguage(language: string | null, host?: string): Promise<void> {
	const next = normalizePreference(language);
	try {
		if (next === null) await AsyncStorage.removeItem(cacheKey(host));
		else await AsyncStorage.setItem(cacheKey(host), next);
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

export async function saveDictationLanguage(cfg: ServerConfig | null, language: string | null, owner?: string): Promise<RemoteDictationStatus | null> {
	const version = ++syncVersion;
	const host = hostKey(cfg, owner);
	activeHost = host;
	pendingSave = version;
	try {
		const local = normalizePreference(language);
		setSharedDictationLanguage(local);
		setDesktop(desktop.cfg, desktop.status);
		await saveCachedDictationLanguage(local, host);
		if (!cfg?.host || version !== syncVersion) return null;
		const status = await postDictationLanguage(cfg, local ?? "");
		if (version !== syncVersion) return null;
		const synced = typeof status.language === "string" ? normalizePreference(status.language) : local;
		setSharedDictationLanguage(synced);
		setDesktop(cfg, status);
		await saveCachedDictationLanguage(synced, host);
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

export async function syncSharedDictationLanguage(cfg: ServerConfig | null, owner?: string): Promise<{
	language: string | null;
	status: RemoteDictationStatus | null;
}> {
	const host = hostKey(cfg, owner);
	if (cfg !== desktop.cfg) setDesktop(cfg, null);
	if (host !== activeHost) {
		activeHost = host;
		syncVersion++;
		pendingSave = 0;
		setSharedDictationLanguage(null);
	}
	if (pendingSave) return { language: getSharedDictationLanguage(), status: null };
	const version = ++syncVersion;
	const cached = await loadCachedDictationLanguage(host);
	const status = await fetchDictationStatus(cfg);
	if (version !== syncVersion) return { language: getSharedDictationLanguage(), status };
	if (status && typeof status.language === "string") {
		const remote = normalizePreference(status.language);
		if (remote !== null || status.languageConfigured) {
			setSharedDictationLanguage(remote);
			setDesktop(cfg, status);
			await saveCachedDictationLanguage(remote, host);
			return { language: getSharedDictationLanguage(), status };
		}
	}
	setSharedDictationLanguage(cached);
	setDesktop(cfg, status);
	return { language: cached, status };
}
