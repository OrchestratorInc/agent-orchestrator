import { beforeEach, describe, expect, it, vi } from "vitest";

const kv = vi.hoisted(() => new Map<string, string>());
vi.mock("./syncStorage", () => ({
	getSyncItem: (key: string) => kv.get(key) ?? null,
	setSyncItem: (key: string, value: string) => void kv.set(key, value),
	removeSyncItem: (key: string) => kv.delete(key),
}));

const pages = vi.hoisted(() => new Map<string, string>());
vi.mock("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: async (key: string) => pages.get(key) ?? null,
		setItem: async (key: string, value: string) => void pages.set(key, value),
		removeItem: async (key: string) => void pages.delete(key),
	},
}));
const reload = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("expo-updates", () => ({ reloadAsync: reload }));
vi.mock("expo-linking", () => ({ getLinkingURL: () => "aomobile://session/abc", getInitialURL: async () => null }));

import { contentHash } from "./contentHash";
import { reloadIntoUpdate, setCurrentPage } from "./updateResumeStore";
import { clearUpdateRestart, markUpdateRestart, parseUpdateRestart, RESTART_MARK_MAX_AGE_MS } from "./updateRestartMark";

/** The module as a freshly started app loads it. */
async function launch() {
	vi.resetModules();
	return import("./updateRestartMark");
}

const LINK = "aomobile://session/abc";
const RESTART = { background: "#fcfcfc", links: [contentHash(LINK)] };

beforeEach(() => kv.clear());

describe("update restart mark", () => {
	it("holds for the launch right after the restart, and no later one", async () => {
		expect((await launch()).updateRestart()).toBeNull();
		markUpdateRestart(Date.now(), { background: "#fcfcfc", links: [LINK] });
		const restarted = await launch();
		expect(restarted.updateRestart()).toEqual(RESTART);
		expect(restarted.updateRestart()).toEqual(RESTART);
		expect((await launch()).updateRestart()).toBeNull();
	});

	it("is gone when the restart failed", async () => {
		markUpdateRestart(Date.now(), { background: "#fcfcfc", links: [LINK] });
		clearUpdateRestart();
		expect((await launch()).updateRestart()).toBeNull();
	});

	it("ignores a restart that never came back, and unreadable marks", () => {
		const raw = JSON.stringify({ at: 1_000, background: null });
		expect(parseUpdateRestart(raw, 1_000 + RESTART_MARK_MAX_AGE_MS)).toEqual({ background: null, links: [] });
		expect(parseUpdateRestart(raw, 1_001 + RESTART_MARK_MAX_AGE_MS)).toBeNull();
		expect(parseUpdateRestart(raw, 999)).toBeNull();
		expect(parseUpdateRestart("nope", 1_000)).toBeNull();
		expect(parseUpdateRestart(null, 1_000)).toBeNull();
	});
});

describe("reloadIntoUpdate", () => {
	it("marks the link the app will come back on", async () => {
		await reloadIntoUpdate("#fcfcfc", () => true);
		expect(reload).toHaveBeenCalledTimes(1);
		expect([...kv.values()].join()).not.toContain(LINK);
		expect((await launch()).updateRestart()).toEqual(RESTART);
	});

	it("leaves nothing behind when the user moved on while the page was being saved", async () => {
		reload.mockClear();
		setCurrentPage("/projects");
		await reloadIntoUpdate("#fcfcfc", () => {
			expect(pages.size).toBe(1);
			return false;
		});
		expect(reload).not.toHaveBeenCalled();
		expect(pages.size).toBe(0);
		expect(kv.size).toBe(0);
	});

	it("does not reopen the saved page over a new link that opened the app", async () => {
		const { markOpenedByNewLink } = await launch();
		const { takeResumeRoute } = await import("./updateResumeStore");
		setCurrentPage("/projects");
		await reloadIntoUpdate();
		expect(await takeResumeRoute()).toBe("/projects");
		await reloadIntoUpdate();
		markOpenedByNewLink();
		expect(await takeResumeRoute()).toBeNull();
		expect(pages.size).toBe(0);
	});
});
