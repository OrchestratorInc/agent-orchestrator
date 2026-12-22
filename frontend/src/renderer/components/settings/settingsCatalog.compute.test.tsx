import { describe, expect, it } from "vitest";
import { settingsSurface } from "../../lib/ui-surfaces";
import { visibleGlobalSettings } from "./settingsCatalog";

const context = { cloudEnabled: true, diagnostics: false, customCoder: false, selfServeBilling: false };
const hasCompute = (overrides: Partial<Parameters<typeof visibleGlobalSettings>[0]>) =>
	visibleGlobalSettings({ ...context, ...overrides }).some((item) => item.id === "compute");

describe("Settings > Compute", () => {
	it("stays unavailable with inherited administrative settings", () => {
		expect(hasCompute({ byoCompute: true })).toBe(false);
		expect(hasCompute({ byoCompute: false })).toBe(false);
		expect(hasCompute({})).toBe(false);
		expect(hasCompute({ cloudEnabled: false, byoCompute: true })).toBe(false);
	});

	it("reports its own surface", () => {
		expect(settingsSurface("compute")).toBe("settings_compute");
	});
});

describe("Settings > Upgrade", () => {
	const hasUpgrade = (overrides: Partial<Parameters<typeof visibleGlobalSettings>[0]>) =>
		visibleGlobalSettings({ ...context, ...overrides }).some((item) => item.id === "billing");

	it("stays unavailable with inherited billing settings", () => {
		expect(hasUpgrade({ signedOut: true })).toBe(false);
		expect(hasUpgrade({ selfServeBilling: true })).toBe(false);
		expect(hasUpgrade({})).toBe(false);
		expect(hasUpgrade({ cloudEnabled: false, signedOut: true })).toBe(false);
	});
});
