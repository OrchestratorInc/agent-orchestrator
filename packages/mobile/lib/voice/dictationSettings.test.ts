import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";

const storage = vi.hoisted(() => {
	const values = new Map<string, string>();
	return {
		values,
		getItem: vi.fn(async (key: string) => values.get(key) ?? null),
		setItem: vi.fn(async (key: string, value: string) => {
			values.set(key, value);
		}),
		removeItem: vi.fn(async (key: string) => {
			values.delete(key);
		}),
	};
});
vi.mock("@react-native-async-storage/async-storage", () => ({ default: storage }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

const requestMock = vi.hoisted(() => vi.fn());
vi.mock("../request", () => ({ request: requestMock }));
vi.mock("../config", () => ({
	httpBase: (cfg: ServerConfig) => `http://${cfg.host}:${cfg.httpPort}`,
	authHeaders: () => ({}),
}));

type Status = { selected: string; language?: string; languageConfigured?: boolean; models: unknown[] };
let settings: typeof import("./dictationSettings");
let provider: typeof import("./deviceProvider");

function reply(status: Status) {
	requestMock.mockImplementationOnce(
		async (_url: string, _options: unknown, read: (response: { ok: boolean; json: () => Promise<Status> }) => Promise<unknown>) =>
			read({ ok: true, json: async () => status }),
	);
}

function host(id: string): ServerConfig {
	return { host: `${id}.test`, httpPort: "3011", muxPort: "3011", password: "secret", hostId: id };
}

beforeEach(async () => {
	vi.resetModules();
	storage.values.clear();
	storage.getItem.mockClear();
	storage.setItem.mockClear();
	storage.removeItem.mockClear();
	requestMock.mockReset();
	settings = await import("./dictationSettings");
	provider = await import("./deviceProvider");
});

describe("shared dictation language sync", () => {
	it("does not carry one paired machine's cached language to another", async () => {
		reply({ selected: "whisper-small", language: "it", models: [] });
		await settings.syncSharedDictationLanguage(host("a"));
		expect(provider.getSharedDictationLanguage()).toBe("it");

		reply({ selected: "whisper-small", language: "", models: [] });
		await settings.syncSharedDictationLanguage(host("b"));

		expect(provider.getSharedDictationLanguage()).toBeNull();
		expect(storage.values.get("ao.dictation.language:a")).toBe("it");
		expect(storage.values.has("ao.dictation.language:b")).toBe(false);
	});

	it("streams only to the current machine while its selected model is installed", async () => {
		const models = [{ id: "whisper-small", installed: true }];
		const a = host("a");
		reply({ selected: "whisper-small", models });
		await settings.syncSharedDictationLanguage(a);
		expect(settings.getDesktopDictationTarget()).toBe(a);
		const seen: (string | undefined)[] = [];
		const unsubscribe = settings.subscribeDesktopDictation(() => seen.push(settings.getDesktopDictationStatus()?.selected));

		requestMock.mockRejectedValueOnce(new Error("unreachable"));
		const switching = settings.syncSharedDictationLanguage(host("b"));
		expect(settings.getDesktopDictationTarget()).toBeNull();
		await switching;
		expect(settings.getDesktopDictationTarget()).toBeNull();

		reply({ selected: "native-macos", models: [{ id: "native-macos", installed: true }] });
		await settings.syncSharedDictationLanguage(host("b"));
		expect(settings.getDesktopDictationTarget()).toBeNull();
		expect(seen[0]).toBeUndefined();
		expect(seen.at(-1)).toBe("native-macos");
		unsubscribe();
	});

	it("streams only in a language the selected model supports", async () => {
		const locale = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ locale: "en-IN" } as Intl.ResolvedDateTimeFormatOptions);
		const a = host("a");
		const models = [{ id: "phonon-2.5-en", installed: true, languages: ["en"] }];
		const seen: boolean[] = [];
		settings.subscribeDesktopDictation(() => seen.push(settings.getDesktopDictationTarget() !== null));
		const sync = async (language: string) => {
			reply({ selected: "phonon-2.5-en", language, languageConfigured: true, models });
			await settings.syncSharedDictationLanguage(a);
			expect(seen.at(-1)).toBe(settings.getDesktopDictationTarget() !== null);
			return settings.getDesktopDictationTarget();
		};
		expect(await sync("en-GB")).toBe(a);
		expect(await sync("hi-IN")).toBeNull();
		expect(await sync("")).toBe(a);
		locale.mockReturnValue({ locale: "hi-IN" } as Intl.ResolvedDateTimeFormatOptions);
		expect(await sync("")).toBeNull();
		locale.mockRestore();
		const whisper = { selected: "w", models: [{ id: "w", name: "W", installed: true, available: true, languages: ["no", "tl", "zh", "he", "jw"] }] };
		for (const tag of ["nb-NO", "fil-PH", "cmn-Hans-CN", "iw-IL", "jv-ID"]) expect(settings.desktopEngineReady(whisper, tag), tag).toBe(true);
		expect(settings.desktopEngineReady(whisper, "hi-IN")).toBe(false);
	});

	it("uses the selected machine's cache when its status request fails", async () => {
		reply({ selected: "whisper-small", language: "it", models: [] });
		await settings.syncSharedDictationLanguage(host("a"));

		requestMock.mockRejectedValueOnce(new Error("unreachable"));
		const result = await settings.syncSharedDictationLanguage(host("b"));

		expect(result.language).toBeNull();
		expect(provider.getSharedDictationLanguage()).toBeNull();
	});

	it("keeps a phone-only choice until the daemon reports a configured preference", async () => {
		reply({ selected: "whisper-small", language: "", models: [] });
		await settings.syncSharedDictationLanguage(host("a"));

		storage.values.set("ao.dictation.language:a", "fr");
		reply({ selected: "whisper-small", language: "", models: [] });
		const result = await settings.syncSharedDictationLanguage(host("a"));

		expect(result.language).toBe("fr");
		expect(provider.getSharedDictationLanguage()).toBe("fr");

		reply({ selected: "whisper-small", language: "", languageConfigured: true, models: [] });
		await settings.syncSharedDictationLanguage(host("a"));
		expect(provider.getSharedDictationLanguage()).toBeNull();
	});

	it("keeps an offline selection with the selected machine, not the route", async () => {
		await settings.saveDictationLanguage(null, "fr", "a");

		expect(storage.values.get("ao.dictation.language:a")).toBe("fr");
		expect(storage.values.has("ao.dictation.language:unpaired")).toBe(false);

		const result = await settings.syncSharedDictationLanguage(null, "a");
		expect(result.language).toBe("fr");
		expect(provider.getSharedDictationLanguage()).toBe("fr");
	});
});
