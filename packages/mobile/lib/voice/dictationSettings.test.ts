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

/** A reply that waits for `answer`. */
function deferredReply() {
	let answer!: (status: Status) => void;
	const status = new Promise<Status>((resolve) => { answer = resolve; });
	requestMock.mockImplementationOnce(async (_url: string, _options: unknown, read: (response: unknown) => Promise<unknown>) => {
		const body = await status;
		return read({ ok: true, json: async () => body });
	});
	return { answer };
}

function refuse(status: number) {
	requestMock.mockImplementationOnce(async (_url: string, _options: unknown, read: (response: unknown) => Promise<unknown>) =>
		read({ ok: false, status, json: async () => ({}) }),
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

	it("drops an answer read before a choice made on the phone meanwhile", async () => {
		const status = deferredReply();
		const syncing = settings.syncSharedDictationLanguage(host("a"));
		await vi.waitFor(() => expect(requestMock).toHaveBeenCalledTimes(1));

		reply({ selected: "whisper-small", language: "fr", languageConfigured: true, models: [] });
		await settings.saveDictationLanguage(host("a"), "fr");
		status.answer({ selected: "whisper-small", language: "de", languageConfigured: true, models: [] });

		expect((await syncing).language).toBe("fr");
		expect(provider.getSharedDictationLanguage()).toBe("fr");
		expect(storage.values.get("ao.dictation.language:a")).toBe("fr");
	});

	it("does not read the machine's language while a choice is on its way there", async () => {
		const saved = deferredReply();
		const saving = settings.saveDictationLanguage(host("a"), "fr");
		await vi.waitFor(() => expect(requestMock).toHaveBeenCalledTimes(1));

		await expect(settings.syncSharedDictationLanguage(host("a"))).resolves.toEqual({ language: "fr", status: null });
		expect(requestMock).toHaveBeenCalledTimes(1);

		saved.answer({ selected: "whisper-small", language: "fr", models: [] });
		await saving;
	});

	it("keeps the language of the machine switched to while a save to the last one was answered", async () => {
		const saved = deferredReply();
		const saving = settings.saveDictationLanguage(host("a"), "fr");
		await vi.waitFor(() => expect(requestMock).toHaveBeenCalledTimes(1));

		reply({ selected: "whisper-small", language: "it", models: [] });
		await settings.syncSharedDictationLanguage(host("b"));
		saved.answer({ selected: "whisper-small", language: "fr", models: [] });

		await expect(saving).resolves.toBeNull();
		expect(provider.getSharedDictationLanguage()).toBe("it");
		expect(storage.values.get("ao.dictation.language:a")).toBe("fr");
		expect(storage.values.get("ao.dictation.language:b")).toBe("it");
	});

	it("reports a refused save, keeps the choice on the phone and goes on syncing", async () => {
		refuse(500);
		await expect(settings.saveDictationLanguage(host("a"), "fr")).rejects.toMatchObject({ code: "DICTATION_LANGUAGE_SAVE_FAILED" });
		expect(provider.getSharedDictationLanguage()).toBe("fr");

		reply({ selected: "whisper-small", language: "", models: [] });
		await expect(settings.syncSharedDictationLanguage(host("a"))).resolves.toMatchObject({ language: "fr", status: { selected: "whisper-small" } });
	});

	it("sends the choice to the machine, an automatic one as an empty language", async () => {
		reply({ selected: "whisper-small", language: "de", models: [] });
		await settings.saveDictationLanguage(host("a"), "de");
		reply({ selected: "whisper-small", language: "", languageConfigured: true, models: [] });
		await settings.saveDictationLanguage(host("a"), null);

		const bodies = requestMock.mock.calls.map(([, options]) => JSON.parse((options as { body: string }).body));
		expect(bodies).toEqual([{ action: "language", language: "de" }, { action: "language", language: "" }]);
		expect(provider.getSharedDictationLanguage()).toBeNull();
		expect(storage.values.has("ao.dictation.language:a")).toBe(false);
	});

	it("falls back to the phone's copy when the machine refuses the read or answers with something else", async () => {
		storage.values.set("ao.dictation.language:a", "it");
		refuse(404);
		await expect(settings.syncSharedDictationLanguage(host("a"))).resolves.toEqual({ language: "it", status: null });
		reply({} as Status);
		await expect(settings.syncSharedDictationLanguage(host("a"))).resolves.toEqual({ language: "it", status: null });
	});
});
