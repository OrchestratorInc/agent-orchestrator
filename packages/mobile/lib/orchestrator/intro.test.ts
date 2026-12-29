import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: vi.fn(async (key: string) => store.get(key) ?? null),
		setItem: vi.fn(async (key: string, value: string) => { store.set(key, value); }),
	},
}));

import { claimOrchestratorIntro, markOrchestratorIntroSeen, resetOrchestratorIntroForTests } from "./intro";

describe("claimOrchestratorIntro", () => {
	beforeEach(() => {
		store.clear();
		resetOrchestratorIntroForTests();
	});

	it("is true once on a phone that never showed it", async () => {
		await expect(claimOrchestratorIntro()).resolves.toBe(true);
		await expect(claimOrchestratorIntro()).resolves.toBe(false);
	});

	it("stays false after a restart once shown", async () => {
		await claimOrchestratorIntro();
		resetOrchestratorIntroForTests();
		await expect(claimOrchestratorIntro()).resolves.toBe(false);
	});

	it("stays false once opened from Settings while a claim was still pending", async () => {
		const pending = claimOrchestratorIntro(() => false);
		markOrchestratorIntroSeen();
		await expect(pending).resolves.toBe(false);
		await expect(claimOrchestratorIntro()).resolves.toBe(false);
		resetOrchestratorIntroForTests();
		await expect(claimOrchestratorIntro()).resolves.toBe(false);
	});

	it("answers once when asked twice at the same time", async () => {
		const answers = await Promise.all([claimOrchestratorIntro(), claimOrchestratorIntro()]);
		expect(answers.filter(Boolean)).toHaveLength(1);
	});
});
