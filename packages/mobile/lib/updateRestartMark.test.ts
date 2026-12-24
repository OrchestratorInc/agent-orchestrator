import { beforeEach, describe, expect, it, vi } from "vitest";

const kv = vi.hoisted(() => new Map<string, string>());
vi.mock("./syncStorage", () => ({
	getSyncItem: (key: string) => kv.get(key) ?? null,
	setSyncItem: (key: string, value: string) => void kv.set(key, value),
	removeSyncItem: (key: string) => kv.delete(key),
}));

import { clearUpdateRestart, markUpdateRestart, parseUpdateRestart, RESTART_MARK_MAX_AGE_MS } from "./updateRestartMark";

/** The module as a freshly started app loads it. */
async function launch() {
	vi.resetModules();
	return import("./updateRestartMark");
}

beforeEach(() => kv.clear());

describe("update restart mark", () => {
	it("holds for the launch right after the restart, and no later one", async () => {
		expect((await launch()).updateRestart()).toBeNull();
		markUpdateRestart(Date.now(), "#fcfcfc");
		const restarted = await launch();
		expect(restarted.updateRestart()).toEqual({ background: "#fcfcfc" });
		expect(restarted.updateRestart()).toEqual({ background: "#fcfcfc" });
		expect((await launch()).updateRestart()).toBeNull();
	});

	it("is gone when the restart failed", async () => {
		markUpdateRestart(Date.now(), null);
		clearUpdateRestart();
		expect((await launch()).updateRestart()).toBeNull();
	});

	it("ignores a restart that never came back, and unreadable marks", () => {
		const raw = JSON.stringify({ at: 1_000, background: null });
		expect(parseUpdateRestart(raw, 1_000 + RESTART_MARK_MAX_AGE_MS)).toEqual({ background: null });
		expect(parseUpdateRestart(raw, 1_001 + RESTART_MARK_MAX_AGE_MS)).toBeNull();
		expect(parseUpdateRestart(raw, 999)).toBeNull();
		expect(parseUpdateRestart("nope", 1_000)).toBeNull();
		expect(parseUpdateRestart(null, 1_000)).toBeNull();
	});
});
